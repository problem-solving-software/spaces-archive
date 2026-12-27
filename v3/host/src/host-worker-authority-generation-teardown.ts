import {
ExecutionLeaseState
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
type AutonomyGenerationTeardownReceipt,
type GrantExpiryGenerationTeardownReceipt,
type GrantGenerationTeardownReceipt
} from "./durable-space-ledger.ts";
import type {
VerifiedWorkerGenerationTeardown
} from "./native-host-worker-relay.ts";


import {
HostWorkerExecutionError
} from "./host-worker-execution-contracts.ts";
import * as deadlines from "./host-worker-execution-deadlines.ts";
import {
coordinatorState,
type CoordinatorOwner
} from "./host-worker-execution-state.ts";

export async function teardownAutonomyIssuedGeneration(owner: CoordinatorOwner,
    executionLeaseUid: string,
  ): Promise<AutonomyGenerationTeardownReceipt> {
  const context = coordinatorState(owner);
    const existing = context.autonomyGenerationTeardowns.get(executionLeaseUid);
    if (existing !== undefined) return existing;
    const attempt = (async () => {
      const teardown = context.ledger.findAutonomyGenerationTeardown(
        executionLeaseUid,
      );
      if (teardown === undefined) {
        throw new HostWorkerExecutionError(
          "WORKER_AUTONOMY_GENERATION_TEARDOWN_MISSING",
        );
      }
      const active = context.activeExecutions.get(executionLeaseUid);
      if (
        active !== undefined &&
        active.generation !== teardown.workerGeneration
      ) {
        throw new HostWorkerExecutionError(
          "WORKER_AUTONOMY_GENERATION_MISMATCH",
        );
      }
      if (active !== undefined) {
        active.preconsumeCancellationState = teardown.terminalState;
      }
      if ("receiptSha256" in teardown) {
        if (active !== undefined) active.preconsumeCleanupConfirmed = true;
        return teardown;
      }
      const teardownGeneration = context.relay.teardownGeneration ??
        context.relay.teardownRecoverySuccessor;
      if (teardownGeneration === undefined) {
        if (active !== undefined) {
          try {
            await deadlines.cleanupPreconsume(owner, active);
          } catch (cleanupError) {
            throw new HostWorkerExecutionError(
              "WORKER_AUTONOMY_GENERATION_TEARDOWN_UNAVAILABLE",
              { cause: cleanupError },
            );
          }
        }
        throw new HostWorkerExecutionError(
          "WORKER_AUTONOMY_GENERATION_TEARDOWN_UNAVAILABLE",
        );
      }
      let nativeProof: Promise<VerifiedWorkerGenerationTeardown>;
      try {
        nativeProof = Promise.resolve(
          teardownGeneration.call(
            context.relay,
            teardown.workerGeneration,
            Uint8Array.from(teardown.requestSha256),
          ),
        );
      } catch (error) {
        nativeProof = Promise.reject(error);
      }
      if (active !== undefined) {
        // Publish physical-cleanup ownership before operation 16 can reject a
        // blocked start. Generic abort may run only after this exact attempt
        // has settled unsuccessfully.
        active.preconsumeBrandedTeardown = nativeProof;
      }
      let proof: VerifiedWorkerGenerationTeardown;
      try {
        proof = await nativeProof;
      } catch (error) {
        if (active !== undefined) {
          try {
            await deadlines.cleanupPreconsume(owner, active);
          } catch (cleanupError) {
            throw new HostWorkerExecutionError(
              "WORKER_AUTONOMY_GENERATION_TEARDOWN_PROOF_UNAVAILABLE",
              { cause: new AggregateError([error, cleanupError]) },
            );
          }
        }
        throw new HostWorkerExecutionError(
          "WORKER_AUTONOMY_GENERATION_TEARDOWN_PROOF_UNAVAILABLE",
          { cause: error },
        );
      }
      // A branded proof establishes physical cleanup independently of the
      // following durable receipt CAS. Confirmation failure must never race a
      // generic abort against an already successful operation 16.
      if (active !== undefined) active.preconsumeCleanupConfirmed = true;
      try {
        return context.ledger.confirmAutonomyGenerationTeardown(
          executionLeaseUid,
          proof,
          context.scheduler.now(),
        );
      } catch (error) {
        throw new HostWorkerExecutionError(
          "WORKER_AUTONOMY_GENERATION_TEARDOWN_CONFIRMATION_FAILED",
          { cause: error },
        );
      }
    })();
    context.autonomyGenerationTeardowns.set(executionLeaseUid, attempt);
    try {
      return await attempt;
    } finally {
      if (context.autonomyGenerationTeardowns.get(executionLeaseUid) === attempt) {
        context.autonomyGenerationTeardowns.delete(executionLeaseUid);
      }
    }
  }

export async function teardownGrantIssuedGeneration(owner: CoordinatorOwner,
    executionLeaseUid: string,
  ): Promise<GrantGenerationTeardownReceipt> {
  const context = coordinatorState(owner);
    const existing = context.grantGenerationTeardowns.get(executionLeaseUid);
    if (existing !== undefined) return existing;
    const attempt = (async () => {
      const teardown = context.ledger.findGrantGenerationTeardown(
        executionLeaseUid,
      );
      if (teardown === undefined) {
        throw new HostWorkerExecutionError(
          "WORKER_GRANT_GENERATION_TEARDOWN_MISSING",
        );
      }
      const active = context.activeExecutions.get(executionLeaseUid);
      if (
        active !== undefined &&
        active.generation !== teardown.workerGeneration
      ) {
        throw new HostWorkerExecutionError(
          "WORKER_GRANT_GENERATION_MISMATCH",
        );
      }
      if (active !== undefined) {
        active.preconsumeCancellationState = ExecutionLeaseState.REVOKED;
      }
      if ("receiptSha256" in teardown) {
        if (active !== undefined) active.preconsumeCleanupConfirmed = true;
        return teardown;
      }
      const teardownGeneration = context.relay.teardownGeneration ??
        context.relay.teardownRecoverySuccessor;
      if (teardownGeneration === undefined) {
        if (active !== undefined) {
          try {
            await deadlines.cleanupPreconsume(owner, active);
          } catch (cleanupError) {
            throw new HostWorkerExecutionError(
              "WORKER_GRANT_GENERATION_TEARDOWN_UNAVAILABLE",
              { cause: cleanupError },
            );
          }
        }
        throw new HostWorkerExecutionError(
          "WORKER_GRANT_GENERATION_TEARDOWN_UNAVAILABLE",
        );
      }
      let nativeProof: Promise<VerifiedWorkerGenerationTeardown>;
      try {
        nativeProof = Promise.resolve(
          teardownGeneration.call(
            context.relay,
            teardown.workerGeneration,
            Uint8Array.from(teardown.requestSha256),
          ),
        );
      } catch (error) {
        nativeProof = Promise.reject(error);
      }
      if (active !== undefined) {
        active.preconsumeBrandedTeardown = nativeProof;
      }
      let proof: VerifiedWorkerGenerationTeardown;
      try {
        proof = await nativeProof;
      } catch (error) {
        if (active !== undefined) {
          try {
            await deadlines.cleanupPreconsume(owner, active);
          } catch (cleanupError) {
            throw new HostWorkerExecutionError(
              "WORKER_GRANT_GENERATION_TEARDOWN_PROOF_UNAVAILABLE",
              { cause: new AggregateError([error, cleanupError]) },
            );
          }
        }
        throw new HostWorkerExecutionError(
          "WORKER_GRANT_GENERATION_TEARDOWN_PROOF_UNAVAILABLE",
          { cause: error },
        );
      }
      if (active !== undefined) active.preconsumeCleanupConfirmed = true;
      try {
        return context.ledger.confirmGrantGenerationTeardown(
          executionLeaseUid,
          proof,
          context.scheduler.now(),
        );
      } catch (error) {
        throw new HostWorkerExecutionError(
          "WORKER_GRANT_GENERATION_TEARDOWN_CONFIRMATION_FAILED",
          { cause: error },
        );
      }
    })();
    context.grantGenerationTeardowns.set(executionLeaseUid, attempt);
    try {
      return await attempt;
    } finally {
      if (context.grantGenerationTeardowns.get(executionLeaseUid) === attempt) {
        context.grantGenerationTeardowns.delete(executionLeaseUid);
      }
    }
  }

export async function teardownGrantExpiryIssuedGeneration(owner: CoordinatorOwner,
    executionLeaseUid: string,
  ): Promise<GrantExpiryGenerationTeardownReceipt> {
  const context = coordinatorState(owner);
    const existing =
      context.grantExpiryGenerationTeardowns.get(executionLeaseUid);
    if (existing !== undefined) return existing;
    const attempt = (async () => {
      const teardown = context.ledger.findGrantExpiryGenerationTeardown(
        executionLeaseUid,
      );
      if (teardown === undefined) {
        throw new HostWorkerExecutionError(
          "WORKER_GRANT_EXPIRY_GENERATION_TEARDOWN_MISSING",
        );
      }
      const active = context.activeExecutions.get(executionLeaseUid);
      if (
        active !== undefined &&
        active.generation !== teardown.workerGeneration
      ) {
        throw new HostWorkerExecutionError(
          "WORKER_GRANT_EXPIRY_GENERATION_MISMATCH",
        );
      }
      if (active !== undefined) {
        active.preconsumeCancellationState = ExecutionLeaseState.EXPIRED;
      }
      if ("receiptSha256" in teardown) {
        if (active !== undefined) active.preconsumeCleanupConfirmed = true;
        return teardown;
      }
      const teardownGeneration = context.relay.teardownGeneration ??
        context.relay.teardownRecoverySuccessor;
      if (teardownGeneration === undefined) {
        if (active !== undefined) {
          try {
            await deadlines.cleanupPreconsume(owner, active);
          } catch (cleanupError) {
            throw new HostWorkerExecutionError(
              "WORKER_GRANT_EXPIRY_GENERATION_TEARDOWN_UNAVAILABLE",
              { cause: cleanupError },
            );
          }
        }
        throw new HostWorkerExecutionError(
          "WORKER_GRANT_EXPIRY_GENERATION_TEARDOWN_UNAVAILABLE",
        );
      }
      let nativeProof: Promise<VerifiedWorkerGenerationTeardown>;
      try {
        nativeProof = Promise.resolve(
          teardownGeneration.call(
            context.relay,
            teardown.workerGeneration,
            Uint8Array.from(teardown.requestSha256),
          ),
        );
      } catch (error) {
        nativeProof = Promise.reject(error);
      }
      if (active !== undefined) {
        active.preconsumeBrandedTeardown = nativeProof;
      }
      let proof: VerifiedWorkerGenerationTeardown;
      try {
        proof = await nativeProof;
      } catch (error) {
        if (active !== undefined) {
          try {
            await deadlines.cleanupPreconsume(owner, active);
          } catch (cleanupError) {
            throw new HostWorkerExecutionError(
              "WORKER_GRANT_EXPIRY_GENERATION_TEARDOWN_PROOF_UNAVAILABLE",
              { cause: new AggregateError([error, cleanupError]) },
            );
          }
        }
        throw new HostWorkerExecutionError(
          "WORKER_GRANT_EXPIRY_GENERATION_TEARDOWN_PROOF_UNAVAILABLE",
          { cause: error },
        );
      }
      if (active !== undefined) active.preconsumeCleanupConfirmed = true;
      try {
        return context.ledger.confirmGrantExpiryGenerationTeardown(
          executionLeaseUid,
          proof,
          context.scheduler.now(),
        );
      } catch (error) {
        throw new HostWorkerExecutionError(
          "WORKER_GRANT_EXPIRY_GENERATION_TEARDOWN_CONFIRMATION_FAILED",
          { cause: error },
        );
      }
    })();
    context.grantExpiryGenerationTeardowns.set(executionLeaseUid, attempt);
    try {
      return await attempt;
    } finally {
      if (
        context.grantExpiryGenerationTeardowns.get(executionLeaseUid) ===
          attempt
      ) {
        context.grantExpiryGenerationTeardowns.delete(executionLeaseUid);
      }
    }
  }
