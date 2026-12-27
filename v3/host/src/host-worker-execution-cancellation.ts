import {
create,
type MessageShape
} from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
ExecutionLeaseState
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
AcknowledgeExecutionLeaseInterruptionRequestSchema,
ExecutionLeaseInterruptionSchema,
WorkerLeaseExchangeRequestSchema,
WorkerLeaseExchangeResponseSchema,
type AcknowledgeExecutionLeaseInterruptionRequest,
type RevokeExecutionLeaseRequest
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
type ExecutionLeaseInterruptionResult
} from "./durable-space-ledger.ts";


import {
HostWorkerExecutionError,
type HostWorkerCancellationOptions,
type HostWorkerCompletedResult,
type HostWorkerExecutionResult,
type HostWorkerInterruptedResult,
} from "./host-worker-execution-contracts.ts";
import * as deadlines from "./host-worker-execution-deadlines.ts";
import {
coordinatorState,
type ActiveExecution,
type CoordinatorOwner
} from "./host-worker-execution-state.ts";
import * as utilities from "./host-worker-execution-utilities.ts";
import * as cleanup from "./host-worker-force-cleanup.ts";

export async function interruptAgentTurn(owner: CoordinatorOwner,
    request: RevokeExecutionLeaseRequest,
    state: ExecutionLeaseState.REVOKED | ExecutionLeaseState.EXPIRED,
    forceAt: MessageShape<typeof TimestampSchema>,
    options: HostWorkerCancellationOptions = {},
  ): Promise<ExecutionLeaseInterruptionResult> {
  const context = coordinatorState(owner);
    const active = context.activeExecutions.get(request.executionLeaseUid);
    const stored = context.ledger.findExecutionLeaseInterruption(request.executionLeaseUid);
    const generation = active?.generation ?? stored?.interruption.workerGeneration;
    const leaseBefore = context.ledger.findExecutionLease(request.executionLeaseUid);
    if (generation === undefined && leaseBefore?.state === ExecutionLeaseState.CONSUMED) {
      throw new HostWorkerExecutionError("WORKER_EXECUTION_NOT_ACTIVE");
    }
    if (active !== undefined && stored !== undefined &&
      stored.interruption.workerGeneration !== active.generation) {
      throw new HostWorkerExecutionError("WORKER_GENERATION_MISMATCH");
    }
    if (options.signal?.aborted) {
      throw new HostWorkerExecutionError("WORKER_CANCELLATION_ABORTED");
    }
    const result = context.ledger.beginAgentTurnExecutionLeaseInterruption(
      request,
      state,
      generation,
      forceAt,
      undefined,
      {
        ...(options.actorParticipantUid === undefined
          ? {}
          : { requestingParticipantUid: options.actorParticipantUid }),
      },
    );
    if (!result.deliveryRequired) {
      if (
        active !== undefined &&
        result.issuedBeforeConsume &&
        !result.completionWon &&
        (result.revocation.state === ExecutionLeaseState.REVOKED ||
          result.revocation.state === ExecutionLeaseState.EXPIRED)
      ) {
        active.preconsumeCancellationState = result.revocation.state;
        try {
          await deadlines.cleanupPreconsume(owner, active);
          if (active.executionSettled) {
            const current = context.activeExecutions.get(request.executionLeaseUid);
            if (current === active) context.activeExecutions.delete(request.executionLeaseUid);
          }
        } catch (error) {
          throw new HostWorkerExecutionError("WORKER_PRECONSUME_ABORT_FAILED", {
            cause: error,
          });
        }
      }
      return result;
    }
    if (active === undefined || result.interruption === undefined) {
      throw new HostWorkerExecutionError("WORKER_GENERATION_NOT_ACTIVE");
    }
    if (result.interruptionSha256 === undefined) {
      throw new HostWorkerExecutionError("INVALID_WORKER_INTERRUPTION_BINDING");
    }
    active.interruptionCommitted = true;
    active.interruptionKind = "terminal";
    active.interruptionSha256 = utilities.copy(result.interruptionSha256);
    active.deadlineAbort?.abort();
    delete active.deadlineAbort;
    active.agentTurnAsk?.deadlineAbort?.abort();
    if (active.agentTurnAsk !== undefined) {
      delete active.agentTurnAsk.deadlineAbort;
    }
    cleanup.armForceDeadline(owner,
      active,
      request.executionLeaseUid,
      result.interruption?.forceAt,
    );
    try {
      const acknowledgementFrame = await context.relay.interrupt(
        active.generation,
        utilities.boundedCanonical(
          // The relay receives the generated control itself, not an exchange wrapper.
          ExecutionLeaseInterruptionSchema,
          result.interruption,
          context.maximumFrameBytes,
        ),
      );
      const exchangeRequest = utilities.decodeCanonical(
        WorkerLeaseExchangeRequestSchema,
        acknowledgementFrame,
        context.maximumFrameBytes,
        "INVALID_WORKER_EXCHANGE_REQUEST",
      );
      if (
        exchangeRequest.request.case !== "acknowledgeInterruption" ||
        exchangeRequest.request.value.executionLeaseUid !== request.executionLeaseUid
      ) {
        throw new HostWorkerExecutionError("INVALID_WORKER_INTERRUPTION_ACK");
      }
      await finalizeInterruption(owner, active, exchangeRequest.request.value);
    } catch (error) {
      throw new HostWorkerExecutionError("WORKER_INTERRUPTION_DELIVERY_FAILED", { cause: error });
    }
    return result;
  }

export async function cancelAgentTurn(owner: CoordinatorOwner,
    request: RevokeExecutionLeaseRequest,
    state: ExecutionLeaseState.REVOKED | ExecutionLeaseState.EXPIRED =
      ExecutionLeaseState.REVOKED,
    options: HostWorkerCancellationOptions = {},
  ): Promise<HostWorkerExecutionResult> {
  const context = coordinatorState(owner);
    const executionLeaseUid = request.executionLeaseUid;
    const leaseBefore = context.ledger.findExecutionLease(executionLeaseUid);
    if (leaseBefore === undefined) {
      throw new HostWorkerExecutionError("WORKER_EXECUTION_NOT_AVAILABLE");
    }

    if (leaseBefore.state === ExecutionLeaseState.COMPLETED) {
      return completedReplay(owner, executionLeaseUid);
    }

    const storedInterruption = context.ledger.findExecutionLeaseInterruption(executionLeaseUid);
    const storedFinalization = storedInterruption === undefined
      ? undefined
      : context.ledger.findExecutionLeaseInterruptionFinalization(executionLeaseUid);
    if (storedFinalization !== undefined) {
      if (
        storedInterruption!.request.reasonRef !== request.reasonRef ||
        storedInterruption!.interruption.state !== state ||
        storedInterruption!.requestingParticipantUid !== options.actorParticipantUid
      ) {
        throw new HostWorkerExecutionError("WORKER_INTERRUPTION_BINDING_MISMATCH");
      }
      return {
        outcome: "interrupted",
        generation: 0n,
        acknowledgement: storedFinalization,
        workerAcknowledged: false,
        replayed: true,
      };
    }

    const activeBefore = context.activeExecutions.get(executionLeaseUid);
    if (
      storedInterruption !== undefined &&
      activeBefore?.interruptionCommitted === true
    ) {
      if (
        storedInterruption.request.reasonRef !== request.reasonRef ||
        storedInterruption.interruption.state !== state
      ) {
        throw new HostWorkerExecutionError("WORKER_INTERRUPTION_BINDING_MISMATCH");
      }
      if (context.relay.forceCleanup === undefined) {
        throw new HostWorkerExecutionError("WORKER_FORCE_CLEANUP_UNAVAILABLE");
      }
      return activeBefore.terminal.promise;
    }
    if (
      storedInterruption !== undefined &&
      activeBefore === undefined
    ) {
      throw new HostWorkerExecutionError("WORKER_INTERRUPTION_RECOVERY_NOT_ACTIVE");
    }
    if (
      leaseBefore.state === ExecutionLeaseState.CONSUMED &&
      activeBefore === undefined
    ) {
      throw new HostWorkerExecutionError("WORKER_EXECUTION_NOT_ACTIVE");
    }
    if (
      leaseBefore.state === ExecutionLeaseState.CONSUMED &&
      context.relay.forceCleanup === undefined
    ) {
      throw new HostWorkerExecutionError("WORKER_FORCE_CLEANUP_UNAVAILABLE");
    }

    const forceAt = storedInterruption?.interruption.forceAt ??
      utilities.timestampFromDate(new Date(
        context.scheduler.now().getTime() + context.interruptionGraceMs,
      ));
    if (forceAt === undefined) {
      throw new HostWorkerExecutionError("WORKER_INTERRUPTION_DEADLINE_MISSING");
    }

    const delivery = owner.interruptAgentTurn(request, state, forceAt, options);
    const activeAfterBegin = context.activeExecutions.get(executionLeaseUid);
    if (activeAfterBegin?.interruptionCommitted === true) {
      // Forced cleanup may settle terminal truth while graceful operation 12
      // remains blocked. Observe but never leak the losing delivery rejection.
      void delivery.catch(() => {});
      return activeAfterBegin.terminal.promise;
    }

    const interruption = await delivery;
    if (interruption.completionWon) {
      return completedReplay(owner, executionLeaseUid);
    }
    if (interruption.issuedBeforeConsume) {
      const cancellationState = interruption.revocation.state;
      if (
        cancellationState !== ExecutionLeaseState.REVOKED &&
        cancellationState !== ExecutionLeaseState.EXPIRED
      ) {
        throw new HostWorkerExecutionError("WORKER_CANCELLATION_STATE_INVALID");
      }
      return {
        outcome: "cancelledBeforeConsume",
        generation: activeBefore?.generation ?? 0n,
        state: cancellationState,
        replayed: interruption.replayed,
      };
    }

    const finalization = context.ledger
      .findExecutionLeaseInterruptionFinalization(executionLeaseUid);
    if (finalization === undefined) {
      throw new HostWorkerExecutionError("WORKER_CANCELLATION_TERMINAL_UNAVAILABLE");
    }
    return {
      outcome: "interrupted",
      generation: 0n,
      acknowledgement: finalization,
      workerAcknowledged: false,
      replayed: true,
    };
  }

export async function finalizeInterruption(owner: CoordinatorOwner,
    active: ActiveExecution,
    request: AcknowledgeExecutionLeaseInterruptionRequest,
  ): Promise<HostWorkerInterruptedResult> {
  const context = coordinatorState(owner);
    if (active.withdrawn) {
      throw new HostWorkerExecutionError("WORKER_INTERRUPTION_REQUIRES_FORCED_CLEANUP");
    }
    const requestBytes = canonicalProtoBytes(
      AcknowledgeExecutionLeaseInterruptionRequestSchema,
      request,
    );
    if (active.finalization !== undefined) {
      if (
        active.finalizationRequest === undefined ||
        !utilities.equalBytes(active.finalizationRequest, requestBytes)
      ) {
        throw new HostWorkerExecutionError("INVALID_WORKER_INTERRUPTION_ACK");
      }
      return active.finalization;
    }
    active.finalizationRequest = requestBytes;
    const finalization = (async () => {
      const acknowledgement = active.interruptionKind === "budget"
        ? context.ledger.acknowledgeBudgetConsumedLeaseSupersession(
          request,
          active.generation,
        )
        : active.interruptionKind === "accounting"
        ? context.ledger.acknowledgeAccountingCapSiblingSuspension(
          request,
          active.generation,
        )
        : context.ledger.acknowledgeAgentTurnExecutionLeaseInterruption(
          request,
          active.generation,
        );
      active.gracefulFinalized = true;
      active.forceAbort?.abort();
      delete active.forceAbort;
      const response = create(WorkerLeaseExchangeResponseSchema, {
        response: {
          case: "acknowledgeInterruption",
          value: acknowledgement,
        },
      });
      let workerAcknowledged = true;
      try {
        const terminal = await context.relay.finish(
          active.generation,
          utilities.boundedCanonical(
            WorkerLeaseExchangeResponseSchema,
            response,
            context.maximumFrameBytes,
          ),
        );
        if (terminal.byteLength !== 0) {
          throw new HostWorkerExecutionError("INVALID_WORKER_TERMINAL_ACK");
        }
      } catch {
        workerAcknowledged = false;
      }
      const result: HostWorkerInterruptedResult = {
        outcome: "interrupted",
        generation: active.generation,
        acknowledgement,
        workerAcknowledged,
        replayed: false,
      };
      active.terminalSettled = true;
      deadlines.cancelDeadlines(owner, active);
      active.terminal.resolve(result);
      return result;
    })();
    active.finalization = finalization;
    try {
      return await finalization;
    } finally {
      if (!active.terminalSettled) {
        delete active.finalization;
        delete active.finalizationRequest;
      }
    }
  }

export function completedReplay(owner: CoordinatorOwner, executionLeaseUid: string): HostWorkerCompletedResult {
  const context = coordinatorState(owner);
    const completion = context.ledger.findExecutionLeaseCompletion(executionLeaseUid);
    if (completion === undefined) {
      throw new HostWorkerExecutionError("EXECUTION_COMPLETION_JOURNAL_MISSING");
    }
    return {
      outcome: "completed",
      generation: 0n,
      completion: completion.request,
      workerAcknowledged: false,
      replayed: true,
    };
  }
