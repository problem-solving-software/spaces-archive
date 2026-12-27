import {
create
} from "@bufbuild/protobuf";
import type {
AnswerAskRequest,
AnswerAskResponse,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
AskState,
type Ask,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ErrorCode,ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
DurableLedgerInvariantError,
type DurableAgentTurnAskAnswerActor
} from "./durable-space-ledger.ts";
import type {
VerifiedNativeWorkerAbsence
} from "./native-host-worker-relay.ts";


import {
HostWorkerExecutionError
} from "./host-worker-execution-contracts.ts";
import {
coordinatorState,
type ActiveAgentTurnAsk,
type ActiveExecution,
type CoordinatorOwner
} from "./host-worker-execution-state.ts";
import * as utilities from "./host-worker-execution-utilities.ts";

export async function recoverLostAgentTurnAsksBeforePresence(owner: CoordinatorOwner): Promise<number> {
  const context = coordinatorState(owner);
    const candidates =
      context.ledger.listPendingAgentTurnAskSessionLossCandidates();
    if (candidates.length === 0) return 0;
    if (context.relay.proveAbsence === undefined) {
      throw new HostWorkerExecutionError(
        "WORKER_SESSION_LOSS_PROOF_UNAVAILABLE",
      );
    }
    const proven: Array<{
      readonly candidate: (typeof candidates)[number];
      readonly absence: VerifiedNativeWorkerAbsence;
    }> = [];
    for (const candidate of candidates) {
      const absence = await context.relay.proveAbsence(
        candidate.workerGeneration,
      );
      proven.push({ candidate, absence });
    }
    let recovered = 0;
    for (const { candidate, absence } of proven) {
      const stillPending =
        context.ledger.listPendingAgentTurnAskSessionLossCandidates()
          .some((current) =>
            current.askUid === candidate.askUid &&
            current.executionLeaseUid === candidate.executionLeaseUid &&
            current.workerGeneration === candidate.workerGeneration
          );
      if (!stillPending) continue;
      context.ledger.recoverAgentTurnAskSessionLoss({
        askUid: candidate.askUid,
        executionLeaseUid: candidate.executionLeaseUid,
        absence,
        idempotencyKey: `startup-session-loss:${candidate.askUid}`,
        error: create(ErrorSchema, {
          code: ErrorCode.UNAVAILABLE,
          message: "Worker session did not survive Host restart",
          retryable: true,
        }),
      }, context.scheduler.now());
      recovered += 1;
    }
    if (
      context.ledger.listPendingAgentTurnAskSessionLossCandidates().length !== 0
    ) {
      throw new DurableLedgerInvariantError(
        "Agent-Turn Ask pre-presence recovery left waiting sessions",
      );
    }
    return recovered;
  }

export async function answerAsk(owner: CoordinatorOwner,
    request: AnswerAskRequest,
    actor: DurableAgentTurnAskAnswerActor,
    signal: AbortSignal,
  ): Promise<AnswerAskResponse> {
  const context = coordinatorState(owner);
    if (signal.aborted) throw utilities.abortError();
    const current = context.ledger.findAsk(request.askUid);
    if (current === undefined) {
      throw new HostWorkerExecutionError("AGENT_TURN_ASK_NOT_FOUND");
    }
    if (current.state !== AskState.PENDING) {
      const replay = context.ledger.prepareAgentTurnAskAnswer(
        request,
        actor,
        context.scheduler.now(),
      );
      if (replay.case === "completed") return replay.response;
      throw new HostWorkerExecutionError(
        "AGENT_TURN_ASK_FINAL_REPLAY_INCONSISTENT",
      );
    }
    const slot = context.activeAgentTurnAsks.get(request.askUid);
    if (slot === undefined) {
      throw new HostWorkerExecutionError(
        "AGENT_TURN_ASK_EXECUTION_UNAVAILABLE",
      );
    }
    const claim = context.ledger.prepareAgentTurnAskAnswer(
      request,
      actor,
      context.scheduler.now(),
    );
    if (claim.case === "completed") return claim.response;
    slot.prepared.resolve(claim.prepared);
    try {
      await utilities.waitForFinalization(slot.finalized.promise, signal);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        try {
          const committed = context.ledger.prepareAgentTurnAskAnswer(
            request,
            actor,
            context.scheduler.now(),
          );
          if (committed.case === "completed") return committed.response;
        } catch {
          // Caller cancellation remains authoritative unless exact success
          // already committed under this public idempotency identity.
        }
      }
      throw error;
    }
    const final = context.ledger.prepareAgentTurnAskAnswer(
      request,
      actor,
      context.scheduler.now(),
    );
    if (final.case === "completed") return final.response;
    throw new HostWorkerExecutionError(
      "AGENT_TURN_ASK_ACKNOWLEDGEMENT_INCOMPLETE",
    );
  }

export function armAgentTurnAskDeadline(owner: CoordinatorOwner,
    active: ActiveExecution,
    slot: ActiveAgentTurnAsk,
    ask: Ask,
  ): void {
  const context = coordinatorState(owner);
    if (ask.expiresAt === undefined || slot.deadlineAbort !== undefined) return;
    const controller = new AbortController();
    slot.deadlineAbort = controller;
    void context.scheduler.waitUntil(
      new Date(utilities.timestampDateCeiling(ask.expiresAt)),
      controller.signal,
    ).then(() => {
      if (
        controller.signal.aborted ||
        active.agentTurnAsk !== slot ||
        active.interruptionCommitted ||
        active.terminalSettled
      ) {
        return;
      }
      slot.prepared.resolve(
        context.ledger.prepareDueAgentTurnAskTimeout(
          slot.askUid,
          context.scheduler.now(),
        ),
      );
    }).catch((error) => {
      if (controller.signal.aborted || active.agentTurnAsk !== slot) return;
      slot.prepared.reject(error);
    });
  }

export function releaseAgentTurnAsk(owner: CoordinatorOwner,
    active: ActiveExecution,
    slot: ActiveAgentTurnAsk,
  ): void {
  const context = coordinatorState(owner);
    slot.deadlineAbort?.abort();
    delete slot.deadlineAbort;
    if (active.agentTurnAsk === slot) delete active.agentTurnAsk;
    if (context.activeAgentTurnAsks.get(slot.askUid) === slot) {
      context.activeAgentTurnAsks.delete(slot.askUid);
    }
  }
