import { describe, expect, test } from "bun:test";
import {
  DurableSpaceLedgerRepository,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  HostWorkerExecutionCoordinator,
  NOW,
  NativeHostWorkerRelay,
  canonicalProtoBytes,
  deferred,
  drainMicrotasks,
  session,
  signedLease,
  timestamp,
  type ExecutionLease,
} from "./host-worker-execution-test-support.ts";

describe("Host Worker execution recovery", () => {
test("execute waits for startup recovery barrier and rereads the lease before Worker start", async () => {
    const token = signedLease();
    const generation = 43n;
    const requestSha256 = new Uint8Array(32).fill(0x44);
    const revocationSha256 = new Uint8Array(32).fill(0x45);
    const proof = deferred<Uint8Array>();
    let pending = true;
    let findLeaseCalls = 0;
    let nativeCalls = 0;
    let workerStarts = 0;
    const repository = {
      trustedNow: () => NOW,
      findExecutionLease: () => {
        findLeaseCalls += 1;
        return { lease: token, state: ExecutionLeaseState.ISSUED };
      },
      findExecutionLeaseCompletion: () => undefined,
      findExecutionLeaseInterruptionFinalization: () => undefined,
      findAgentSession: () => session(),
      findBudgetConsumedLeaseSupersession: () => undefined,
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
          receiptSha256: new Uint8Array(32).fill(0x46),
        };
      },
      allocateExecutionLeaseWorkerGeneration: () => 1n,
    } as unknown as DurableSpaceLedgerRepository;
    const relay = new NativeHostWorkerRelay({
      workerStart() {
        workerStarts += 1;
        throw new Error("START_AFTER_RECOVERY_BARRIER");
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
        return new Uint8Array();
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
    const execution = coordinator.execute(
      canonicalProtoBytes(ExecutionLeaseSchema, token),
    );
    await drainMicrotasks();

    expect(nativeCalls).toBe(1);
    expect(workerStarts).toBe(0);

    proof.resolve(new Uint8Array());
    await expect(execution).rejects.toThrow("START_AFTER_RECOVERY_BARRIER");
    expect(workerStarts).toBe(1);
    expect(findLeaseCalls).toBeGreaterThan(1);
  });

test("execute materializes a newly due Grant expiry before allocating Worker generation", async () => {
    const token = signedLease();
    let materialized = false;
    let workerStarts = 0;
    let allocations = 0;
    const repository = {
      trustedNow: () => NOW,
      findExecutionLease: () => ({
        lease: token,
        state: materialized
          ? ExecutionLeaseState.EXPIRED
          : ExecutionLeaseState.ISSUED,
      }),
      findExecutionLeaseCompletion: () => undefined,
      findExecutionLeaseInterruptionFinalization: () => undefined,
      findAgentSession: () => session(),
      findBudgetConsumedLeaseSupersession: () => undefined,
      materializeExpiredAutonomySessions: () => [],
      materializeExpiredGrantAuthority: () => {
        materialized = true;
        return {
          grantAuditEnvelopes: [],
          expiredGrantUids: ["grt_due"],
          leaseCutoffs: [],
          recoverySuccessorCutoffs: [],
          pendingGenerationTeardowns: [],
        };
      },
      listPendingExecutionLeaseInterruptions: () => [],
      listPendingBudgetConsumedLeaseSupersessions: () => [],
      listPendingAccountingCapSiblingSuspensions: () => [],
      listPendingIntelligenceTurnCancellations: () => [],
      listPendingAutonomyGenerationTeardowns: () => [],
      listPendingGrantGenerationTeardowns: () => [],
      listPendingGrantExpiryGenerationTeardowns: () => [],
      listPendingRecoverySuccessorGenerationTeardowns: () => [],
      listPendingBudgetPreconsumeGenerationTeardowns: () => [],
      allocateExecutionLeaseWorkerGeneration: () => {
        allocations += 1;
        return 1n;
      },
    } as unknown as DurableSpaceLedgerRepository;
    const relay = new NativeHostWorkerRelay({
      workerStart() {
        workerStarts += 1;
        throw new Error("WORKER_STARTED_AFTER_DUE_GRANT_EXPIRY");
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
        return new Uint8Array();
      },
    });
    const coordinator = new HostWorkerExecutionCoordinator(
      repository,
      relay,
    );

    await expect(coordinator.execute(
      canonicalProtoBytes(ExecutionLeaseSchema, token),
    )).rejects.toThrow("EXECUTION_LEASE_REPLAYED");

    expect(materialized).toBe(true);
    expect(allocations).toBe(0);
    expect(workerStarts).toBe(0);
  });

test("persists Budget teardown proof before issuing an allocated-generation replacement", async () => {
    const calls: string[] = [];
    const generation = 31n;
    const requestSha256 = new Uint8Array(32).fill(0x72);
    const replacement = signedLease();
    replacement.executionLeaseUid = "exl_budget_replacement";
    replacement.predecessorExecutionLeaseUid = "exl_budget_predecessor";
    let receipt:
      | {
        readonly workerGeneration: bigint;
        readonly teardownRequestSha256: Uint8Array;
      }
      | undefined;
    const request = {
      predecessorExecutionLeaseUid: replacement.predecessorExecutionLeaseUid,
      workerGeneration: generation,
      requestSha256,
    };
    const repository = {
      trustedNow: () => NOW,
      findExecutionLeaseWorkerGeneration: () => generation,
      beginBudgetPreconsumeGenerationTeardown() {
        calls.push("begin");
        return request;
      },
      findBudgetPreconsumeGenerationTeardown() {
        return { request, ...(receipt === undefined ? {} : { receipt }) };
      },
      confirmBudgetPreconsumeGenerationTeardown(
        _predecessorUid: string,
        proof: {
          readonly workerGeneration: bigint;
          readonly teardownRequestSha256?: Uint8Array;
        },
      ) {
        calls.push("confirm");
        receipt = {
          workerGeneration: proof.workerGeneration,
          teardownRequestSha256: requestSha256,
        };
        return receipt;
      },
      issueNarrowedAgentTurnReplacementLease(value: ExecutionLease) {
        if (receipt === undefined) throw new Error("receipt missing");
        calls.push("issue");
        return value;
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
        calls.push(`native:${value}`);
        const proof = new Uint8Array(40);
        new DataView(proof.buffer).setBigUint64(0, value, false);
        proof.set(digest, 8);
        return proof;
      },
    });
    const coordinator = new HostWorkerExecutionCoordinator(
      repository,
      relay,
    );

    expect(
      await coordinator.issueBudgetInvalidatedAgentTurnReplacement(
        replacement,
        "budget-teardown",
      ),
    ).toEqual(replacement);
    expect(
      await coordinator.issueBudgetInvalidatedAgentTurnReplacement(
        replacement,
        "budget-teardown",
      ),
    ).toEqual(replacement);
    expect(calls).toEqual([
      "begin",
      "native:31",
      "confirm",
      "issue",
      "begin",
      "issue",
    ]);
  });

test("persists native absence for an allocated accounting sibling generation", async () => {
    const calls: string[] = [];
    const executionLeaseUid = "exl_accounting_issued";
    const generation = 37n;
    const requestSha256 = new Uint8Array(32).fill(0x73);
    const request = {
      predecessorExecutionLeaseUid: executionLeaseUid,
      workerGeneration: generation,
      requestSha256,
    };
    let receipt:
      | {
        readonly predecessorExecutionLeaseUid: string;
        readonly workerGeneration: bigint;
        readonly teardownRequestSha256: Uint8Array;
      }
      | undefined;
    const teardown = () => ({
      request,
      ...(receipt === undefined ? {} : { receipt }),
    });
    const repository = {
      trustedNow: () => NOW,
      findAccountingCapSiblingSuspension: () => ({
        executionLeaseUid,
        priorLeaseState: ExecutionLeaseState.ISSUED,
        pendingGenerationTeardown: teardown(),
      }),
      findBudgetPreconsumeGenerationTeardown: teardown,
      confirmBudgetPreconsumeGenerationTeardown(
        value: string,
        proof: {
          readonly workerGeneration: bigint;
          readonly teardownRequestSha256?: Uint8Array;
        },
      ) {
        calls.push("confirm");
        receipt = {
          predecessorExecutionLeaseUid: value,
          workerGeneration: proof.workerGeneration,
          teardownRequestSha256: requestSha256,
        };
        return receipt;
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
        calls.push(`native:${value}`);
        const proof = new Uint8Array(40);
        new DataView(proof.buffer).setBigUint64(0, value, false);
        proof.set(digest, 8);
        return proof;
      },
    });
    const coordinator = new HostWorkerExecutionCoordinator(
      repository,
      relay,
    );

    expect(
      await coordinator.teardownAccountingCapIssuedSiblingGeneration(
        executionLeaseUid,
      ),
    ).toMatchObject({
      predecessorExecutionLeaseUid: executionLeaseUid,
      workerGeneration: generation,
      teardownRequestSha256: requestSha256,
    });
    expect(
      await coordinator.teardownAccountingCapIssuedSiblingGeneration(
        executionLeaseUid,
      ),
    ).toMatchObject({
      predecessorExecutionLeaseUid: executionLeaseUid,
      workerGeneration: generation,
      teardownRequestSha256: requestSha256,
    });
    expect(calls).toEqual(["native:37", "confirm"]);
  });
});
