import {
  describe,
  expect,
  test,
} from "bun:test";
import {
  AUTONOMY_SESSION_UID,
  AutonomyState,
  Database,
  DurableSpaceLedgerRepository,
  ExecutionLeaseState,
  NOW,
  NativeHostWorkerRelay,
  RevokeAutonomySessionRequestSchema,
  TurnStatus,
  autonomyAuthorityFixture,
  autonomyRepositoryOptions,
  consume,
  create,
  directories,
  createDurableAutonomyAuthority,
  join,
  materializedContext,
  mkdtempSync,
  prepare,
  session,
  tmpdir,
} from "./durable-execution-lease-test-helpers.ts";

describe("durable AGENT_TURN execution leases", () => {
test("atomically Stops an issued autonomy lease before consume", async () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-autonomy-stop-"));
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
      const result = repository.endAutonomySessionIdempotent(
        create(RevokeAutonomySessionRequestSchema, {
          autonomySessionUid: AUTONOMY_SESSION_UID,
          idempotencyKey: "stop-issued-autonomy",
        }),
        "pri_00000000000070008000000000000001",
        "prt_owner",
        undefined,
        new Date(NOW.getTime() + 1_000),
      );
      expect(result.response.session?.state).toBe(AutonomyState.REVOKED);
      expect(result.leaseCutoffs).toHaveLength(1);
      expect(result.leaseCutoffs[0]).toMatchObject({
        issuedBeforeConsume: true,
        deliveryRequired: false,
        revocation: { state: ExecutionLeaseState.REVOKED },
      });
      expect(repository.findExecutionLease(
        fixture.token.executionLeaseUid,
      )?.state).toBe(ExecutionLeaseState.REVOKED);
      expect(repository.listPendingAutonomyGenerationTeardowns()).toHaveLength(1);
      expect(repository.findAgentTurnExecution("turn_agent")?.turn.status).toBe(
        TurnStatus.CANCELLED,
      );
      expect(() => repository.consumeExecutionLease(
        consume(fixture.token),
      )).toThrow();
      repository.close();
      repository = new DurableSpaceLedgerRepository(
        path,
        () => NOW,
        autonomyRepositoryOptions(fixture),
      );
      expect(repository.findExecutionLease(
        fixture.token.executionLeaseUid,
      )?.state).toBe(ExecutionLeaseState.REVOKED);
      expect(repository.listPendingAutonomyGenerationTeardowns()).toHaveLength(1);
      const teardown = repository.listPendingAutonomyGenerationTeardowns()[0]!;
      expect(teardown.terminalState).toBe(ExecutionLeaseState.REVOKED);
      const tamper = new Database(path, { strict: true });
      expect(() => tamper.query(
        `UPDATE autonomy_generation_teardowns
         SET ending_sha256 = ?
         WHERE execution_lease_uid = ?`,
      ).run(
        new Uint8Array(32).fill(0x77),
        fixture.token.executionLeaseUid,
      )).toThrow("Autonomy generation teardown transition is invalid");
      tamper.close(false);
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
        workerRecoverySuccessorTeardown(generation, digest) {
          const proof = new Uint8Array(40);
          new DataView(proof.buffer).setBigUint64(0, generation, false);
          proof.set(digest, 8);
          return proof;
        },
      });
      const proof = await relay.teardownGeneration(
        teardown.workerGeneration,
        teardown.requestSha256,
      );
      expect(repository.confirmAutonomyGenerationTeardown(
        fixture.token.executionLeaseUid,
        proof,
        new Date(NOW.getTime() + 2_000),
      )).toMatchObject({
        autonomySessionUid: AUTONOMY_SESSION_UID,
        workerGeneration: 1n,
        terminalState: ExecutionLeaseState.REVOKED,
      });
      expect(repository.listPendingAutonomyGenerationTeardowns()).toEqual([]);
      const receiptTamper = new Database(path, { strict: true });
      expect(() => receiptTamper.query(
        `UPDATE autonomy_generation_teardowns
         SET receipt_sha256 = ?
         WHERE execution_lease_uid = ?`,
      ).run(
        new Uint8Array(32).fill(0x78),
        fixture.token.executionLeaseUid,
      )).toThrow("Autonomy generation teardown transition is invalid");
      receiptTamper.close(false);
      repository.close();
      repository = new DurableSpaceLedgerRepository(
        path,
        () => NOW,
        autonomyRepositoryOptions(fixture),
      );
      expect(repository.findAutonomyGenerationTeardown(
        fixture.token.executionLeaseUid,
      )).toMatchObject({ workerGeneration: 1n });
    } finally {
      repository.close();
    }
  });
});
