import { describe, expect, test } from "bun:test";
import {
  AUTONOMY_SESSION_UID,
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
  consume,
  create,
  directories,
  createDurableAutonomyAuthority,
  deferred,
  generationTeardownProof,
  join,
  materializedContext,
  mkdtempSync,
  prepare,
  session,
  tmpdir,
  ts,
  type HostWorkerDeadlineScheduler,
} from "./durable-execution-lease-test-helpers.ts";

describe("durable AGENT_TURN execution leases", () => {
test("keeps failed Stop teardown pending and retries exact identity after restart", async () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-autonomy-stop-recovery-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture();
    let repository = new DurableSpaceLedgerRepository(
      path,
      () => NOW,
      autonomyRepositoryOptions(fixture),
    );
    const startResponse = deferred<Uint8Array>();
    const events: string[] = [];
    const firstRelay = new NativeHostWorkerRelay({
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
        events.push("abort");
        startResponse.reject(new Error("aborted"));
        return new Uint8Array();
      },
      workerRecoverySuccessorTeardown() {
        events.push("teardown-failed");
        throw new Error("native teardown unavailable");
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
      const first = new HostWorkerExecutionCoordinator(repository, firstRelay);
      const execution = first.execute(
        canonicalProtoBytes(ExecutionLeaseSchema, fixture.token),
      );
      await Promise.resolve();
      const result = first.endAutonomySession(
        create(RevokeAutonomySessionRequestSchema, {
          autonomySessionUid: AUTONOMY_SESSION_UID,
          idempotencyKey: "failed-stop-issued-autonomy",
        }),
        "pri_00000000000070008000000000000001",
        "prt_owner",
      );
      expect(await first.deliverAutonomySessionEnd(result)).toMatchObject([
        { status: "rejected" },
      ]);
      expect(events).toEqual(["teardown-failed", "abort"]);
      expect(await execution).toMatchObject({
        outcome: "cancelledBeforeConsume",
        state: ExecutionLeaseState.REVOKED,
      });
      const pending = repository.listPendingAutonomyGenerationTeardowns()[0]!;
      repository.close();

      repository = new DurableSpaceLedgerRepository(
        path,
        () => NOW,
        autonomyRepositoryOptions(fixture),
      );
      const retried: Array<{
        generation: bigint;
        requestSha256: Uint8Array;
      }> = [];
      const recoveryRelay = new NativeHostWorkerRelay({
        workerStart() {
          throw new Error("unreachable");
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
          throw new Error("unreachable");
        },
        workerRecoverySuccessorTeardown(generation, requestSha256) {
          retried.push({
            generation,
            requestSha256: Uint8Array.from(requestSha256),
          });
          return generationTeardownProof(generation, requestSha256);
        },
      });
      const recovery = new HostWorkerExecutionCoordinator(
        repository,
        recoveryRelay,
      );
      expect(recovery.recoverPendingInterruptions()).toBe(1);
      await recovery.teardownAutonomyIssuedGeneration(
        fixture.token.executionLeaseUid,
      );
      expect(retried).toEqual([{
        generation: pending.workerGeneration,
        requestSha256: pending.requestSha256,
      }]);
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

test("materializes due expiry before recovering its exact issued generation", async () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-autonomy-expiry-recovery-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture();
    const repository = new DurableSpaceLedgerRepository(
      path,
      () => NOW,
      autonomyRepositoryOptions(fixture),
    );
    const expiryNow = new Date(NOW.getTime() + 91_000);
    const scheduler: HostWorkerDeadlineScheduler = {
      now: () => expiryNow,
      waitUntil: () => Promise.reject(new Error("unreachable")),
    };
    const delivered: Array<{
      generation: bigint;
      requestSha256: Uint8Array;
    }> = [];
    const relay = new NativeHostWorkerRelay({
      workerStart() {
        throw new Error("unreachable");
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
        throw new Error("unreachable");
      },
      workerRecoverySuccessorTeardown(generation, requestSha256) {
        delivered.push({
          generation,
          requestSha256: Uint8Array.from(requestSha256),
        });
        return generationTeardownProof(generation, requestSha256);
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
      expect(repository.allocateExecutionLeaseWorkerGeneration(
        fixture.token.executionLeaseUid,
      )).toBe(1n);
      const coordinator = new HostWorkerExecutionCoordinator(
        repository,
        relay,
        { scheduler },
      );
      expect(coordinator.recoverPendingInterruptions()).toBe(1);
      const pending = repository.listPendingAutonomyGenerationTeardowns()[0]!;
      await coordinator.teardownAutonomyIssuedGeneration(
        fixture.token.executionLeaseUid,
      );
      expect(delivered).toEqual([{
        generation: pending.workerGeneration,
        requestSha256: pending.requestSha256,
      }]);
      expect(repository.findAutonomySession(AUTONOMY_SESSION_UID)?.state).toBe(
        AutonomyState.EXPIRED,
      );
      expect(repository.findExecutionLease(
        fixture.token.executionLeaseUid,
      )?.state).toBe(ExecutionLeaseState.EXPIRED);
      expect(repository.findAutonomyGenerationTeardown(
        fixture.token.executionLeaseUid,
      )).toMatchObject({
        terminalState: ExecutionLeaseState.EXPIRED,
      });
      expect(repository.listPendingAutonomyGenerationTeardowns()).toEqual([]);
    } finally {
      repository.close();
    }
  });

test("atomically fences a consumed autonomy lease before Worker delivery", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-autonomy-stop-running-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture();
    let repository = new DurableSpaceLedgerRepository(
      path,
      () => NOW,
      autonomyRepositoryOptions(fixture),
    );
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
      expect(repository.allocateExecutionLeaseWorkerGeneration(
        fixture.token.executionLeaseUid,
      )).toBe(1n);
      repository.consumeExecutionLease(consume(fixture.token));
      const result = repository.endAutonomySessionIdempotent(
        create(RevokeAutonomySessionRequestSchema, {
          autonomySessionUid: AUTONOMY_SESSION_UID,
          idempotencyKey: "stop-running-autonomy",
        }),
        "pri_00000000000070008000000000000001",
        "prt_owner",
        ts(5n),
        new Date(NOW.getTime() + 1_000),
      );
      expect(result.response.session?.state).toBe(AutonomyState.REVOKED);
      expect(result.leaseCutoffs).toHaveLength(1);
      expect(result.leaseCutoffs[0]).toMatchObject({
        issuedBeforeConsume: false,
        deliveryRequired: true,
        revocation: { state: ExecutionLeaseState.REVOKED },
        interruption: {
          reasonRef: "autonomy_stopped",
          workerGeneration: 1n,
        },
      });
      expect(repository.findExecutionLease(
        fixture.token.executionLeaseUid,
      )?.state).toBe(ExecutionLeaseState.REVOKED);
      expect(repository.findAgentTurnExecution("turn_agent")?.turn.status).toBe(
        TurnStatus.RUNNING,
      );
      repository.close();
      repository = new DurableSpaceLedgerRepository(
        path,
        () => NOW,
        autonomyRepositoryOptions(fixture),
      );
      expect(repository.listPendingExecutionLeaseInterruptions()).toHaveLength(1);
    } finally {
      repository.close();
    }
  });

test("blocks native allocation when live autonomy authority changed", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-autonomy-race-"));
    directories.push(directory);
    const fixture = autonomyAuthorityFixture();
    const repository = new DurableSpaceLedgerRepository(
      join(directory, "host.sqlite3"),
      () => NOW,
      autonomyRepositoryOptions(fixture),
    );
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
      fixture.changeRevision();
      expect(() => repository.allocateExecutionLeaseWorkerGeneration(
        fixture.token.executionLeaseUid,
      )).toThrow("live autonomy authority differs");
      expect(repository.findExecutionLeaseWorkerGeneration(
        fixture.token.executionLeaseUid,
      )).toBeUndefined();
      expect(() => repository.consumeExecutionLease(
        consume(fixture.token),
      )).toThrow("live autonomy authority differs");
      expect(repository.findExecutionLease(
        fixture.token.executionLeaseUid,
      )?.state).toBe(ExecutionLeaseState.ISSUED);
    } finally {
      repository.close();
    }
  });

test("startup rejects a tampered autonomy authority snapshot", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-autonomy-tamper-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture();
    const repository = new DurableSpaceLedgerRepository(
      path,
      () => NOW,
      autonomyRepositoryOptions(fixture),
    );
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
    repository.close();

    const database = new Database(path);
    database.exec("DROP TRIGGER execution_lease_autonomy_authority_update");
    database.query(
      `UPDATE execution_lease_autonomy_authority
       SET session_sha256 = ?
       WHERE execution_lease_uid = ?`,
    ).run(new Uint8Array(32).fill(1), fixture.token.executionLeaseUid);
    database.close();

    expect(() => new DurableSpaceLedgerRepository(
      path,
      () => NOW,
      autonomyRepositoryOptions(fixture),
    )).toThrow("snapshot differs from its lease");
  });

test("v39 migration refuses to fabricate legacy autonomy authority", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-autonomy-v39-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    const fixture = autonomyAuthorityFixture();
    const repository = new DurableSpaceLedgerRepository(
      path,
      () => NOW,
      autonomyRepositoryOptions(fixture),
    );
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
    repository.close();

    const database = new Database(path);
    database.exec(`
      DROP TRIGGER pending_ask_capacity_update;
      DROP TABLE pending_ask_capacity;
      DROP TABLE execution_lease_autonomy_grants;
      DROP TABLE execution_lease_autonomy_authority;
      DROP TABLE work_dispatch_bindings;
      PRAGMA user_version = 38;
    `);
    database.close();

    expect(() => new DurableSpaceLedgerRepository(
      path,
      () => NOW,
      autonomyRepositoryOptions(fixture),
    )).toThrow("cannot fabricate authority");
  });
});
