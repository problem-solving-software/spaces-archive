import {
type MessageShape
} from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
ExecutionLeaseState
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";


import {
HostWorkerExecutionError,
type HostWorkerInterruptedResult
} from "./host-worker-execution-contracts.ts";
import * as deadlines from "./host-worker-execution-deadlines.ts";
import {
coordinatorState,
type ActiveExecution,
type CoordinatorOwner
} from "./host-worker-execution-state.ts";
import * as utilities from "./host-worker-execution-utilities.ts";

export function withdrawInterruptedGenerationForSupervisorCleanup(owner: CoordinatorOwner,
    executionLeaseUid: string,
    generation: bigint,
  ): void {
  const context = coordinatorState(owner);
    const active = context.activeExecutions.get(executionLeaseUid);
    if (
      active === undefined || active.generation !== generation ||
      !active.interruptionCommitted || active.terminalSettled ||
      active.finalization !== undefined
    ) {
      throw new HostWorkerExecutionError("WORKER_INTERRUPTED_GENERATION_MISMATCH");
    }
    active.withdrawn = true;
    active.terminal.reject(new HostWorkerExecutionError(
      "WORKER_INTERRUPTION_REQUIRES_FORCED_CLEANUP",
    ));
  }

export async function forceInterruptedGenerationForSupervisorCleanup(owner: CoordinatorOwner,
    executionLeaseUid: string,
    generation: bigint,
  ): Promise<HostWorkerInterruptedResult> {
  const context = coordinatorState(owner);
    const observedAt = context.scheduler.now();
    const active = context.activeExecutions.get(executionLeaseUid);
    const stored = context.ledger.findExecutionLeaseInterruption(executionLeaseUid);
    const budgetSupersession =
      context.ledger.findBudgetConsumedLeaseSupersession(executionLeaseUid);
    const accountingSuspension =
      context.ledger.findAccountingCapSiblingSuspension(executionLeaseUid);
    const finalized = active?.interruptionKind === "budget" ||
        budgetSupersession !== undefined
      ? budgetSupersession?.finalization
      : active?.interruptionKind === "accounting" ||
          (
            accountingSuspension?.priorLeaseState ===
              ExecutionLeaseState.CONSUMED
          )
      ? accountingSuspension?.finalization
      : context.ledger.findExecutionLeaseInterruptionFinalization(
        executionLeaseUid,
      );
    if (
      active === undefined && stored?.interruption.workerGeneration === generation &&
      finalized !== undefined
    ) {
      return {
        outcome: "interrupted",
        generation,
        acknowledgement: finalized,
        workerAcknowledged: false,
        replayed: true,
      };
    }
    if (
      active === undefined || stored === undefined || active.generation !== generation ||
      stored.interruption.workerGeneration !== generation ||
      !active.interruptionCommitted || active.gracefulFinalized
    ) {
      throw new HostWorkerExecutionError("WORKER_INTERRUPTED_GENERATION_MISMATCH");
    }
    const digest = stored.interruptionSha256;
    const forceAt = stored.interruption.forceAt;
    if (
      digest.byteLength !== 32 || forceAt === undefined ||
      observedAt.getTime() < utilities.timestampDateCeiling(forceAt)
    ) {
      throw new HostWorkerExecutionError("WORKER_FORCE_CLEANUP_NOT_DUE");
    }
    if (active.forcedCleanup !== undefined) return active.forcedCleanup;
    const attempt = (async (): Promise<HostWorkerInterruptedResult> => {
      const forceCleanup = context.relay.forceCleanup;
      if (forceCleanup === undefined) {
        throw new HostWorkerExecutionError("WORKER_FORCE_CLEANUP_UNAVAILABLE");
      }
      const proof = await forceCleanup.call(context.relay, generation, utilities.copy(digest));
      if (
        proof.processGroupReaped !== true || proof.generation !== generation ||
        !utilities.equalBytes(proof.interruptionSha256, digest)
      ) {
        throw new HostWorkerExecutionError("INVALID_WORKER_FORCE_CLEANUP_PROOF");
      }
      const acknowledgement = active.interruptionKind === "budget"
        ? context.ledger.finalizeBudgetConsumedLeaseForcedCleanup(
          executionLeaseUid,
          generation,
          proof.interruptionSha256,
          context.scheduler.now(),
        )
        : active.interruptionKind === "accounting"
        ? context.ledger.finalizeAccountingCapSiblingForcedCleanup(
          executionLeaseUid,
          generation,
          proof.interruptionSha256,
          context.scheduler.now(),
        )
        : context.ledger.finalizeAgentTurnExecutionLeaseForcedCleanup(
          executionLeaseUid,
          generation,
          proof.interruptionSha256,
          context.scheduler.now(),
        );
      const result: HostWorkerInterruptedResult = {
        outcome: "interrupted",
        generation,
        acknowledgement,
        workerAcknowledged: false,
        replayed: false,
      };
      active.terminalSettled = true;
      deadlines.cancelDeadlines(owner, active);
      active.terminal.resolve(result);
      active.recoverySettlement.resolve();
      const current = context.activeExecutions.get(executionLeaseUid);
      if (current === active) context.activeExecutions.delete(executionLeaseUid);
      return result;
    })();
    active.forcedCleanup = attempt;
    try {
      return await attempt;
    } catch (error) {
      if (active.forcedCleanup === attempt) delete active.forcedCleanup;
      throw new HostWorkerExecutionError("WORKER_FORCE_CLEANUP_FAILED", { cause: error });
    }
  }

export function armForceDeadline(owner: CoordinatorOwner,
    active: ActiveExecution,
    executionLeaseUid: string,
    forceAt: MessageShape<typeof TimestampSchema> | undefined,
  ): void {
    if (active.forceAbort !== undefined || forceAt === undefined) return;
    scheduleForceAttempt(owner, active, executionLeaseUid, new Date(utilities.timestampDateCeiling(forceAt)));
  }

export function scheduleForceAttempt(owner: CoordinatorOwner,
    active: ActiveExecution,
    executionLeaseUid: string,
    deadline: Date,
  ): void {
  const context = coordinatorState(owner);
    if (active.forceAbort !== undefined || active.terminalSettled || active.gracefulFinalized) return;
    const controller = new AbortController();
    active.forceAbort = controller;
    void context.scheduler.waitUntil(deadline, controller.signal)
      .then(async () => {
        if (controller.signal.aborted || active.terminalSettled || active.gracefulFinalized) return;
        delete active.forceAbort;
        await owner.forceInterruptedGenerationForSupervisorCleanup(
          executionLeaseUid,
          active.generation,
        );
      })
      .catch((error) => {
        if (
          controller.signal.aborted || active.terminalSettled || active.gracefulFinalized ||
          context.activeExecutions.get(executionLeaseUid) !== active
        ) return;
        delete active.forceAbort;
        if (!utilities.retryableForceCleanupFailure(error)) {
          active.forceBlocked = error;
          active.recoverySettlement.reject(error);
          return;
        }
        const multiplier = 2 ** Math.min(active.forceRetryCount, 5);
        active.forceRetryCount += 1;
        scheduleForceAttempt(owner,
          active,
          executionLeaseUid,
          new Date(
            context.scheduler.now().getTime() + Math.min(context.forceRetryMs * multiplier, 5_000),
          ),
        );
      });
  }
