import { describe, expect, test } from "bun:test";
import {
  AUTONOMY_SESSION_UID,
  AgentSessionState,
  AutonomyState,
  Database,
  DurableSpaceLedgerRepository,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  HostWorkerExecutionCoordinator,
  NOW,
  NativeHostWorkerRelay,
  RevokeAutonomySessionRequestSchema,
  TurnStatus,
  autonomyAuthorityFixture,
  autonomyRepositoryOptions,
  canonicalProtoBytes,
  create,
  directories,
  createDurableAutonomyAuthority,
  deferred,
  generationTeardownProof,
  join,
  materializedContext,
  mkdtempSync,
  prepare,
  prepareAutonomyRecoverySuccessor,
  recoverySuccessorEvidenceRegistry,
  session,
  tmpdir,
  ts,
} from "./durable-execution-lease-test-helpers.ts";

describe("durable AGENT_TURN execution leases", () => {
test("rolls back an autonomy recovery successor cutoff without its combined cleanup proof", async () => {
    const directory = mkdtempSync(join(
      tmpdir(),
      "spaceskit-autonomy-recovery-proof-required-",
    ));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture();
    const evidence = recoverySuccessorEvidenceRegistry();
    let repository = new DurableSpaceLedgerRepository(path, () => NOW, {
      ...autonomyRepositoryOptions(fixture),
      providerTerminalEvidenceValidators: evidence.registry,
    });
    try {
      const prepared = await prepareAutonomyRecoverySuccessor(
        repository,
        fixture,
        evidence.evidenceSchemaSha256,
        evidence.registry,
        false,
      );
      const sequenceBeforeStop = repository.lastSequence("spc_alpha");
      const turnBeforeStop = repository.snapshot("spc_alpha").turns.find(
        ({ turnUid }) => turnUid === prepared.predecessor.turnUid,
      );
      expect(() => repository.endAutonomySessionIdempotent(
        create(RevokeAutonomySessionRequestSchema, {
          autonomySessionUid: AUTONOMY_SESSION_UID,
          idempotencyKey: "stop-recovery-without-proof",
        }),
        "pri_00000000000070008000000000000001",
        "prt_owner",
        undefined,
        new Date(NOW.getTime() + 1_000),
      )).toThrow("autonomy recovery successor cutoff lacks cleanup proof");

      expect(repository.findAutonomySession(AUTONOMY_SESSION_UID)?.state).toBe(
        AutonomyState.ACTIVE,
      );
      expect(repository.findExecutionLease(
        prepared.successor.executionLeaseUid,
      )?.state).toBe(ExecutionLeaseState.ISSUED);
      expect(repository.findAgentTurnExecution(
        prepared.predecessor.turnUid!,
      )?.turn).toEqual(turnBeforeStop);
      expect(repository.findAgentSession(
        prepared.predecessor.agentSessionUid!,
      )?.state).toBe(AgentSessionState.DISCONNECTED);
      expect(repository.lastSequence("spc_alpha")).toBe(sequenceBeforeStop);
      expect(repository.findExecutionLeaseInterruption(
        prepared.successor.executionLeaseUid,
      )).toBeUndefined();
      expect(repository.listPendingAutonomyGenerationTeardowns()).toEqual([]);
      expect(repository.listPendingRecoverySuccessorGenerationTeardowns())
        .toEqual([]);

      const durable = new Database(path, { readonly: true, strict: true });
      expect(durable.query(
        `SELECT COUNT(*) AS count FROM autonomy_session_endings`,
      ).get()).toEqual({ count: 0 });
      expect(durable.query(
        `SELECT COUNT(*) AS count FROM autonomy_session_lease_invalidations`,
      ).get()).toEqual({ count: 0 });
      expect(durable.query(
        `SELECT COUNT(*) AS count FROM recovery_successor_cancellations`,
      ).get()).toEqual({ count: 0 });
      durable.close(false);

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW, {
        ...autonomyRepositoryOptions(fixture),
        providerTerminalEvidenceValidators: evidence.registry,
      });
      expect(repository.integrityCheck()).toBe("ok");
      expect(repository.findAutonomySession(AUTONOMY_SESSION_UID)?.state).toBe(
        AutonomyState.ACTIVE,
      );
      expect(repository.findExecutionLease(
        prepared.successor.executionLeaseUid,
      )?.state).toBe(ExecutionLeaseState.ISSUED);
    } finally {
      repository.close();
    }
  });

test("atomically Stops a proof-ready autonomy recovery successor and confirms its exact generation", async () => {
    const directory = mkdtempSync(join(
      tmpdir(),
      "spaceskit-autonomy-recovery-stop-",
    ));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture();
    const evidence = recoverySuccessorEvidenceRegistry();
    let repository = new DurableSpaceLedgerRepository(path, () => NOW, {
      ...autonomyRepositoryOptions(fixture),
      providerTerminalEvidenceValidators: evidence.registry,
    });
    try {
      const prepared = await prepareAutonomyRecoverySuccessor(
        repository,
        fixture,
        evidence.evidenceSchemaSha256,
        evidence.registry,
      );
      const successorGeneration =
        repository.allocateExecutionLeaseWorkerGeneration(
          prepared.successor.executionLeaseUid,
        );
      const request = create(RevokeAutonomySessionRequestSchema, {
        autonomySessionUid: AUTONOMY_SESSION_UID,
        idempotencyKey: "stop-proof-ready-recovery",
      });
      const result = repository.endAutonomySessionIdempotent(
        request,
        "pri_00000000000070008000000000000001",
        "prt_owner",
        undefined,
        new Date(NOW.getTime() + 1_000),
      );
      expect(result.response.session?.state).toBe(AutonomyState.REVOKED);
      expect(result.leaseCutoffs).toEqual([]);
      expect(result.recoverySuccessorCutoffs).toHaveLength(1);
      const cutoff = result.recoverySuccessorCutoffs[0]!;
      expect(cutoff).toMatchObject({
        state: ExecutionLeaseState.REVOKED,
        replayed: false,
        pendingWorkerGeneration: successorGeneration,
        pendingGenerationTeardownConfirmed: false,
      });
      expect(cutoff.cleanupProofSha256).toEqual(prepared.proof!.proofSha256);
      expect(cutoff.cancellationRequestSha256).toHaveLength(32);
      expect(cutoff.envelope?.participantUid).toBe("prt_owner");
      expect(cutoff.turn).toMatchObject({
        status: TurnStatus.CANCELLED,
        parts: [prepared.prefix],
        startedAt: prepared.startedAt,
      });
      expect(cutoff.agentSession.state).toBe(
        AgentSessionState.DISCONNECTED,
      );
      expect(repository.findExecutionLeaseInterruption(
        prepared.successor.executionLeaseUid,
      )).toBeUndefined();
      expect(repository.findExecutionLeaseInterruptionFinalization(
        prepared.successor.executionLeaseUid,
      )).toBeUndefined();
      const pending =
        repository.findRecoverySuccessorPendingGenerationTeardown(
          prepared.successor.executionLeaseUid,
        )!;
      expect(pending).toEqual({
        successorExecutionLeaseUid: prepared.successor.executionLeaseUid,
        cancellationRequestSha256: cutoff.cancellationRequestSha256,
        workerGeneration: successorGeneration,
      });

      const delivered: Array<{
        generation: bigint;
        requestSha256: Uint8Array;
      }> = [];
      const relay = new NativeHostWorkerRelay({
        workerStart() { throw new Error("unreachable"); },
        workerAdvance() { throw new Error("unreachable"); },
        workerInterrupt() { throw new Error("unreachable"); },
        workerFinish() { throw new Error("unreachable"); },
        workerAbort() { throw new Error("unreachable"); },
        workerRecoverySuccessorTeardown(generation, requestSha256) {
          delivered.push({
            generation,
            requestSha256: Uint8Array.from(requestSha256),
          });
          return generationTeardownProof(generation, requestSha256);
        },
      });
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      expect(await coordinator.deliverAutonomySessionEnd(result)).toMatchObject([
        { status: "fulfilled" },
      ]);
      expect(delivered).toEqual([{
        generation: successorGeneration,
        requestSha256: cutoff.cancellationRequestSha256,
      }]);
      expect(repository.listPendingRecoverySuccessorGenerationTeardowns())
        .toEqual([]);
      expect(repository.findRecoverySuccessorPendingGenerationTeardown(
        prepared.successor.executionLeaseUid,
      )?.receiptSha256).toHaveLength(32);

      const replay = repository.endAutonomySessionIdempotent(
        request,
        "pri_00000000000070008000000000000001",
        "prt_owner",
        undefined,
        new Date(NOW.getTime() + 2_000),
      );
      expect(replay.replayed).toBe(true);
      expect(replay.recoverySuccessorCutoffs).toHaveLength(1);
      expect(replay.recoverySuccessorCutoffs[0]).toMatchObject({
        state: ExecutionLeaseState.REVOKED,
        replayed: true,
        pendingWorkerGeneration: successorGeneration,
        pendingGenerationTeardownConfirmed: true,
      });
      expect(replay.recoverySuccessorCutoffs[0]?.cleanupProofSha256)
        .toEqual(cutoff.cleanupProofSha256);
      expect(replay.recoverySuccessorCutoffs[0]?.cancellationRequestSha256)
        .toEqual(cutoff.cancellationRequestSha256);
      expect(await coordinator.deliverAutonomySessionEnd(replay)).toEqual([]);
      expect(delivered).toHaveLength(1);

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW, {
        ...autonomyRepositoryOptions(fixture),
        providerTerminalEvidenceValidators: evidence.registry,
      });
      expect(repository.integrityCheck()).toBe("ok");
      expect(repository.findExecutionLease(
        prepared.successor.executionLeaseUid,
      )?.state).toBe(ExecutionLeaseState.REVOKED);
      expect(repository.listPendingRecoverySuccessorGenerationTeardowns())
        .toEqual([]);
    } finally {
      repository.close();
    }
  });

test("system-attributes proof-ready autonomy recovery expiry and resumes exact teardown after restart", async () => {
    const directory = mkdtempSync(join(
      tmpdir(),
      "spaceskit-autonomy-recovery-expiry-",
    ));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture();
    const evidence = recoverySuccessorEvidenceRegistry();
    let clock = NOW;
    let repository = new DurableSpaceLedgerRepository(path, () => clock, {
      ...autonomyRepositoryOptions(fixture),
      providerTerminalEvidenceValidators: evidence.registry,
    });
    try {
      const prepared = await prepareAutonomyRecoverySuccessor(
        repository,
        fixture,
        evidence.evidenceSchemaSha256,
        evidence.registry,
      );
      const successorGeneration =
        repository.allocateExecutionLeaseWorkerGeneration(
          prepared.successor.executionLeaseUid,
        );
      clock = new Date(NOW.getTime() + 91_000);
      const results = repository.materializeExpiredAutonomySessions(
        ts(100n),
        clock,
      );
      expect(results).toHaveLength(1);
      const cutoff = results[0]!.recoverySuccessorCutoffs[0]!;
      expect(results[0]!.response.session?.state).toBe(AutonomyState.EXPIRED);
      expect(results[0]!.leaseCutoffs).toEqual([]);
      expect(cutoff).toMatchObject({
        state: ExecutionLeaseState.EXPIRED,
        pendingWorkerGeneration: successorGeneration,
        pendingGenerationTeardownConfirmed: false,
      });
      expect(cutoff.envelope?.participantUid).toBeUndefined();
      expect(repository.findExecutionLeaseInterruption(
        prepared.successor.executionLeaseUid,
      )).toBeUndefined();
      const durable = new Database(path, { readonly: true, strict: true });
      expect(durable.query(
        `SELECT requesting_participant_uid, request_version,
                attribution_kind, state, reason_ref
         FROM recovery_successor_cancellations
         WHERE successor_execution_lease_uid = ?`,
      ).get(prepared.successor.executionLeaseUid)).toEqual({
        requesting_participant_uid: null,
        request_version: 2,
        attribution_kind: 2,
        state: ExecutionLeaseState.EXPIRED,
        reason_ref: "lease_expired",
      });
      durable.close(false);
      const pending =
        repository.findRecoverySuccessorPendingGenerationTeardown(
          prepared.successor.executionLeaseUid,
        )!;
      repository.close();

      repository = new DurableSpaceLedgerRepository(path, () => clock, {
        ...autonomyRepositoryOptions(fixture),
        providerTerminalEvidenceValidators: evidence.registry,
      });
      const delivered: Array<{
        generation: bigint;
        requestSha256: Uint8Array;
      }> = [];
      const relay = new NativeHostWorkerRelay({
        workerStart() { throw new Error("unreachable"); },
        workerAdvance() { throw new Error("unreachable"); },
        workerInterrupt() { throw new Error("unreachable"); },
        workerFinish() { throw new Error("unreachable"); },
        workerAbort() { throw new Error("unreachable"); },
        workerRecoverySuccessorTeardown(generation, requestSha256) {
          delivered.push({
            generation,
            requestSha256: Uint8Array.from(requestSha256),
          });
          return generationTeardownProof(generation, requestSha256);
        },
      });
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay, {
        scheduler: {
          now: () => clock,
          waitUntil: () => new Promise<void>(() => {}),
        },
      });
      expect(coordinator.recoverPendingInterruptions()).toBe(1);
      await coordinator.confirmRecoverySuccessorPendingGenerationTeardown(
        prepared.successor.executionLeaseUid,
        successorGeneration,
        ExecutionLeaseState.EXPIRED,
      );
      expect(delivered).toEqual([{
        generation: pending.workerGeneration,
        requestSha256: pending.cancellationRequestSha256,
      }]);
      expect(repository.listPendingRecoverySuccessorGenerationTeardowns())
        .toEqual([]);
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("coordinates branded Stop teardown ahead of a blocked issued start", async () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-autonomy-stop-coordinator-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture();
    const repository = new DurableSpaceLedgerRepository(
      path,
      () => NOW,
      autonomyRepositoryOptions(fixture),
    );
    const started = deferred<void>();
    const startResponse = deferred<Uint8Array>();
    const teardownEntered = deferred<void>();
    const teardownProof = deferred<Uint8Array>();
    const delivered: Array<{
      generation: bigint;
      requestSha256: Uint8Array;
    }> = [];
    let abortCount = 0;
    const relay = new NativeHostWorkerRelay({
      workerStart() {
        started.resolve();
        return startResponse.promise;
      },
      workerAdvance() {
        throw new Error("unreachable");
      },
      workerInterrupt() {
        throw new Error("unreachable");
      },
      workerFinish() {
        throw new Error("unreachable");
      },
      workerAbort() {
        abortCount += 1;
        startResponse.reject(new Error("aborted"));
        return new Uint8Array();
      },
      async workerRecoverySuccessorTeardown(generation, requestSha256) {
        delivered.push({
          generation,
          requestSha256: Uint8Array.from(requestSha256),
        });
        teardownEntered.resolve();
        startResponse.reject(new Error("generation reaped"));
        return teardownProof.promise;
      },
    });
    try {
      prepare(repository, {
        autonomySessionUid: fixture.autonomySession.autonomySessionUid,
        beforeDispatch: () =>
          createDurableAutonomyAuthority(repository, fixture),
      });
      repository.issueAgentTurnExecutionLease(
        fixture.token,
        session(),
        materializedContext(),
      );
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      let executionSettled = false;
      const execution = coordinator.execute(
        canonicalProtoBytes(ExecutionLeaseSchema, fixture.token),
      ).finally(() => {
        executionSettled = true;
      });
      await started.promise;
      const result = coordinator.endAutonomySession(
        create(RevokeAutonomySessionRequestSchema, {
          autonomySessionUid: AUTONOMY_SESSION_UID,
          idempotencyKey: "coordinator-stop-issued-autonomy",
        }),
        "pri_00000000000070008000000000000001",
        "prt_owner",
      );
      const pending = repository.listPendingAutonomyGenerationTeardowns()[0]!;
      const delivery = coordinator.deliverAutonomySessionEnd(result);
      await teardownEntered.promise;
      await Promise.resolve();
      expect(executionSettled).toBe(false);
      expect(abortCount).toBe(0);
      expect(delivered).toEqual([{
        generation: pending.workerGeneration,
        requestSha256: pending.requestSha256,
      }]);

      teardownProof.resolve(generationTeardownProof(
        pending.workerGeneration,
        pending.requestSha256,
      ));
      expect(await delivery).toMatchObject([{ status: "fulfilled" }]);
      expect(await execution).toMatchObject({
        outcome: "cancelledBeforeConsume",
        generation: pending.workerGeneration,
        state: ExecutionLeaseState.REVOKED,
        replayed: false,
      });
      expect(abortCount).toBe(0);
      expect(repository.listPendingAutonomyGenerationTeardowns()).toEqual([]);
      expect(repository.findAutonomyGenerationTeardown(
        fixture.token.executionLeaseUid,
      )).toMatchObject({
        workerGeneration: pending.workerGeneration,
        terminalState: ExecutionLeaseState.REVOKED,
      });
    } finally {
      repository.close();
    }
  });

test("does not abort after valid Stop teardown when receipt confirmation fails", async () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-autonomy-stop-confirmation-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture();
    const repository = new DurableSpaceLedgerRepository(
      path,
      () => NOW,
      autonomyRepositoryOptions(fixture),
    );
    const startResponse = deferred<Uint8Array>();
    let teardownCount = 0;
    let abortCount = 0;
    const relay = new NativeHostWorkerRelay({
      workerStart() {
        return startResponse.promise;
      },
      workerAdvance() {
        throw new Error("unreachable");
      },
      workerInterrupt() {
        throw new Error("unreachable");
      },
      workerFinish() {
        throw new Error("unreachable");
      },
      workerAbort() {
        abortCount += 1;
        startResponse.reject(new Error("aborted"));
        return new Uint8Array();
      },
      workerRecoverySuccessorTeardown(generation, requestSha256) {
        teardownCount += 1;
        startResponse.reject(new Error("generation reaped"));
        return generationTeardownProof(generation, requestSha256);
      },
    });
    const confirmationGuard = new Database(path, { strict: true });
    try {
      prepare(repository, {
        autonomySessionUid: fixture.autonomySession.autonomySessionUid,
        beforeDispatch: () =>
          createDurableAutonomyAuthority(repository, fixture),
      });
      repository.issueAgentTurnExecutionLease(
        fixture.token,
        session(),
        materializedContext(),
      );
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      const execution = coordinator.execute(
        canonicalProtoBytes(ExecutionLeaseSchema, fixture.token),
      );
      await Promise.resolve();
      const result = coordinator.endAutonomySession(
        create(RevokeAutonomySessionRequestSchema, {
          autonomySessionUid: AUTONOMY_SESSION_UID,
          idempotencyKey: "confirmation-stop-issued-autonomy",
        }),
        "pri_00000000000070008000000000000001",
        "prt_owner",
      );
      confirmationGuard.exec(`
        CREATE TRIGGER force_autonomy_teardown_confirmation_failure
        BEFORE UPDATE OF receipt_sha256 ON autonomy_generation_teardowns
        BEGIN
          SELECT RAISE(ABORT, 'forced teardown confirmation failure');
        END
      `);
      expect(await coordinator.deliverAutonomySessionEnd(result)).toMatchObject([
        { status: "rejected" },
      ]);
      expect(await execution).toMatchObject({
        outcome: "cancelledBeforeConsume",
        state: ExecutionLeaseState.REVOKED,
      });
      expect(abortCount).toBe(0);
      expect(teardownCount).toBe(1);
      expect(repository.listPendingAutonomyGenerationTeardowns()).toHaveLength(1);

      confirmationGuard.exec(
        "DROP TRIGGER force_autonomy_teardown_confirmation_failure",
      );
      await coordinator.teardownAutonomyIssuedGeneration(
        fixture.token.executionLeaseUid,
      );
      expect(abortCount).toBe(0);
      expect(teardownCount).toBe(2);
      expect(repository.listPendingAutonomyGenerationTeardowns()).toEqual([]);
    } finally {
      confirmationGuard.close(false);
      repository.close();
    }
  });
});
