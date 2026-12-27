import {
ExecutionLeaseState
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
DurableLedgerInvariantError
} from "./durable-space-ledger.ts";


import {
HostWorkerExecutionError,
type HostWorkerInterruptedResult
} from "./host-worker-execution-contracts.ts";
import {
coordinatorState,
type ActiveExecution,
type CoordinatorOwner
} from "./host-worker-execution-state.ts";
import * as utilities from "./host-worker-execution-utilities.ts";
import * as cleanup from "./host-worker-force-cleanup.ts";
import * as intelligenceDelivery from "./host-worker-execution-intelligence-delivery.ts";

export function recoverPendingInterruptions(owner: CoordinatorOwner): number {
  return recoverPendingInterruptionsPass(owner).recovered;
}

export async function recoverPendingInterruptionsUntilSettled(
  owner: CoordinatorOwner,
): Promise<number> {
  const context = coordinatorState(owner);
  if (context.pendingInterruptionRecovery !== undefined) {
    return context.pendingInterruptionRecovery;
  }
  const recovery = (async (): Promise<number> => {
    let recovered = 0;
    while (true) {
      const pass = recoverPendingInterruptionsPass(owner);
      recovered += pass.recovered;
      const results = await Promise.allSettled(pass.barriers);
      const failure = results.find((result) => result.status === "rejected");
      if (failure !== undefined) {
        throw new HostWorkerExecutionError(
          "WORKER_INTERRUPTION_RECOVERY_PENDING",
          { cause: failure.reason },
        );
      }
      if (!hasPendingInterruptionRecovery(context)) return recovered;
      if (pass.recovered === 0 && pass.barriers.length === 0) {
        throw new HostWorkerExecutionError(
          "WORKER_INTERRUPTION_RECOVERY_PENDING",
        );
      }
    }
  })();
  context.pendingInterruptionRecovery = recovery;
  try {
    return await recovery;
  } finally {
    if (context.pendingInterruptionRecovery === recovery) {
      context.pendingInterruptionRecovery = undefined;
    }
  }
}

function recoverPendingInterruptionsPass(owner: CoordinatorOwner): {
  readonly recovered: number;
  readonly barriers: readonly Promise<unknown>[];
} {
  const context = coordinatorState(owner);
  let recovered = 0;
  const barriers: Promise<unknown>[] = [];
  const recoveryNow = context.scheduler.now();
  const recoveryForceAt = utilities.timestampFromDate(new Date(
    recoveryNow.getTime() + context.interruptionGraceMs,
  ));
  context.ledger.materializeExpiredAutonomySessions(
    recoveryForceAt,
    recoveryNow,
  );
  context.ledger.materializeExpiredGrantAuthority(
    recoveryForceAt,
    recoveryNow,
  );
    for (const pending of context.ledger.listPendingExecutionLeaseInterruptions()) {
      const executionLeaseUid = pending.request.executionLeaseUid;
      const generation = pending.interruption.workerGeneration;
      const existing = context.activeExecutions.get(executionLeaseUid);
      if (existing !== undefined) {
        barriers.push(existing.recoverySettlement.promise);
        continue;
      }
      const active: ActiveExecution = {
        generation,
        terminal: utilities.deferred<HostWorkerInterruptedResult>(),
        recoverySettlement: utilities.deferred<void>(),
        interruptionKind: "terminal",
        interruptionCommitted: true,
        interruptionSha256: utilities.copy(pending.interruptionSha256),
        terminalSettled: false,
        gracefulFinalized: false,
        withdrawn: true,
        forceRetryCount: 0,
        preconsumeCleanupConfirmed: false,
        executionSettled: true,
      };
      void active.recoverySettlement.promise.catch(() => {});
      void active.terminal.promise.then(
        () => active.recoverySettlement.resolve(),
        () => {},
      );
      context.activeExecutions.set(executionLeaseUid, active);
      cleanup.armForceDeadline(owner,
        active,
        executionLeaseUid,
        pending.interruption.forceAt,
      );
      barriers.push(active.recoverySettlement.promise);
      recovered += 1;
    }
    for (
      const pending of
        context.ledger.listPendingBudgetConsumedLeaseSupersessions()
    ) {
      const executionLeaseUid = pending.executionLeaseUid;
      const existing = context.activeExecutions.get(executionLeaseUid);
      if (existing !== undefined) {
        barriers.push(existing.recoverySettlement.promise);
        continue;
      }
      const active: ActiveExecution = {
        generation: pending.workerGeneration,
        terminal: utilities.deferred<HostWorkerInterruptedResult>(),
        recoverySettlement: utilities.deferred<void>(),
        interruptionKind: "budget",
        interruptionCommitted: true,
        interruptionSha256: utilities.copy(pending.interruptionSha256),
        terminalSettled: false,
        gracefulFinalized: false,
        withdrawn: true,
        forceRetryCount: 0,
        preconsumeCleanupConfirmed: false,
        executionSettled: true,
      };
      void active.recoverySettlement.promise.catch(() => {});
      void active.terminal.promise.then(
        () => active.recoverySettlement.resolve(),
        () => {},
      );
      context.activeExecutions.set(executionLeaseUid, active);
      cleanup.armForceDeadline(owner,
        active,
        executionLeaseUid,
        pending.interruption.forceAt,
      );
      barriers.push(active.recoverySettlement.promise);
      recovered += 1;
    }
    for (
      const pending of
        context.ledger.listPendingAccountingCapSiblingSuspensions()
    ) {
      const executionLeaseUid = pending.executionLeaseUid;
      const existing = context.activeExecutions.get(executionLeaseUid);
      if (
        pending.workerGeneration === undefined ||
        pending.interruption === undefined ||
        pending.interruptionSha256 === undefined
      ) {
        continue;
      }
      if (existing !== undefined) {
        barriers.push(existing.recoverySettlement.promise);
        continue;
      }
      const active: ActiveExecution = {
        generation: pending.workerGeneration,
        terminal: utilities.deferred<HostWorkerInterruptedResult>(),
        recoverySettlement: utilities.deferred<void>(),
        interruptionKind: "accounting",
        interruptionCommitted: true,
        interruptionSha256: utilities.copy(pending.interruptionSha256),
        terminalSettled: false,
        gracefulFinalized: false,
        withdrawn: true,
        forceRetryCount: 0,
        preconsumeCleanupConfirmed: false,
        executionSettled: true,
      };
      void active.recoverySettlement.promise.catch(() => {});
      void active.terminal.promise.then(
        () => active.recoverySettlement.resolve(),
        () => {},
      );
      context.activeExecutions.set(executionLeaseUid, active);
      cleanup.armForceDeadline(owner,
        active,
        executionLeaseUid,
        pending.interruption.forceAt,
      );
      barriers.push(active.recoverySettlement.promise);
      recovered += 1;
    }
    recovered += intelligenceDelivery.deliverIntelligenceCancellations(
      owner,
      context.ledger.listPendingIntelligenceTurnCancellations(),
    );
    for (
      const request of
        context.ledger.listPendingAutonomyGenerationTeardowns()
    ) {
      const existing = context.autonomyGenerationTeardowns.get(
        request.executionLeaseUid,
      );
      if (existing !== undefined) {
        barriers.push(existing);
        continue;
      }
      const attempt = owner.teardownAutonomyIssuedGeneration(
        request.executionLeaseUid,
      );
      barriers.push(attempt);
      void attempt.catch(() => {});
      recovered += 1;
    }
    for (
      const request of
        context.ledger.listPendingGrantGenerationTeardowns()
    ) {
      const existing = context.grantGenerationTeardowns.get(
        request.executionLeaseUid,
      );
      if (existing !== undefined) {
        barriers.push(existing);
        continue;
      }
      const attempt = owner.teardownGrantIssuedGeneration(
        request.executionLeaseUid,
      );
      barriers.push(attempt);
      void attempt.catch(() => {
        // The exact Grant-bound request remains pending for retry.
      });
      recovered += 1;
    }
    for (
      const request of
        context.ledger.listPendingGrantExpiryGenerationTeardowns()
    ) {
      const existing = context.grantExpiryGenerationTeardowns.get(
        request.executionLeaseUid,
      );
      if (existing !== undefined) {
        barriers.push(existing);
        continue;
      }
      const attempt = owner.teardownGrantExpiryIssuedGeneration(
        request.executionLeaseUid,
      );
      barriers.push(attempt);
      void attempt.catch(() => {
        // The exact system expiry request remains pending for retry.
      });
      recovered += 1;
    }
    for (
      const pending of
        context.ledger.listPendingRecoverySuccessorGenerationTeardowns()
    ) {
      const existing = context.recoverySuccessorGenerationTeardowns.get(
        pending.successorExecutionLeaseUid,
      );
      if (existing !== undefined) {
        barriers.push(existing);
        continue;
      }
      const lease = context.ledger.findExecutionLease(
        pending.successorExecutionLeaseUid,
      );
      if (
        lease?.state !== ExecutionLeaseState.REVOKED &&
        lease?.state !== ExecutionLeaseState.EXPIRED
      ) {
        throw new DurableLedgerInvariantError(
          "pending recovery successor teardown lost terminal lease state",
        );
      }
      const attempt = owner.confirmRecoverySuccessorPendingGenerationTeardown(
        pending.successorExecutionLeaseUid,
        pending.workerGeneration,
        lease.state,
      );
      barriers.push(attempt);
      void attempt.catch(() => {
        // The exact cancellation-bound request remains pending for retry.
      });
      recovered += 1;
    }
    for (
      const request of
        context.ledger.listPendingBudgetPreconsumeGenerationTeardowns()
    ) {
      const suspension = context.ledger.findAccountingCapSiblingSuspension(
        request.predecessorExecutionLeaseUid,
      );
      if (suspension?.priorLeaseState !== ExecutionLeaseState.ISSUED) {
        continue;
      }
      const existing = context.accountingPreconsumeTeardowns.get(
        request.predecessorExecutionLeaseUid,
      );
      if (existing !== undefined) {
        barriers.push(existing);
        continue;
      }
      const attempt = owner.teardownAccountingCapIssuedSiblingGeneration(
        request.predecessorExecutionLeaseUid,
      );
      barriers.push(attempt);
      void attempt.catch(() => {
        // The immutable request remains pending for the next recovery pass.
      });
      recovered += 1;
    }
    return { recovered, barriers };
  }

export function hasPendingInterruptionRecovery(
  context: ReturnType<typeof coordinatorState>,
): boolean {
  return context.ledger.listPendingExecutionLeaseInterruptions().length > 0 ||
    context.ledger.listPendingBudgetConsumedLeaseSupersessions().length > 0 ||
    context.ledger.listPendingAccountingCapSiblingSuspensions().length > 0 ||
    context.ledger.listPendingAutonomyGenerationTeardowns().length > 0 ||
    context.ledger.listPendingGrantGenerationTeardowns().length > 0 ||
    context.ledger.listPendingGrantExpiryGenerationTeardowns().length > 0 ||
    context.ledger.listPendingRecoverySuccessorGenerationTeardowns().length > 0 ||
    context.ledger.listPendingBudgetPreconsumeGenerationTeardowns().length > 0;
}
