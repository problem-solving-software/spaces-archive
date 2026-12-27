import type { ExecutionLease } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
ExecutionLeaseState
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
type RecoverySuccessorPendingGenerationTeardown
} from "./durable-space-ledger.ts";
import type {
VerifiedRecoverySuccessorTeardown,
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

export async function confirmRecoverySuccessorPendingGenerationTeardown(owner: CoordinatorOwner,
    successorExecutionLeaseUid: string,
    generation: bigint,
    state: ExecutionLeaseState.REVOKED | ExecutionLeaseState.EXPIRED,
  ): Promise<RecoverySuccessorPendingGenerationTeardown> {
  const context = coordinatorState(owner);
    const existingAttempt = context.recoverySuccessorGenerationTeardowns.get(
      successorExecutionLeaseUid,
    );
    if (existingAttempt !== undefined) return existingAttempt;
    const attempt = confirmRecoverySuccessorPendingGenerationTeardownInternal(owner,
      successorExecutionLeaseUid,
      generation,
      state,
    );
    context.recoverySuccessorGenerationTeardowns.set(
      successorExecutionLeaseUid,
      attempt,
    );
    try {
      return await attempt;
    } finally {
      if (
        context.recoverySuccessorGenerationTeardowns.get(
          successorExecutionLeaseUid,
        ) === attempt
      ) {
        context.recoverySuccessorGenerationTeardowns.delete(
          successorExecutionLeaseUid,
        );
      }
    }
  }

export async function confirmRecoverySuccessorPendingGenerationTeardownInternal(owner: CoordinatorOwner,
    successorExecutionLeaseUid: string,
    generation: bigint,
    state: ExecutionLeaseState.REVOKED | ExecutionLeaseState.EXPIRED,
  ): Promise<RecoverySuccessorPendingGenerationTeardown> {
  const context = coordinatorState(owner);
    const pending = context.ledger.findRecoverySuccessorPendingGenerationTeardown(
      successorExecutionLeaseUid,
    );
    if (pending === undefined || pending.workerGeneration !== generation) {
      throw new HostWorkerExecutionError(
        "WORKER_RECOVERY_SUCCESSOR_TEARDOWN_BINDING_MISMATCH",
      );
    }
    const active = context.activeExecutions.get(successorExecutionLeaseUid);
    if (
      active !== undefined &&
      (active.generation !== generation || active.interruptionCommitted)
    ) {
      throw new HostWorkerExecutionError(
        "WORKER_RECOVERY_SUCCESSOR_TEARDOWN_GENERATION_MISMATCH",
      );
    }
    if (active !== undefined) {
      // The durable cutoff already committed before this method is reachable.
      // Publish that truth to the losing start path before native teardown can
      // make its blocked operation-7 promise reject.
      active.preconsumeCancellationState = state;
    }
    if (pending.receiptSha256 !== undefined) {
      if (active !== undefined) active.preconsumeCleanupConfirmed = true;
      return pending;
    }
    const teardownRecoverySuccessor = context.relay.teardownRecoverySuccessor;
    if (teardownRecoverySuccessor === undefined) {
      if (active !== undefined) {
        try {
          await deadlines.cleanupPreconsume(owner, active);
        } catch (cleanupError) {
          throw new HostWorkerExecutionError(
            "WORKER_RECOVERY_SUCCESSOR_TEARDOWN_UNAVAILABLE",
            { cause: cleanupError },
          );
        }
      }
      throw new HostWorkerExecutionError(
        "WORKER_RECOVERY_SUCCESSOR_TEARDOWN_UNAVAILABLE",
      );
    }
    let nativeProof: Promise<VerifiedRecoverySuccessorTeardown>;
    try {
      nativeProof = Promise.resolve(
        teardownRecoverySuccessor.call(
          context.relay,
          generation,
          Uint8Array.from(pending.cancellationRequestSha256),
        ),
      );
    } catch (error) {
      nativeProof = Promise.reject(error);
    }
    if (active !== undefined) {
      active.preconsumeBrandedTeardown = nativeProof;
    }
    let teardown: VerifiedRecoverySuccessorTeardown;
    try {
      teardown = await nativeProof;
    } catch (error) {
      if (active !== undefined) {
        try {
          await deadlines.cleanupPreconsume(owner, active);
        } catch (cleanupError) {
          throw new HostWorkerExecutionError(
            "WORKER_RECOVERY_SUCCESSOR_TEARDOWN_PROOF_UNAVAILABLE",
            { cause: new AggregateError([error, cleanupError]) },
          );
        }
      }
      throw new HostWorkerExecutionError(
        "WORKER_RECOVERY_SUCCESSOR_TEARDOWN_PROOF_UNAVAILABLE",
        { cause: error },
      );
    }
    if (active?.generation === generation) {
      active.preconsumeCleanupConfirmed = true;
    }
    try {
      return context.ledger.confirmRecoverySuccessorPendingGenerationTeardown(
        successorExecutionLeaseUid,
        teardown,
        context.scheduler.now(),
      );
    } catch (error) {
      throw new HostWorkerExecutionError(
        "WORKER_RECOVERY_SUCCESSOR_TEARDOWN_CONFIRMATION_FAILED",
        { cause: error },
      );
    }
  }

export async function issueBudgetInvalidatedAgentTurnReplacement(owner: CoordinatorOwner,
    replacement: ExecutionLease,
    teardownIdempotencyKey: string,
  ): Promise<ExecutionLease> {
  const context = coordinatorState(owner);
    const predecessorExecutionLeaseUid =
      replacement.predecessorExecutionLeaseUid;
    if (predecessorExecutionLeaseUid === undefined) {
      throw new HostWorkerExecutionError(
        "BUDGET_PRECONSUME_REPLACEMENT_PREDECESSOR_MISSING",
      );
    }
    const generation = context.ledger.findExecutionLeaseWorkerGeneration(
      predecessorExecutionLeaseUid,
    );
    if (generation === undefined) {
      return context.ledger.issueNarrowedAgentTurnReplacementLease(
        replacement,
      );
    }
    let request;
    try {
      request = context.ledger.beginBudgetPreconsumeGenerationTeardown(
        predecessorExecutionLeaseUid,
        teardownIdempotencyKey,
        context.scheduler.now(),
      );
    } catch (error) {
      throw new HostWorkerExecutionError(
        "BUDGET_PRECONSUME_TEARDOWN_REQUEST_FAILED",
        { cause: error },
      );
    }
    let teardown =
      context.ledger.findBudgetPreconsumeGenerationTeardown(
        predecessorExecutionLeaseUid,
      );
    if (teardown?.receipt === undefined) {
      const active = context.activeExecutions.get(
        predecessorExecutionLeaseUid,
      );
      if (active !== undefined && active.generation !== generation) {
        throw new HostWorkerExecutionError(
          "BUDGET_PRECONSUME_TEARDOWN_GENERATION_MISMATCH",
        );
      }
      const teardownGeneration = context.relay.teardownGeneration ??
        context.relay.teardownRecoverySuccessor;
      if (teardownGeneration === undefined) {
        throw new HostWorkerExecutionError(
          "BUDGET_PRECONSUME_TEARDOWN_UNAVAILABLE",
        );
      }
      let proof: VerifiedWorkerGenerationTeardown;
      try {
        proof = await teardownGeneration.call(
          context.relay,
          generation,
          Uint8Array.from(request.requestSha256),
        );
      } catch (error) {
        throw new HostWorkerExecutionError(
          "BUDGET_PRECONSUME_TEARDOWN_PROOF_UNAVAILABLE",
          { cause: error },
        );
      }
      try {
        context.ledger.confirmBudgetPreconsumeGenerationTeardown(
          predecessorExecutionLeaseUid,
          proof,
          context.scheduler.now(),
        );
      } catch (error) {
        throw new HostWorkerExecutionError(
          "BUDGET_PRECONSUME_TEARDOWN_CONFIRMATION_FAILED",
          { cause: error },
        );
      }
      teardown = context.ledger.findBudgetPreconsumeGenerationTeardown(
        predecessorExecutionLeaseUid,
      );
    }
    if (teardown?.receipt === undefined) {
      throw new HostWorkerExecutionError(
        "BUDGET_PRECONSUME_TEARDOWN_RECEIPT_MISSING",
      );
    }
    const active = context.activeExecutions.get(
      predecessorExecutionLeaseUid,
    );
    if (active !== undefined && active.generation !== generation) {
      throw new HostWorkerExecutionError(
        "BUDGET_PRECONSUME_TEARDOWN_GENERATION_MISMATCH",
      );
    }
    if (active?.executionDone !== undefined) {
      await active.executionDone.promise;
    }
    try {
      return context.ledger.issueNarrowedAgentTurnReplacementLease(
        replacement,
      );
    } catch (error) {
      throw new HostWorkerExecutionError(
        "BUDGET_PRECONSUME_REPLACEMENT_ISSUANCE_FAILED",
        { cause: error },
      );
    }
  }
