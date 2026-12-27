import { describe, expect, test } from "bun:test";
import {
  DurableSpaceLedgerRepository,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  ExecutionLeaseInterruptionSchema,
  HostWorkerExecutionCoordinator,
  InProcessWorkerRelay,
  InvalidRelay,
  ManualDeadlineScheduler,
  NOW,
  NativeHostWorkerRelay,
  canonicalProtoBytes,
  create,
  databasePath,
  deferred,
  drainMicrotasks,
  materializedContext,
  prepare,
  requireCompletedResult,
  RevokeExecutionLeaseRequestSchema,
  session,
  signedLease,
  timestamp,
  type WorkerRelay,
} from "./host-worker-execution-test-support.ts";
import {
  inertRelay,
  recoveryRepository,
} from "./host-worker-execution-recovery-helpers.ts";
describe("Host Worker execution recovery", () => {
test("does not reuse a pre-consume Worker generation after Host restart", async () => {
    const path = databasePath();
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    prepare(repository);
    const token = signedLease();
    repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
    const malformed = new InvalidRelay(new Uint8Array([0xff, 0xff]));

    await expect(new HostWorkerExecutionCoordinator(repository, malformed).execute(
      canonicalProtoBytes(ExecutionLeaseSchema, token),
    )).rejects.toThrow("INVALID_WORKER_EXCHANGE_REQUEST");
    expect(malformed.generations).toEqual([1n]);
    repository.close();

    repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      const relay = new InProcessWorkerRelay(() => ({ text: "after failed attempt" }));
      const result = await new HostWorkerExecutionCoordinator(repository, relay).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      );
      requireCompletedResult(result);
      expect(result.generation).toBe(2n);
      expect(relay.generations).toEqual([2n]);
    } finally {
      repository.close();
    }
  });

test("native relay uses distinct finish and makes abort idempotent per generation", async () => {
    const calls: string[] = [];
    const relay = new NativeHostWorkerRelay({
      workerStart(generation, body) {
        calls.push(`start:${generation}:${body[0]}`);
        return Uint8Array.of(2);
      },
      workerAdvance(body) { calls.push(`advance:${body[0]}`); return new Uint8Array(); },
      workerInterrupt(generation, body) {
        calls.push(`interrupt:${generation}:${body[0]}`);
        return Uint8Array.of(8);
      },
      workerFinish(body) { calls.push(`finish:${body[0]}`); return new Uint8Array(); },
      workerAbort(body) { calls.push(`abort:${body[0]}`); return new Uint8Array(); },
    });
    expect(await relay.start(1n, Uint8Array.of(1))).toEqual(Uint8Array.of(2));
    expect(relay.finish(1n, Uint8Array.of(3))).toEqual(new Uint8Array());
    expect(relay.abort(1n, Uint8Array.of(4))).toEqual(new Uint8Array());
    expect(calls).toEqual(["start:1:1", "finish:3"]);

    await relay.start(2n, Uint8Array.of(5));
    relay.abort(2n, Uint8Array.of(6));
    relay.abort(2n, Uint8Array.of(7));
    expect(calls).toEqual(["start:1:1", "finish:3", "start:2:5", "abort:6"]);

    await relay.start(3n, Uint8Array.of(8));
    expect(relay.interrupt(3n, Uint8Array.of(9))).toEqual(Uint8Array.of(8));
    relay.abort(3n, Uint8Array.of(10));
    expect(calls).toEqual([
      "start:1:1",
      "finish:3",
      "start:2:5",
      "abort:6",
      "start:3:8",
      "interrupt:3:9",
      "abort:10",
    ]);
  });

test("confirms a restarted recovery-successor teardown only from native absence", async () => {
    const calls: unknown[] = [];
    const generation = 27n;
    const cancellationRequestSha256 = new Uint8Array(32).fill(0x31);
    const repository = {
      trustedNow: () => NOW,
      findRecoverySuccessorPendingGenerationTeardown: () => ({
        successorExecutionLeaseUid: "exl_successor",
        cancellationRequestSha256,
        workerGeneration: generation,
      }),
      confirmRecoverySuccessorPendingGenerationTeardown(
        executionLeaseUid: string,
        teardown: { readonly workerGeneration: bigint; readonly nativeProof: Uint8Array },
      ) {
        calls.push({
          executionLeaseUid,
          workerGeneration: teardown.workerGeneration,
          nativeProof: teardown.nativeProof,
        });
        return {
          successorExecutionLeaseUid: executionLeaseUid,
          cancellationRequestSha256,
          workerGeneration: teardown.workerGeneration,
          nativeProof: teardown.nativeProof,
          receiptSha256: new Uint8Array(32).fill(0x5a),
        };
      },
    } as unknown as DurableSpaceLedgerRepository;
    const relay = new NativeHostWorkerRelay({
      workerStart() { throw new Error("unreachable"); },
      workerAdvance() { throw new Error("unreachable"); },
      workerInterrupt() { throw new Error("unreachable"); },
      workerFinish() { throw new Error("unreachable"); },
      workerAbort() { throw new Error("unreachable"); },
      workerRecoverySuccessorTeardown(value, digest) {
        calls.push({ teardownGeneration: value, cancellationRequestSha256: digest });
        const proof = new Uint8Array(40);
        new DataView(proof.buffer).setBigUint64(0, value, false);
        proof.set(digest, 8);
        return proof;
      },
    });

    const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
    const [result, duplicate] = await Promise.all([
      coordinator.confirmRecoverySuccessorPendingGenerationTeardown(
        "exl_successor",
        generation,
        ExecutionLeaseState.REVOKED,
      ),
      coordinator.confirmRecoverySuccessorPendingGenerationTeardown(
        "exl_successor",
        generation,
        ExecutionLeaseState.REVOKED,
      ),
    ]);

    expect(result.receiptSha256).toEqual(new Uint8Array(32).fill(0x5a));
    expect(duplicate).toEqual(result);
    expect(calls).toEqual([
      {
        teardownGeneration: generation,
        cancellationRequestSha256,
      },
      {
        executionLeaseUid: "exl_successor",
        workerGeneration: generation,
        nativeProof: expect.any(Uint8Array),
      },
    ]);
  });

test("restart recovery enumerates and coalesces exact recovery-successor teardown", async () => {
    const generation = 29n;
    const cancellationRequestSha256 = new Uint8Array(32).fill(0x32);
    const proof = deferred<Uint8Array>();
    let receiptSha256: Uint8Array | undefined;
    let nativeCalls = 0;
    const pending = () => ({
      successorExecutionLeaseUid: "exl_successor",
      cancellationRequestSha256,
      workerGeneration: generation,
      ...(receiptSha256 === undefined ? {} : { receiptSha256 }),
    });
    const repository = {
      trustedNow: () => NOW,
      materializeExpiredAutonomySessions: () => [],
      materializeExpiredGrantAuthority: () => ({
        grantAuditEnvelopes: [],
        expiredGrantUids: [],
        leaseCutoffs: [],
        recoverySuccessorCutoffs: [],
        pendingGenerationTeardowns: [],
      }),
      listPendingExecutionLeaseInterruptions: () => [],
      listPendingBudgetConsumedLeaseSupersessions: () => [],
      listPendingAccountingCapSiblingSuspensions: () => [],
      listPendingIntelligenceTurnCancellations: () => [],
      listPendingAutonomyGenerationTeardowns: () => [],
      listPendingGrantGenerationTeardowns: () => [],
      listPendingGrantExpiryGenerationTeardowns: () => [],
      listPendingBudgetPreconsumeGenerationTeardowns: () => [],
      listPendingRecoverySuccessorGenerationTeardowns: () =>
        receiptSha256 === undefined ? [pending()] : [],
      findExecutionLease: () => ({ state: ExecutionLeaseState.REVOKED }),
      findRecoverySuccessorPendingGenerationTeardown: pending,
      confirmRecoverySuccessorPendingGenerationTeardown() {
        receiptSha256 = new Uint8Array(32).fill(0x5b);
        return pending();
      },
    } as unknown as DurableSpaceLedgerRepository;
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
      workerRecoverySuccessorTeardown(value, digest) {
        nativeCalls += 1;
        return proof.promise.then(() => {
          const body = new Uint8Array(40);
          new DataView(body.buffer).setBigUint64(0, value, false);
          body.set(digest, 8);
          return body;
        });
      },
    });
    const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
    expect(coordinator.recoverPendingInterruptions()).toBe(1);
    const joined = coordinator.confirmRecoverySuccessorPendingGenerationTeardown(
      "exl_successor",
      generation,
      ExecutionLeaseState.REVOKED,
    );
    expect(nativeCalls).toBe(1);
    proof.resolve(new Uint8Array());
    expect(await joined).toMatchObject({
      successorExecutionLeaseUid: "exl_successor",
      workerGeneration: generation,
      receiptSha256: new Uint8Array(32).fill(0x5b),
    });
    expect(coordinator.recoverPendingInterruptions()).toBe(0);
    expect(nativeCalls).toBe(1);
  });

test("awaits startup interruption recovery until durable teardown receipts settle", async () => {
    const generation = 41n;
    const requestSha256 = new Uint8Array(32).fill(0x41);
    const revocationSha256 = new Uint8Array(32).fill(0x42);
    const proof = deferred<Uint8Array>();
    let pending = true;
    let nativeCalls = 0;
    const repository = {
      trustedNow: () => NOW,
      materializeExpiredAutonomySessions: () => [],
      materializeExpiredGrantAuthority: () => ({
        grantAuditEnvelopes: [],
        expiredGrantUids: [],
        leaseCutoffs: [],
        recoverySuccessorCutoffs: [],
        pendingGenerationTeardowns: [],
      }),
      listPendingExecutionLeaseInterruptions: () => [],
      listPendingBudgetConsumedLeaseSupersessions: () => [],
      listPendingAccountingCapSiblingSuspensions: () => [],
      listPendingIntelligenceTurnCancellations: () => [],
      listPendingAutonomyGenerationTeardowns: () => [],
      listPendingGrantGenerationTeardowns: () =>
        pending
          ? [{
            grantUid: "grt_pending",
            executionLeaseUid: "exl_grant_pending",
            workerGeneration: generation,
            revocationSha256,
            requestSha256,
          }]
          : [],
      listPendingGrantExpiryGenerationTeardowns: () => [],
      listPendingRecoverySuccessorGenerationTeardowns: () => [],
      listPendingBudgetPreconsumeGenerationTeardowns: () => [],
      findGrantGenerationTeardown: () =>
        pending
          ? {
            grantUid: "grt_pending",
            executionLeaseUid: "exl_grant_pending",
            workerGeneration: generation,
            revocationSha256,
            requestSha256,
          }
          : undefined,
      confirmGrantGenerationTeardown() {
        pending = false;
        return {
          grantUid: "grt_pending",
          executionLeaseUid: "exl_grant_pending",
          workerGeneration: generation,
          revocationSha256,
          requestSha256,
          nativeProof: new Uint8Array(40),
          observedAt: timestamp(0),
          confirmedAt: timestamp(0),
          receiptSha256: new Uint8Array(32).fill(0x43),
        };
      },
    } as unknown as DurableSpaceLedgerRepository;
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
      workerRecoverySuccessorTeardown(value, digest) {
        nativeCalls += 1;
        return proof.promise.then(() => {
          const body = new Uint8Array(40);
          new DataView(body.buffer).setBigUint64(0, value, false);
          body.set(digest, 8);
          return body;
        });
      },
    });
    const coordinator = new HostWorkerExecutionCoordinator(repository, relay);

    const settled = coordinator.recoverPendingInterruptionsUntilSettled();
    await drainMicrotasks();

    expect(nativeCalls).toBe(1);
    let finished = false;
    settled.then(() => { finished = true; }).catch(() => {});
    await drainMicrotasks();
    expect(finished).toBe(false);

    proof.resolve(new Uint8Array());
    expect(await settled).toBe(1);
    expect(pending).toBe(false);
    await expect(coordinator.recoverPendingInterruptionsUntilSettled())
      .resolves.toBe(0);
  });

test("startup interruption recovery waits for every barrier before surfacing remaining durable failure", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const pending = new Set(["exl_first", "exl_second"]);
    const repository = recoveryRepository({
      listPendingGrantGenerationTeardowns: () =>
        [...pending].map((executionLeaseUid) => ({
          grantUid: `grt_${executionLeaseUid}`,
          executionLeaseUid,
          workerGeneration: 1n,
          revocationSha256: new Uint8Array(32).fill(0x51),
          requestSha256: new Uint8Array(32).fill(0x52),
        })),
    });
    const coordinator = new HostWorkerExecutionCoordinator(
      repository,
      inertRelay(),
    );
    const calls: string[] = [];
    coordinator.teardownGrantIssuedGeneration = async (executionLeaseUid) => {
      calls.push(executionLeaseUid);
      if (executionLeaseUid === "exl_first") {
        await first.promise;
        throw new Error("first teardown failed");
      }
      await second.promise;
      pending.delete(executionLeaseUid);
      return {} as Awaited<ReturnType<
        HostWorkerExecutionCoordinator["teardownGrantIssuedGeneration"]
      >>;
    };

    const recovery = coordinator.recoverPendingInterruptionsUntilSettled();
    await drainMicrotasks();
    expect(calls).toEqual(["exl_first", "exl_second"]);

    let settled = false;
    recovery.catch(() => { settled = true; });
    first.resolve();
    await drainMicrotasks();

    expect(settled).toBe(false);

    second.resolve();
    await expect(recovery).rejects.toThrow("WORKER_INTERRUPTION_RECOVERY_PENDING");
  });

test("startup interruption recovery surfaces barrier failure even when durable pending clears", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const pending = new Set(["exl_first", "exl_second"]);
    const repository = recoveryRepository({
      listPendingGrantGenerationTeardowns: () =>
        [...pending].map((executionLeaseUid) => ({
          grantUid: `grt_${executionLeaseUid}`,
          executionLeaseUid,
          workerGeneration: 1n,
          revocationSha256: new Uint8Array(32).fill(0x53),
          requestSha256: new Uint8Array(32).fill(0x54),
        })),
    });
    const coordinator = new HostWorkerExecutionCoordinator(
      repository,
      inertRelay(),
    );
    coordinator.teardownGrantIssuedGeneration = async (executionLeaseUid) => {
      if (executionLeaseUid === "exl_first") {
        await first.promise;
        pending.delete(executionLeaseUid);
        throw new Error("first teardown failed");
      }
      await second.promise;
      pending.delete(executionLeaseUid);
      return {} as Awaited<ReturnType<
        HostWorkerExecutionCoordinator["teardownGrantIssuedGeneration"]
      >>;
    };

    const recovery = coordinator.recoverPendingInterruptionsUntilSettled();
    await drainMicrotasks();

    first.resolve();
    second.resolve();

    await expect(recovery).rejects.toThrow("WORKER_INTERRUPTION_RECOVERY_PENDING");
  });

test("startup interruption recovery repeats passes until every durable category is empty", async () => {
    let phase: "first" | "second" | "done" = "first";
    const calls: string[] = [];
    const repository = recoveryRepository({
      listPendingGrantGenerationTeardowns: () =>
        phase === "first"
          ? [{
            grantUid: "grt_first",
            executionLeaseUid: "exl_first",
            workerGeneration: 1n,
            revocationSha256: new Uint8Array(32).fill(0x61),
            requestSha256: new Uint8Array(32).fill(0x62),
          }]
          : phase === "second"
          ? [{
            grantUid: "grt_second",
            executionLeaseUid: "exl_second",
            workerGeneration: 2n,
            revocationSha256: new Uint8Array(32).fill(0x63),
            requestSha256: new Uint8Array(32).fill(0x64),
          }]
          : [],
    });
    const coordinator = new HostWorkerExecutionCoordinator(
      repository,
      inertRelay(),
    );
    coordinator.teardownGrantIssuedGeneration = async (executionLeaseUid) => {
      calls.push(executionLeaseUid);
      phase = phase === "first" ? "second" : "done";
      return {} as Awaited<ReturnType<
        HostWorkerExecutionCoordinator["teardownGrantIssuedGeneration"]
      >>;
    };

    await expect(coordinator.recoverPendingInterruptionsUntilSettled())
      .resolves.toBe(2);

    expect(calls).toEqual(["exl_first", "exl_second"]);
  });

test("withdrawn recovered execution keeps startup recovery pending until durable cleanup settles", async () => {
    const executionLeaseUid = "exl_withdrawn";
    const generation = 88n;
    const interruptionSha256 = new Uint8Array(32).fill(0x88);
    let pending = true;
    const interruption = {
      request: create(RevokeExecutionLeaseRequestSchema, {
        executionLeaseUid,
        reasonRef: "cancelled",
      }),
      interruption: create(ExecutionLeaseInterruptionSchema, {
        reasonRef: "cancelled",
        workerGeneration: generation,
        forceAt: timestamp(0),
      }),
      interruptionSha256,
    };
    const repository = recoveryRepository({
      listPendingExecutionLeaseInterruptions: () =>
        pending ? [interruption] : [],
      findExecutionLeaseInterruption: () => interruption,
      findBudgetConsumedLeaseSupersession: () => undefined,
      findAccountingCapSiblingSuspension: () => undefined,
      findExecutionLeaseInterruptionFinalization: () => undefined,
      finalizeAgentTurnExecutionLeaseForcedCleanup: () => {
        pending = false;
        return {} as ReturnType<
          DurableSpaceLedgerRepository[
            "finalizeAgentTurnExecutionLeaseForcedCleanup"
          ]
        >;
      },
    });
    const relay = {
      ...inertRelay(),
      async forceCleanup(value: bigint, digest: Uint8Array) {
        return {
          generation: value,
          interruptionSha256: new Uint8Array(digest),
          processGroupReaped: true as const,
        };
      },
    };
    const coordinator = new HostWorkerExecutionCoordinator(
      repository,
      relay as WorkerRelay,
      {
        scheduler: {
          now: () => new Date(NOW.getTime() + 60_000),
          waitUntil: () => new Promise(() => {}),
        },
      },
    );

    const recovery = coordinator.recoverPendingInterruptionsUntilSettled();
    coordinator.withdrawInterruptedGenerationForSupervisorCleanup(
      executionLeaseUid,
      generation,
    );
    await drainMicrotasks();

    let settled = false;
    recovery.then(() => { settled = true; }).catch(() => { settled = true; });
    await drainMicrotasks();
    expect(settled).toBe(false);

    await coordinator.forceInterruptedGenerationForSupervisorCleanup(
      executionLeaseUid,
      generation,
    );
    await expect(recovery).resolves.toBe(1);
  });

test("startup interruption recovery rejects instead of hanging on permanent forced-cleanup blockage", async () => {
    const scheduler = new ManualDeadlineScheduler(NOW);
    const executionLeaseUid = "exl_force_blocked";
    const generation = 77n;
    const interruptionSha256 = new Uint8Array(32).fill(0x77);
    const interruption = {
      request: create(RevokeExecutionLeaseRequestSchema, {
        executionLeaseUid,
        reasonRef: "cancelled",
      }),
      interruption: create(ExecutionLeaseInterruptionSchema, {
        reasonRef: "cancelled",
        workerGeneration: generation,
        forceAt: timestamp(0),
      }),
      interruptionSha256,
    };
    const repository = recoveryRepository({
      listPendingExecutionLeaseInterruptions: () => [interruption],
      findExecutionLeaseInterruption: () => interruption,
      findBudgetConsumedLeaseSupersession: () => undefined,
      findAccountingCapSiblingSuspension: () => undefined,
      findExecutionLeaseInterruptionFinalization: () => undefined,
    });
    const relay = {
      ...inertRelay(),
      async forceCleanup() {
        return {
          generation,
          interruptionSha256: new Uint8Array(32).fill(0x00),
          processGroupReaped: false as const,
        };
      },
    } as unknown as WorkerRelay;
    const coordinator = new HostWorkerExecutionCoordinator(
      repository,
      relay,
      { scheduler },
    );

    const recovery = coordinator.recoverPendingInterruptionsUntilSettled();
    await drainMicrotasks();
    await drainMicrotasks();

    const outcome = await Promise.race([
      recovery.then(
        () => "resolved",
        (error) => error instanceof Error ? error.message : String(error),
      ),
      drainMicrotasks().then(() => "pending"),
    ]);

    expect(outcome).toContain("WORKER_INTERRUPTION_RECOVERY_PENDING");
  });
});
