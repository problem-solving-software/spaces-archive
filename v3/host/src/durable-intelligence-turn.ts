import { clone, create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import type { MessageShape } from "@bufbuild/protobuf";
import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  AgentSessionState,
  ExecutionLeaseState,
  MaterializedExecutionContextSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type { AgentSession } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ContentPartSchema,
  DispatchSchema,
  DispatchStatusChangedSchema,
  DispatchTargetSchema,
  DispatchStatus,
  SpaceLedgerEventSchema,
  TurnCancelledSchema,
  TurnCompletedSchema,
  TurnFailedSchema,
  TurnPartAddedSchema,
  TurnSchema,
  TurnStartedSchema,
  TurnUsageSchema,
  TurnStatus,
  type Dispatch,
  type Turn,
  type TurnUsage,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { ErrorCode, ErrorSchema, type Error as ProtocolError } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { ParticipantKind, ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { UsageAccountingSource, UsageAttributionRevisionSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import { AgentTurnExecutionLeaseRaceError, BlockedDispatchCancellationRaceError } from "./durable-space-ledger-errors.ts";
import { readRequired } from "./durable-space-ledger-kernel.ts";
import { appendInsideTransaction } from "./dlo-misc.ts";
import { appendUsageAttributionInsideTransaction } from "./z-dlo-misc-group1-group1.ts";
import { chargeDispatchAggregateAttributionInsideTransaction, validateDispatchAggregates } from "./dlo-dispatch.ts";
import { chargeBudgetAttributionInsideTransaction } from "./dlo-budget-group2.ts";
import { releaseDispatchAggregateAllocationsForTurnInsideTransaction, updateEntity } from "./durable-space-ledger-validators.ts";
import { releaseBudgetReservationsForTurnInsideTransaction } from "./dlo-budget-group4.ts";
import { validateCumulativeTurnUsage } from "./durable-ledger-support-usage.ts";
import { aggregateDispatchStatus, encodeSequence, requireInterruptionReason, requireUID, sha256, terminal, terminalDispatch, timestamp } from "./durable-space-ledger-support.ts";
import { lg3AdvanceAttentionSequenceInsideTransaction, lg3ParticipantInSpace } from "./z-durable-ledger-ops2-group3.ts";
import {
  lg3SuspendAccountingCapSiblingsInsideTransaction,
  type lg3Ctx,
} from "./z-durable-ledger-ops2-group0.ts";
import { admitIntelligenceTurnBudgetInsideTransaction, insertIntelligenceTurnBudgetBindingsInsideTransaction } from "./dlo-intelligence-budget.ts";
import { rolloverStaleBudgetReservationsForTurnInsideTransaction } from "./dlo-budget-rollover.ts";
import type { HostUsagePricingCatalog } from "./host-usage-pricing.ts";
import {
  insertIntelligenceTurnPricingBinding,
  priceIntelligenceTurnUsage,
  readIntelligenceTurnPricingBinding,
  resolveIntelligenceTurnPricingBasis,
} from "./durable-intelligence-turn-terminal-charge.ts";
import type { RetiredAgentTurnAskCommit } from "./w-dltypes-group0-group0.ts";
import {
  listStaleIntelligenceTurns,
  requestedIntelligenceTurnCancellation,
  staleIntelligenceTurnOutcome,
} from "./durable-intelligence-turn-cancellation.ts";

const STATE_RUNNING = 1;
const MAX_OUTPUT_BYTES = 262_144;

export interface IntelligenceTurnEffects {
  readonly usagePricingCatalog: HostUsagePricingCatalog | undefined;
  publishSpace(spaceUid: string, envelopes: readonly EventEnvelope[]): void;
  publishAttention(sequence: bigint): void;
  deliverAccountingCapSiblingSuspension(
    targetUid: string,
    targetLane: ExecutionLeaseState | "intelligence",
    reasonRef?: "accounting_cap_exceeded" | "budget_replanned",
  ): void;
  recordReconciliationFailure?(turnUid: string, error: DurableLedgerInvariantError): void;
}

export interface DurableIntelligenceTurnStart {
  readonly turn: Turn;
  readonly agentSession: AgentSession;
  readonly dispatch: Dispatch;
  readonly envelopes: readonly EventEnvelope[];
  readonly attentionSequence: bigint;
}

export interface DurableIntelligenceTurnCompletion {
  readonly turn: Turn;
  readonly agentSession: AgentSession;
  readonly dispatch: Dispatch;
  readonly envelopes: readonly EventEnvelope[];
  readonly attentionSequence: bigint;
}

export function cancelUnleasedQueuedAgentTurn(ctx: lg3Ctx, effects: IntelligenceTurnEffects, turnUid: string, actorParticipantUid: string, reasonRef: "turn_cancelled" | "dispatch_cancelled", at: Date = ctx.clock()): { readonly turn: Turn; readonly dispatch: Dispatch; readonly envelope?: EventEnvelope; readonly replayed: boolean } {
  requireUID(turnUid, "turn_uid");
  requireUID(actorParticipantUid, "actor participant_uid");
  requireInterruptionReason(ExecutionLeaseState.REVOKED, reasonRef);
  const completedAt = timestamp(at);
  const transaction = ctx.database.transaction(() => {
    const turn = readRequired(ctx.database, "turns", "turn_uid", turnUid, TurnSchema);
    if (turn.dispatchUid === undefined) throw new DurableLedgerInvariantError("cancelled Turn is not a Dispatch target");
    const dispatch = readRequired(ctx.database, "dispatches", "dispatch_uid", turn.dispatchUid, DispatchSchema);
    const target = dispatch.targets.find((candidate) => candidate.turnUid === turnUid);
    const targetParticipant = lg3ParticipantInSpace(ctx, turn.spaceUid, turn.participantUid);
    const actor = lg3ParticipantInSpace(ctx, turn.spaceUid, actorParticipantUid);
    if (target === undefined || target.participantUid !== turn.participantUid || target.turnStatus !== turn.status || dispatch.spaceUid !== turn.spaceUid || dispatch.threadUid !== turn.threadUid) {
      if (terminal(turn.status)) return { turn: clone(TurnSchema, turn), dispatch: clone(DispatchSchema, dispatch), replayed: true };
      throw new DurableLedgerInvariantError("cancelled agent Turn has inconsistent Dispatch topology");
    }
    if (targetParticipant?.kind !== ParticipantKind.HOSTED_AGENT || actor === undefined) throw new DurableLedgerInvariantError("queued Turn cancellation requires admitted actor and hosted-agent target");
    if (terminal(turn.status)) return { turn: clone(TurnSchema, turn), dispatch: clone(DispatchSchema, dispatch), replayed: true };
    if (dispatch.status === DispatchStatus.BLOCKED) throw new BlockedDispatchCancellationRaceError(dispatch.dispatchUid, turnUid);
    if (turn.status !== TurnStatus.QUEUED || turn.parts.length !== 0 || turn.providerRef !== undefined || turn.modelRef !== undefined || turn.usage !== undefined || turn.error !== undefined || turn.startedAt !== undefined || turn.completedAt !== undefined || turn.durationMs !== undefined || turn.guardrail !== undefined) throw new DurableLedgerInvariantError("unleased cancellation requires a pristine queued Turn");
    const execution = ctx.database.query("SELECT current_execution_lease_uid FROM agent_turn_executions WHERE turn_uid = ?").get(turnUid) as { current_execution_lease_uid: string } | null;
    if (execution !== null) throw new AgentTurnExecutionLeaseRaceError(turnUid, execution.current_execution_lease_uid);
    const targets = dispatch.targets.map((candidate) => create(DispatchTargetSchema, { ...candidate, turnStatus: candidate.turnUid === turnUid ? TurnStatus.CANCELLED : candidate.turnStatus }));
    const status = aggregateDispatchStatus(targets.map((candidate) => candidate.turnStatus));
    const envelope = appendInsideTransaction(ctx.database, ctx.askStorageLimits, ctx.boardEventMaxFrameBytes, ctx.clock, turn.spaceUid, { participantUid: actorParticipantUid, emittedAt: at, event: create(SpaceLedgerEventSchema, { event: { case: "turnCancelled", value: create(TurnCancelledSchema, { turnUid, completedAt, dispatchStatusChanged: create(DispatchStatusChangedSchema, { dispatchUid: dispatch.dispatchUid, status, targets, ...(terminalDispatch(status) ? { completedAt } : {}) }) }) } }) });
    const finalTurn = clone(TurnSchema, turn); finalTurn.status = TurnStatus.CANCELLED; finalTurn.completedAt = completedAt;
    releaseBudgetReservationsForTurnInsideTransaction(ctx.database, turnUid, completedAt);
    releaseDispatchAggregateAllocationsForTurnInsideTransaction(ctx.database, turnUid, completedAt);
    updateEntity(ctx.database, "turns", "turn_uid", turnUid, TurnSchema, finalTurn); updateEntity(ctx.database, "dispatches", "dispatch_uid", dispatch.dispatchUid, DispatchSchema, { ...dispatch, status, targets, ...(terminalDispatch(status) ? { completedAt } : {}) }); validateDispatchAggregates(ctx.database, turn.spaceUid);
    return { turn: finalTurn, dispatch: readRequired(ctx.database, "dispatches", "dispatch_uid", dispatch.dispatchUid, DispatchSchema), envelope, replayed: false };
  });
  const result = transaction.immediate(); if (result.envelope !== undefined) effects.publishSpace(result.turn.spaceUid, [result.envelope]); return result;
}

export function startIntelligenceAgentTurn(
  ctx: lg3Ctx, effects: IntelligenceTurnEffects, agentSession: AgentSession,
  turnUid: string, materializedContext: MessageShape<typeof MaterializedExecutionContextSchema>,
  hostGeneration: bigint, at: Date = ctx.clock()): DurableIntelligenceTurnStart {
  const startedAt = timestamp(at);
  const contextBytes = canonicalProtoBytes(MaterializedExecutionContextSchema, materializedContext);
  const contextHash = sha256(contextBytes);
  const transaction = ctx.database.transaction((): DurableIntelligenceTurnStart => {
    const turn = readRequired(ctx.database, "turns", "turn_uid", turnUid, TurnSchema);
    const dispatch = turn.dispatchUid === undefined ? undefined : readRequired(ctx.database, "dispatches", "dispatch_uid", turn.dispatchUid, DispatchSchema);
    const participant = readRequired(ctx.database, "participants", "participant_uid", turn.participantUid, ParticipantSchema);
    if (dispatch === undefined || turn.status !== TurnStatus.QUEUED || dispatch.status !== DispatchStatus.RUNNING ||
      dispatch.spaceUid !== turn.spaceUid || dispatch.threadUid !== turn.threadUid ||
      !dispatch.targets.some((target) => target.turnUid === turnUid && target.participantUid === turn.participantUid && target.turnStatus === TurnStatus.QUEUED) ||
      participant.kind !== ParticipantKind.HOSTED_AGENT || participant.agentUid !== agentSession.agentUid ||
      agentSession.harnessRef !== "apple.foundation-models" || agentSession.providerRef !== "apple" ||
      agentSession.providerSessionPersistence !== AgentProviderSessionPersistence.EPHEMERAL ||
      agentSession.providerSessionRef !== undefined || agentSession.providerStateRef !== undefined) {
      throw new DurableLedgerInvariantError("Intelligence Turn does not bind a pristine queued FM target");
    }
    if (ctx.database.query("SELECT 1 FROM agent_turn_executions WHERE turn_uid = ?").get(turnUid) !== null ||
      ctx.database.query("SELECT 1 FROM intelligence_turn_executions WHERE turn_uid = ?").get(turnUid) !== null) {
      throw new DurableLedgerInvariantError("Intelligence Turn already has an execution");
    }
    if (agentSession.spaceUid !== turn.spaceUid || agentSession.threadUid !== turn.threadUid || agentSession.participantUid !== turn.participantUid) {
      throw new DurableLedgerInvariantError("Intelligence AgentSession binding differs from Turn");
    }
    rolloverStaleBudgetReservationsForTurnInsideTransaction(ctx.database, turnUid, at);
    const admission = admitIntelligenceTurnBudgetInsideTransaction(ctx.database, turn, agentSession, at);
    let session = clone(AgentSessionSchema, agentSession);
    const existing = ctx.database.query("SELECT message FROM agent_sessions WHERE agent_session_uid = ?").get(session.agentSessionUid) as { message: Uint8Array } | null;
    if (existing === null) {
      session.state = AgentSessionState.RUNNING;
      session.updatedAt = startedAt;
      ctx.database.query("INSERT INTO agent_sessions(agent_session_uid, space_uid, thread_uid, message) VALUES (?, ?, ?, ?)").run(session.agentSessionUid, session.spaceUid, session.threadUid, canonicalProtoBytes(AgentSessionSchema, session));
      ctx.database.query("INSERT INTO agent_session_attention_states(agent_session_uid, state, state_changed_at) VALUES (?, ?, ?)").run(session.agentSessionUid, session.state, canonicalProtoBytes(TimestampSchema, startedAt));
    } else {
      const stored = readRequired(ctx.database, "agent_sessions", "agent_session_uid", session.agentSessionUid, AgentSessionSchema);
      if (stored.spaceUid !== session.spaceUid || stored.threadUid !== session.threadUid || stored.participantUid !== session.participantUid || stored.agentUid !== session.agentUid || stored.harnessRef !== session.harnessRef || stored.providerRef !== session.providerRef || stored.modelRef !== session.modelRef || stored.state === AgentSessionState.COMPLETED || stored.state === AgentSessionState.FAILED || stored.state === AgentSessionState.ARCHIVED) throw new DurableLedgerInvariantError("Intelligence AgentSession identity mismatch");
      session = clone(AgentSessionSchema, stored);
      session.state = AgentSessionState.RUNNING;
      session.updatedAt = startedAt;
      updateEntity(ctx.database, "agent_sessions", "agent_session_uid", session.agentSessionUid, AgentSessionSchema, session);
    }
    const running = clone(TurnSchema, turn);
    running.status = TurnStatus.RUNNING;
    running.startedAt = startedAt;
    running.providerRef = session.providerRef;
    running.modelRef = session.modelRef;
    const envelope = appendInsideTransaction(ctx.database, ctx.askStorageLimits, ctx.boardEventMaxFrameBytes, ctx.clock, turn.spaceUid, { participantUid: turn.participantUid, emittedAt: at, event: create(SpaceLedgerEventSchema, { event: { case: "turnStarted", value: create(TurnStartedSchema, { turn: running }) } }) });
    updateEntity(ctx.database, "turns", "turn_uid", turnUid, TurnSchema, running);
    const pricingBasis = resolveIntelligenceTurnPricingBasis(
      ctx.database,
      effects.usagePricingCatalog,
      turnUid,
      session,
      startedAt,
      admission.pricingBasisSha256,
    );
    ctx.database.query(
      `INSERT INTO intelligence_turn_executions(
         turn_uid, agent_session_uid, host_generation, materialized_context_sha256,
         materialized_context, started_at, state, pricing_currency_ref, pricing_basis_sha256
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      turnUid,
      session.agentSessionUid,
      encodeSequence(hostGeneration),
      contextHash,
      contextBytes,
      canonicalProtoBytes(TimestampSchema, startedAt),
      STATE_RUNNING,
      pricingBasis?.currencyRef ?? null,
      pricingBasis?.sha256 ?? null,
    );
    insertIntelligenceTurnPricingBinding(
      ctx.database,
      turnUid,
      pricingBasis,
      startedAt,
    );
    insertIntelligenceTurnBudgetBindingsInsideTransaction(ctx.database, turnUid, admission);
    validateDispatchAggregates(ctx.database, turn.spaceUid);
    const attentionSequence = lg3AdvanceAttentionSequenceInsideTransaction(ctx);
    return { turn: running, agentSession: session, dispatch: readRequired(ctx.database, "dispatches", "dispatch_uid", dispatch.dispatchUid, DispatchSchema), envelopes: [envelope], attentionSequence };
  });
  const result = transaction.immediate();
  effects.publishSpace(result.turn.spaceUid, result.envelopes);
  effects.publishAttention(result.attentionSequence);
  return result;
}

export function completeIntelligenceAgentTurn(ctx: lg3Ctx, effects: IntelligenceTurnEffects, turnUid: string, hostGeneration: bigint, part: MessageShape<typeof ContentPartSchema>, reportedUsage: TurnUsage | undefined, at: Date = ctx.clock()): DurableIntelligenceTurnCompletion {
  return finish(ctx, effects, turnUid, hostGeneration, part, reportedUsage, TurnStatus.COMPLETED, undefined, at);
}

export function failIntelligenceAgentTurn(ctx: lg3Ctx, effects: IntelligenceTurnEffects, turnUid: string, hostGeneration: bigint, error: ProtocolError, terminalStatus: TurnStatus.FAILED | TurnStatus.CANCELLED, at: Date = ctx.clock()): DurableIntelligenceTurnCompletion {
  return finish(ctx, effects, turnUid, hostGeneration, undefined, undefined, terminalStatus, error, at);
}

export interface IntelligenceTurnRestartReconciliation {
  readonly reconciled: readonly DurableIntelligenceTurnCompletion[];
  readonly failedTurnUids: readonly string[];
}

function failUnreconcilableIntelligenceTurn(
  ctx: lg3Ctx,
  effects: IntelligenceTurnEffects,
  turnUid: string,
  at: Date,
): void {
  const completedAt = timestamp(at);
  const error = create(ErrorSchema, {
    code: ErrorCode.INTERNAL,
    message: "intelligence turn session could not be recovered",
  });
  const result = ctx.database.transaction(() => {
    const turn = readRequired(ctx.database, "turns", "turn_uid", turnUid, TurnSchema);
    if (turn.status !== TurnStatus.RUNNING || turn.dispatchUid === undefined) {
      throw new DurableLedgerInvariantError("unreconcilable Intelligence Turn is not a running Dispatch target");
    }
    const dispatch = readRequired(ctx.database, "dispatches", "dispatch_uid", turn.dispatchUid, DispatchSchema);
    const targets = dispatch.targets.map((target) => create(DispatchTargetSchema, {
      participantUid: target.participantUid,
      turnUid: target.turnUid,
      turnStatus: target.turnUid === turnUid ? TurnStatus.FAILED : target.turnStatus,
    }));
    const dispatchStatus = aggregateDispatchStatus(targets.map((target) => target.turnStatus));
    const dispatchChange = create(DispatchStatusChangedSchema, {
      dispatchUid: dispatch.dispatchUid,
      status: dispatchStatus,
      targets,
      ...(terminalDispatch(dispatchStatus) ? { completedAt } : {}),
    });
    const envelope = appendInsideTransaction(ctx.database, ctx.askStorageLimits, ctx.boardEventMaxFrameBytes, ctx.clock, turn.spaceUid, {
      participantUid: turn.participantUid,
      emittedAt: at,
      event: create(SpaceLedgerEventSchema, {
        event: { case: "turnFailed", value: create(TurnFailedSchema, { turnUid, error, completedAt, dispatchStatusChanged: dispatchChange }) },
      }),
    });
    const failedTurn = clone(TurnSchema, turn);
    failedTurn.status = TurnStatus.FAILED;
    failedTurn.completedAt = completedAt;
    failedTurn.error = error;
    updateEntity(ctx.database, "turns", "turn_uid", turnUid, TurnSchema, failedTurn);
    updateEntity(ctx.database, "dispatches", "dispatch_uid", dispatch.dispatchUid, DispatchSchema, { ...dispatch, status: dispatchStatus, targets, ...(terminalDispatch(dispatchStatus) ? { completedAt } : {}) });
    releaseBudgetReservationsForTurnInsideTransaction(ctx.database, turnUid, completedAt);
    releaseDispatchAggregateAllocationsForTurnInsideTransaction(ctx.database, turnUid, completedAt);
    validateDispatchAggregates(ctx.database, turn.spaceUid);
    return { spaceUid: turn.spaceUid, envelope };
  }).immediate();
  effects.publishSpace(result.spaceUid, [result.envelope]);
}

export function failStaleIntelligenceAgentTurnsOnRestart(ctx: lg3Ctx, effects: IntelligenceTurnEffects, hostGeneration: bigint, at: Date = ctx.clock()): IntelligenceTurnRestartReconciliation {
  const rows = listStaleIntelligenceTurns(ctx.database, hostGeneration);
  const reconciled: DurableIntelligenceTurnCompletion[] = [];
  const failedTurnUids: string[] = [];
  for (const { turnUid, hostGeneration: priorGeneration, cancellationReason } of rows) {
    const outcome = staleIntelligenceTurnOutcome(cancellationReason);
    try {
      reconciled.push(finish(ctx, effects, turnUid, hostGeneration, undefined, undefined, outcome.status, outcome.error, at, priorGeneration));
    } catch (cause) {
      if (!(cause instanceof DurableLedgerInvariantError)) throw cause;
      failedTurnUids.push(turnUid);
      const turnPresent = ctx.database.query("SELECT 1 AS present FROM turns WHERE turn_uid = ?").get(turnUid) !== null;
      if (turnPresent) failUnreconcilableIntelligenceTurn(ctx, effects, turnUid, at);
      effects.recordReconciliationFailure?.(turnUid, cause);
      ctx.database.query(
        "UPDATE intelligence_turn_executions SET state = 3, host_generation = ? WHERE turn_uid = ? AND state = 1 AND host_generation = ?",
      ).run(encodeSequence(hostGeneration), turnUid, priorGeneration);
    }
  }
  return { reconciled, failedTurnUids };
}

function finish(ctx: lg3Ctx, effects: IntelligenceTurnEffects, turnUid: string, hostGeneration: bigint, part: MessageShape<typeof ContentPartSchema> | undefined, usage: TurnUsage | undefined, status: TurnStatus.COMPLETED | TurnStatus.FAILED | TurnStatus.CANCELLED, error: ProtocolError | undefined, at: Date, expectedHostGeneration: Uint8Array | bigint = hostGeneration): DurableIntelligenceTurnCompletion {
  const completedAt = timestamp(at);
  const retiredAskCommits: RetiredAgentTurnAskCommit[] = [];
  const accountingAttentionSequences: bigint[] = [];
  const accountingSuspensions: Array<{
    readonly targetUid: string;
    readonly targetLane: ExecutionLeaseState | "intelligence";
    readonly reasonRef?: "accounting_cap_exceeded";
  }> = [];
  const transaction = ctx.database.transaction((): DurableIntelligenceTurnCompletion => {
    const expectedGeneration = typeof expectedHostGeneration === "bigint" ? encodeSequence(expectedHostGeneration) : expectedHostGeneration;
    const changed = ctx.database.query("UPDATE intelligence_turn_executions SET state = 2, host_generation = ? WHERE turn_uid = ? AND state = 1 AND host_generation = ?").run(encodeSequence(hostGeneration), turnUid, expectedGeneration);
    if (changed.changes !== 1) throw new DurableLedgerInvariantError("Intelligence Turn completion CAS lost");
    const execution = ctx.database.query(
      `SELECT agent_session_uid
       FROM intelligence_turn_executions WHERE turn_uid = ?`,
    ).get(turnUid) as {
      agent_session_uid: string;
    } | null;
    if (execution === null) throw new DurableLedgerInvariantError("Intelligence Turn execution disappeared");
    const turn = readRequired(ctx.database, "turns", "turn_uid", turnUid, TurnSchema);
    const session = readRequired(ctx.database, "agent_sessions", "agent_session_uid", execution.agent_session_uid, AgentSessionSchema);
    if (turn.status !== TurnStatus.RUNNING || session.state !== AgentSessionState.RUNNING || turn.participantUid !== session.participantUid || turn.spaceUid !== session.spaceUid || turn.threadUid !== session.threadUid) throw new DurableLedgerInvariantError("Intelligence Turn lost its running binding");
    const cancellation = requestedIntelligenceTurnCancellation(ctx.database, turnUid);
    const acceptedPart = cancellation === undefined ? part : undefined;
    const acceptedUsage = cancellation === undefined ? usage : undefined;
    const terminalStatus = cancellation?.status ?? status;
    const terminalError = cancellation?.error ?? error;
    if (acceptedPart !== undefined && intelligenceOutputBytes(acceptedPart) > MAX_OUTPUT_BYTES) throw new DurableLedgerInvariantError("Intelligence Turn output exceeds maximum");
    if (acceptedUsage !== undefined) validateCumulativeTurnUsage(acceptedUsage, "Intelligence Turn usage");
    const dispatch = turn.dispatchUid === undefined ? undefined : readRequired(ctx.database, "dispatches", "dispatch_uid", turn.dispatchUid, DispatchSchema);
    if (dispatch === undefined) throw new DurableLedgerInvariantError("Intelligence Turn has no Dispatch");
    const pricingBasis = acceptedUsage === undefined
      ? undefined
      : readIntelligenceTurnPricingBinding(ctx.database, turnUid);
    const pricedUsage = acceptedUsage === undefined ? undefined : priceIntelligenceTurnUsage(acceptedUsage, pricingBasis);
    const targets = dispatch.targets.map((target) => create(DispatchTargetSchema, { participantUid: target.participantUid, turnUid: target.turnUid, turnStatus: target.turnUid === turnUid ? terminalStatus : target.turnStatus }));
    const dispatchStatus = aggregateDispatchStatus(targets.map((target) => target.turnStatus));
    const dispatchChange = create(DispatchStatusChangedSchema, { dispatchUid: dispatch.dispatchUid, status: dispatchStatus, targets, ...(terminalDispatch(dispatchStatus) ? { completedAt } : {}) });
    const terminalEvent = terminalStatus === TurnStatus.COMPLETED ? { case: "turnCompleted" as const, value: create(TurnCompletedSchema, { turnUid, ...(pricedUsage === undefined ? {} : { usage: pricedUsage }), completedAt, dispatchStatusChanged: dispatchChange }) } : terminalStatus === TurnStatus.FAILED ? { case: "turnFailed" as const, value: create(TurnFailedSchema, { turnUid, error: terminalError!, completedAt, dispatchStatusChanged: dispatchChange }) } : { case: "turnCancelled" as const, value: create(TurnCancelledSchema, { turnUid, completedAt, dispatchStatusChanged: dispatchChange, ...(terminalError === undefined ? {} : { error: terminalError }) }) };
    const events: EventEnvelope[] = [];
    if (acceptedPart !== undefined) events.push(appendInsideTransaction(ctx.database, ctx.askStorageLimits, ctx.boardEventMaxFrameBytes, ctx.clock, turn.spaceUid, { participantUid: turn.participantUid, emittedAt: at, event: create(SpaceLedgerEventSchema, { event: { case: "partAdded", value: create(TurnPartAddedSchema, { turnUid, partIndex: turn.parts.length, part: acceptedPart }) } }) }));
    events.push(appendInsideTransaction(ctx.database, ctx.askStorageLimits, ctx.boardEventMaxFrameBytes, ctx.clock, turn.spaceUid, { participantUid: turn.participantUid, emittedAt: at, event: create(SpaceLedgerEventSchema, { event: terminalEvent }) }));
    const finalTurn = clone(TurnSchema, turn); finalTurn.status = terminalStatus; if (acceptedPart !== undefined) finalTurn.parts.push(clone(ContentPartSchema, acceptedPart)); finalTurn.completedAt = completedAt; if (pricedUsage !== undefined) finalTurn.usage = clone(TurnUsageSchema, pricedUsage); finalTurn.error = terminalStatus === TurnStatus.FAILED ? clone(ErrorSchema, terminalError!) : undefined;
    updateEntity(ctx.database, "turns", "turn_uid", turnUid, TurnSchema, finalTurn); updateEntity(ctx.database, "dispatches", "dispatch_uid", dispatch.dispatchUid, DispatchSchema, { ...dispatch, status: dispatchStatus, targets, ...(terminalDispatch(dispatchStatus) ? { completedAt } : {}) });
    const finalSession = clone(AgentSessionSchema, session); finalSession.state = terminalStatus === TurnStatus.COMPLETED ? AgentSessionState.COMPLETED : AgentSessionState.FAILED; finalSession.updatedAt = completedAt; finalSession.lastError = terminalStatus === TurnStatus.FAILED ? clone(ErrorSchema, terminalError!) : undefined; updateEntity(ctx.database, "agent_sessions", "agent_session_uid", session.agentSessionUid, AgentSessionSchema, finalSession);
    if (pricedUsage !== undefined) {
      const attribution = insertUsage(ctx, turn, session, pricedUsage, completedAt);
      const thresholdEnvelopes: EventEnvelope[] = [];
      const budgetViolations = chargeBudgetAttributionInsideTransaction(ctx.database, ctx.askStorageLimits, ctx.boardEventMaxFrameBytes, ctx.clock, attribution, pricedUsage, thresholdEnvelopes);
      const aggregateViolations = chargeDispatchAggregateAttributionInsideTransaction(ctx.database, attribution, pricedUsage);
      events.push(...thresholdEnvelopes);
      if (budgetViolations.length > 0 || aggregateViolations.length > 0) {
        lg3SuspendAccountingCapSiblingsInsideTransaction(ctx, {
          trigger: { intelligenceTurn: turn },
          triggerIdempotencyKey: "intelligence-terminal-charge",
          attribution,
          responseBytes: canonicalProtoBytes(
            UsageAttributionRevisionSchema,
            attribution,
          ),
          budgetViolations,
          aggregateViolations,
          requestedAt: completedAt,
          retiredAskCommits,
          attentionSequences: accountingAttentionSequences,
        });
        accountingSuspensions.push(...ctx.database.query(
          `SELECT execution_lease_uid, suspended_intelligence_turn_uid,
                  suspended_intelligence_lane, prior_lease_state
           FROM accounting_cap_sibling_suspensions AS suspension
           WHERE suspension.trigger_intelligence_turn_uid = ?
             AND suspension.trigger_idempotency_key = ?
             AND (suspended_intelligence_lane = 1 OR
               prior_lease_state = ? OR EXISTS (
               SELECT 1
               FROM budget_preconsume_generation_teardown_requests AS request
               LEFT JOIN budget_preconsume_generation_teardown_receipts AS receipt
                 ON receipt.predecessor_execution_lease_uid =
                   request.predecessor_execution_lease_uid
               WHERE request.predecessor_execution_lease_uid =
                   suspension.execution_lease_uid
                 AND receipt.predecessor_execution_lease_uid IS NULL
             ))
           ORDER BY execution_lease_uid`,
        ).all(
          turnUid,
          "intelligence-terminal-charge",
          ExecutionLeaseState.CONSUMED,
        ).map((row) => {
          const typed = row as {
            execution_lease_uid: string | null;
            suspended_intelligence_turn_uid: string | null;
            suspended_intelligence_lane: number;
            prior_lease_state: number | null;
          };
          return typed.suspended_intelligence_lane === 1
            ? {
                targetUid: typed.suspended_intelligence_turn_uid!,
                targetLane: "intelligence" as const,
                reasonRef: "accounting_cap_exceeded" as const,
              }
            : {
                targetUid: typed.execution_lease_uid!,
                targetLane: typed.prior_lease_state as ExecutionLeaseState,
              };
        }));
        events.push(...retiredAskCommits.map(({ envelope }) => envelope));
      }
    }
    releaseBudgetReservationsForTurnInsideTransaction(ctx.database, turnUid, completedAt);
    releaseDispatchAggregateAllocationsForTurnInsideTransaction(ctx.database, turnUid, completedAt);
    validateDispatchAggregates(ctx.database, turn.spaceUid); const attentionSequence = lg3AdvanceAttentionSequenceInsideTransaction(ctx);
    return { turn: finalTurn, agentSession: finalSession, dispatch: readRequired(ctx.database, "dispatches", "dispatch_uid", dispatch.dispatchUid, DispatchSchema), envelopes: events, attentionSequence };
  });
  const result = transaction.immediate(); effects.publishSpace(result.turn.spaceUid, result.envelopes);
  for (const sequence of retiredAskCommits.map(({ attentionSequence }) => attentionSequence)
    .concat(accountingAttentionSequences)) effects.publishAttention(sequence);
  effects.publishAttention(result.attentionSequence);
  for (const suspension of accountingSuspensions) {
    try {
      effects.deliverAccountingCapSiblingSuspension(
        suspension.targetUid,
        suspension.targetLane,
        suspension.reasonRef,
      );
    } catch (error) {
      // Durable suspension remains authoritative for restart recovery.
      effects.recordReconciliationFailure?.(
        turnUid,
        error instanceof DurableLedgerInvariantError
          ? error
          : new DurableLedgerInvariantError(
              "Intelligence accounting suspension delivery failed",
            ),
      );
    }
  }
  return result;
}

function intelligenceOutputBytes(part: MessageShape<typeof ContentPartSchema>): number {
  if (part.part?.case === "text") return new TextEncoder().encode(part.part.value.text).byteLength;
  return canonicalProtoBytes(ContentPartSchema, part).byteLength;
}

function insertUsage(ctx: lg3Ctx, turn: Turn, session: AgentSession, usage: TurnUsage, at: MessageShape<typeof TimestampSchema>): MessageShape<typeof UsageAttributionRevisionSchema> {
  const attribution = create(UsageAttributionRevisionSchema, { turnUid: turn.turnUid, usageRevisionCount: 1, spaceUid: turn.spaceUid, threadUid: turn.threadUid, participantUid: turn.participantUid, dispatchUid: turn.dispatchUid, providerRef: session.providerRef, modelRef: session.modelRef, cumulativeUsage: usage, tokenSource: UsageAccountingSource.PROVIDER_REPORTED, ...(usage.cost === undefined ? {} : { costSource: UsageAccountingSource.HOST_ESTIMATED }), terminal: true, occurredAt: at, accountedAt: at });
  appendUsageAttributionInsideTransaction(ctx.database, attribution, true);
  return attribution;
}
