import { DispatchStatus, TurnStatus, type Dispatch, type Turn } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ParticipantKind, type Participant } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type { AgentSession, ExecutionLease } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger.ts";

export function dispatchSessionModelMatches(dispatch: Dispatch, session: AgentSession | undefined): boolean {
  return dispatch.requestedModelRef === undefined ||
    (dispatch.requestedModelRef.length > 0 && session?.modelRef === dispatch.requestedModelRef);
}

/** The admitted effort intent is carried with the Dispatch at the lease boundary. */
export function dispatchReasoningEffortRef(dispatch: Dispatch): string | undefined {
  return dispatch.requestedReasoningEffortRef;
}

export function dispatchSessionReasoningEffortMatches(
  dispatch: Dispatch,
  session: AgentSession | undefined,
): boolean {
  return dispatchReasoningEffortRef(dispatch) === undefined ||
    session?.reasoningEffortRef === dispatchReasoningEffortRef(dispatch);
}

export function validateDispatchLeaseTarget(
  turn: Turn, participant: Participant, dispatch: Dispatch,
  agentSession: AgentSession, lease: ExecutionLease,
): void {
  if (!dispatchSessionModelMatches(dispatch, agentSession)) {
    throw new DurableLedgerInvariantError("AgentSession model differs from requested Dispatch model");
  }
  if (!dispatchSessionReasoningEffortMatches(dispatch, agentSession)) {
    throw new DurableLedgerInvariantError("AgentSession reasoning effort differs from requested Dispatch effort");
  }
  if (
    turn.status !== TurnStatus.QUEUED ||
    participant.kind !== ParticipantKind.HOSTED_AGENT ||
    participant.agentUid !== agentSession.agentUid ||
    participant.principalUid !== lease.principalUid ||
    turn.dispatchUid !== dispatch.dispatchUid ||
    dispatch.status !== DispatchStatus.RUNNING ||
    turn.participantUid !== lease.participantUid ||
    turn.spaceUid !== agentSession.spaceUid ||
    turn.threadUid !== agentSession.threadUid ||
    dispatch.spaceUid !== agentSession.spaceUid ||
    dispatch.threadUid !== agentSession.threadUid ||
    !dispatch.targets.some((target) =>
      target.turnUid === turn.turnUid &&
      target.participantUid === lease.participantUid &&
      target.turnStatus === TurnStatus.QUEUED
    )
  ) {
    throw new DurableLedgerInvariantError("AGENT_TURN lease does not bind a queued Dispatch target");
  }
}
