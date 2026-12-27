import { create } from "@bufbuild/protobuf";

import {
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  RevokeExecutionLeaseRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  DispatchStatus,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentTurnExecutionLeaseRaceError,
  BlockedDispatchCancellationRaceError,
  type DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  type HostExecutionCancellationController,
  HostExecutionCancellationUnavailableError,
} from "./host-router.ts";
import {
  HostWorkerExecutionCoordinator,
  HostWorkerExecutionError,
} from "./host-worker-execution-coordinator.ts";
import { cancelRunningNativeIntelligenceTurn } from "./native-intelligence-composition.ts";
import type { HostedIntelligenceTurnRunner } from "./hosted-intelligence-turn-runner.ts";

const TRANSIENT_WORKER_CANCELLATION_ERRORS = new Set([
  "WORKER_EXECUTION_NOT_ACTIVE",
  "WORKER_EXECUTION_NOT_AVAILABLE",
  "WORKER_INTERRUPTION_RECOVERY_NOT_ACTIVE",
  "WORKER_FORCE_CLEANUP_UNAVAILABLE",
  "WORKER_FORCE_CLEANUP_FAILED",
  "WORKER_CANCELLATION_TERMINAL_UNAVAILABLE",
  "WORKER_PRECONSUME_ABORT_FAILED",
  "WORKER_INTERRUPTION_DELIVERY_FAILED",
]);

/**
 * Binds the public conversation cancellation contract to durable execution
 * truth without exposing the private Worker lease service as a remote API.
 */
export class HostWorkerTurnCancellationController
  implements HostExecutionCancellationController {
  constructor(
    readonly repository: DurableSpaceLedgerRepository,
    readonly coordinator: HostWorkerExecutionCoordinator,
    readonly intelligenceTurns?: Map<string, HostedIntelligenceTurnRunner>,
  ) {}

  async cancelTurn(
    turnUid: string,
    actorParticipantUid: string,
    signal: AbortSignal,
  ): Promise<void> {
    return this.#cancelTurn(
      turnUid,
      actorParticipantUid,
      "turn_cancelled",
      signal,
    );
  }

  async #cancelTurn(
    turnUid: string,
    actorParticipantUid: string,
    reasonRef: "turn_cancelled" | "dispatch_cancelled",
    signal: AbortSignal,
  ): Promise<void> {
    this.#throwIfAborted(signal);
    let target = this.repository.findAgentTurnExecution(turnUid);
    if (target === undefined) {
      throw new Error("agent Turn cancellation target disappeared");
    }
    const initialCurrent = target.currentExecutionLease;
    const pendingRecoveryTeardown =
      initialCurrent?.lease.predecessorExecutionLeaseUid === undefined
        ? undefined
        : this.repository.findRecoverySuccessorPendingGenerationTeardown?.(
          initialCurrent.lease.executionLeaseUid,
        );
    if (terminal(target.turn.status) && pendingRecoveryTeardown === undefined) return;

    if (cancelRunningNativeIntelligenceTurn(turnUid, this.intelligenceTurns)) return;

    while (target.currentExecutionLease === undefined) {
      this.#throwIfAborted(signal);
      try {
        this.repository.cancelUnleasedQueuedAgentTurn(
          turnUid,
          actorParticipantUid,
          reasonRef,
        );
        return;
      } catch (error) {
        if (error instanceof BlockedDispatchCancellationRaceError) {
          if (reasonRef !== "dispatch_cancelled") throw error;
          const blocked = this.repository.findDispatch(error.dispatchUid);
          if (blocked === undefined || terminalDispatch(blocked.status)) return;
          if (blocked.status === DispatchStatus.BLOCKED) {
            try {
              this.repository.cancelBlockedDispatch(
                blocked.dispatchUid,
                actorParticipantUid,
              );
              return;
            } catch (blockedError) {
              const after = this.repository.findDispatch(error.dispatchUid);
              if (after?.status === DispatchStatus.BLOCKED) {
                throw blockedError;
              }
              if (after === undefined || terminalDispatch(after.status)) return;
            }
          }
          target = this.repository.findAgentTurnExecution(turnUid);
          if (target === undefined) throw error;
          if (terminal(target.turn.status)) return;
          continue;
        }
        if (!(error instanceof AgentTurnExecutionLeaseRaceError)) throw error;
        target = this.repository.findAgentTurnExecution(turnUid);
        if (target === undefined) throw error;
        if (terminal(target.turn.status)) return;
        if (target.currentExecutionLease === undefined) throw error;
      }
    }

    const current = target.currentExecutionLease;
    if (
      current.lease.predecessorExecutionLeaseUid !== undefined &&
      (current.state === ExecutionLeaseState.ISSUED ||
        pendingRecoveryTeardown !== undefined)
    ) {
      const proof = this.repository.findRecoverySuccessorCleanupProof(
        current.lease.executionLeaseUid,
      );
      if (proof === undefined) {
        throw new HostExecutionCancellationUnavailableError(
          "recovery successor cleanup proof is unavailable",
        );
      }
      this.#throwIfAborted(signal);
      const cancellation = this.repository.cancelRecoverySuccessorWithProof({
        successorExecutionLeaseUid: current.lease.executionLeaseUid,
        cleanupProofSha256: proof.proofSha256,
        requestingParticipantUid: actorParticipantUid,
        state: ExecutionLeaseState.REVOKED,
        reasonRef,
        idempotencyKey:
          reasonRef === "turn_cancelled"
            ? `recovery-successor-cancel:${turnUid}:${actorParticipantUid}`
            : `recovery-successor-cancel:${reasonRef}:${turnUid}:${actorParticipantUid}`,
      });
      if (
        cancellation.pendingWorkerGeneration !== undefined &&
        !cancellation.pendingGenerationTeardownConfirmed
      ) {
        try {
          await this.coordinator
            .confirmRecoverySuccessorPendingGenerationTeardown(
              current.lease.executionLeaseUid,
              cancellation.pendingWorkerGeneration,
              cancellation.state,
            );
        } catch (error) {
          if (error instanceof HostWorkerExecutionError) {
            throw new HostExecutionCancellationUnavailableError(error.code);
          }
          throw error;
        }
      }
      return;
    }

    if (terminal(target.turn.status)) return;

    try {
      await this.coordinator.cancelAgentTurn(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: current.lease.executionLeaseUid,
          reasonRef,
        }),
        ExecutionLeaseState.REVOKED,
        { actorParticipantUid, signal },
      );
    } catch (error) {
      const afterError = this.repository.findAgentTurnExecution(turnUid)?.turn;
      if (afterError !== undefined && terminal(afterError.status)) return;
      if (
        error instanceof HostWorkerExecutionError &&
        error.code === "WORKER_CANCELLATION_ABORTED"
      ) {
        this.#throwIfAborted(signal);
      }
      if (
        error instanceof HostWorkerExecutionError &&
        TRANSIENT_WORKER_CANCELLATION_ERRORS.has(error.code)
      ) {
        throw new HostExecutionCancellationUnavailableError(error.code);
      }
      throw error;
    }

    const durable = this.repository.findAgentTurnExecution(turnUid)?.turn;
    if (durable === undefined || !terminal(durable.status)) {
      throw new HostExecutionCancellationUnavailableError(
        "execution cancellation has not reached terminal durable truth",
      );
    }
  }

  async cancelDispatch(
    dispatchUid: string,
    turnUids: readonly string[],
    allTargetTurnUids: readonly string[] | undefined,
    actorParticipantUid: string,
    signal: AbortSignal,
  ): Promise<void> {
    this.#throwIfAborted(signal);
    const dispatch = this.repository.findDispatch(dispatchUid);
    if (allTargetTurnUids !== undefined) {
      this.repository.beginBoundWorkDispatchCancellationIntent(
        dispatchUid,
        actorParticipantUid,
        allTargetTurnUids,
      );
    }
    if (dispatch?.status === DispatchStatus.BLOCKED) {
      try {
        this.repository.cancelBlockedDispatch(
          dispatchUid,
          actorParticipantUid,
        );
        return;
      } catch (error) {
        const current = this.repository.findDispatch(dispatchUid);
        if (current === undefined || terminalDispatch(current.status)) return;
        if (current.status === DispatchStatus.BLOCKED) throw error;
      }
    }
    await Promise.all(
      turnUids.map((turnUid) =>
        this.#cancelTurn(
          turnUid,
          actorParticipantUid,
          "dispatch_cancelled",
          signal,
        )
      ),
    );
  }

  #throwIfAborted(signal: AbortSignal): void {
    if (!signal.aborted) return;
    const error = new Error("request cancelled before durable cutoff");
    error.name = "AbortError";
    throw error;
  }
}

function terminal(status: TurnStatus): boolean {
  return [
    TurnStatus.COMPLETED,
    TurnStatus.FAILED,
    TurnStatus.CANCELLED,
    TurnStatus.REJECTED,
  ].includes(status);
}

function terminalDispatch(status: DispatchStatus): boolean {
  return [
    DispatchStatus.COMPLETED,
    DispatchStatus.PARTIAL,
    DispatchStatus.FAILED,
  ].includes(status);
}
