
import {
  clone,
  create,
  equals,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import type {
  Ask,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  AnswerCommitMode,
  AskKind,
  AskExpirySchema,
  AskExpiryBehavior,
  AskCancellationSchema,
  AskResolutionSchema,
  AskResolvedEventSchema,
  AskSchema,
  AskState,
  GrantAuditEventSchema,
  PromptResolvedSchema,
  SpaceLedgerEventSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
  CancelAskRequestSchema,
  CancelAskResponseSchema,
  RaiseAskRequestSchema,
  RaiseAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import type {
  AgentSession,
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentSessionSchema,
  AgentSessionState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  autonomyAnswerDeliverySha256,
  bytesEqual,
  canonicalSql,
  compareTimestamps,
  decodeSequence,
  decodeStoredCanonical,
  requireMessage,
  requireTypedUID,
  sha256,
  timestamp,
  wireRaiseMatchesAsk,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readOptional,
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import {
  updateEntity,
} from "./durable-space-ledger-validators.ts";

import {
  appendInsideTransaction,
  appendGrantAuditInsideTransaction,
} from "./durable-ledger-ops.ts";
import {
  ledgerAskStorageLimits,
  ledgerFindAgentTurnAskPreparedResolution,
  ledgerFindAskAuthorizationSpaceUid,
  ledgerListAsksAt,
  ledgerListPendingAgentTurnAskSessionLossCandidates,
  ledgerListPendingVoiceRouteAskDeadlines,
  ledgerListPendingWireAskDeadlines,
  ledgerVoiceRouteAskOwner,
  ledgerWireAskOwner,
} from "./durable-ledger-api.ts";

import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  AskStorageLimits,
  DurableAgentTurnAskPreparedResolution,
  DurableAgentTurnAskSessionLossCandidate,
  DurableAskPageQuery,
  DurableWireAskDeadline,
  DurableWireAskOwner,
} from "./durable-space-ledger.ts";

import {
  lgcAdvanceAttentionSequenceInsideTransaction,
} from "./dlctx-group10.ts";
import {
  lgcFindSpace,
} from "./dlctx-group9.ts";
import {
  type lgcCtx,
} from "./dlctx-misc.ts";

export function lgcAskStorageLimits(
  ctx: lgcCtx,

): AskStorageLimits {
    return ledgerAskStorageLimits(ctx.database, ctx.askStorageLimits);
  }

export function lgcVoiceRouteAskOwner(
  ctx: lgcCtx,
  askUid: string,
): boolean {
    return ledgerVoiceRouteAskOwner(ctx.database, askUid);
  }

export function lgcListPendingVoiceRouteAskDeadlines(
  ctx: lgcCtx,

): readonly DurableWireAskDeadline[] {
    return ledgerListPendingVoiceRouteAskDeadlines(ctx.database);
  }

export function lgcWireAskOwner(
  ctx: lgcCtx,
  askUid: string,
): DurableWireAskOwner | undefined {
    return ledgerWireAskOwner(ctx.database, askUid);
  }

export function lgcListPendingWireAskDeadlines(
  ctx: lgcCtx,

): readonly DurableWireAskDeadline[] {
    return ledgerListPendingWireAskDeadlines(ctx.database);
  }

export function lgcResolveDueWireAskInsideTransaction(
  ctx: lgcCtx,
  ask: Ask,
  at: Date,
): {
    readonly ask: Ask;
    readonly envelope: EventEnvelope;
    readonly attentionSequence: bigint;
  } | undefined {
    if (
      ask.expiresAt === undefined ||
      compareTimestamps(ask.expiresAt, timestamp(at)) > 0
    ) {
      return undefined;
    }
    const resolution = create(AskResolutionSchema, {
      outcome: {
        case: "expiry",
        value: create(AskExpirySchema, {
          ...(ask.expiryBehavior === AskExpiryBehavior.RESOLVE_DEFAULT
            ? { appliedDefaultOptionKey: ask.defaultOptionKey }
            : {}),
          reason: "timeout",
        }),
      },
      resolvedAt: timestamp(at),
    });
    const envelope = appendInsideTransaction(ctx.database, ctx.askStorageLimits, ctx.boardEventMaxFrameBytes, ctx.clock, ask.spaceUid, {
      emittedAt: at,
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "askResolved",
          value: create(AskResolvedEventSchema, {
            askUid: ask.askUid,
            state: AskState.EXPIRED,
            resolution,
          }),
        },
      }),
    });
    return {
      ask: readRequired(ctx.database, "asks", "ask_uid", ask.askUid, AskSchema),
      envelope,
      attentionSequence: lgcAdvanceAttentionSequenceInsideTransaction(ctx),
    };
  }

export function lgcFindAgentTurnAskPreparedResolution(
  ctx: lgcCtx,
  askUid: string,
): DurableAgentTurnAskPreparedResolution | undefined {
    return ledgerFindAgentTurnAskPreparedResolution(ctx.database, askUid);
  }

export function lgcListPendingAgentTurnAskSessionLossCandidates(
  ctx: lgcCtx,

): DurableAgentTurnAskSessionLossCandidate[] {
    return ledgerListPendingAgentTurnAskSessionLossCandidates(ctx.database);
  }

export function lgcRetireAgentTurnAskForInterruptionInsideTransaction(
  ctx: lgcCtx,
  lease: ExecutionLease,
  session: AgentSession,
  workerGeneration: bigint,
  reasonRef: string,
  requestingParticipantUid: string | undefined,
  interruptedAt: MessageShape<typeof TimestampSchema>,
  interruptedDate: Date,
  postRetirementState:
      | AgentSessionState.RUNNING
      | AgentSessionState.INTERRUPTING = AgentSessionState.INTERRUPTING,
): {
    readonly askUid?: string;
    readonly envelope?: EventEnvelope;
    readonly attentionSequence?: bigint;
  } {
    const active = ctx.database.query(
      `SELECT ask_uid, agent_session_uid, execution_lease_uid
       FROM active_agent_turn_asks WHERE execution_lease_uid = ?`).get(lease.executionLeaseUid) as {
      ask_uid: string;
      agent_session_uid: string;
      execution_lease_uid: string;
    } | null;
    if (active === null) {
      if (session.state !== AgentSessionState.RUNNING) {
        throw new DurableLedgerInvariantError(
          "interruption lost its current running execution");
      }
      return {};
    }
    const binding = ctx.database.query(
      `SELECT agent_session_uid, execution_lease_uid, worker_generation,
              space_uid, thread_uid, turn_uid
       FROM agent_turn_ask_bindings WHERE ask_uid = ?`).get(active.ask_uid) as {
      agent_session_uid: string;
      execution_lease_uid: string;
      worker_generation: SQLiteBlob;
      space_uid: string;
      thread_uid: string;
      turn_uid: string;
    } | null;
    const ask = readRequired(ctx.database, 
      "asks",
      "ask_uid",
      active.ask_uid,
      AskSchema);
    if (
      binding === null ||
      active.agent_session_uid !== session.agentSessionUid ||
      active.execution_lease_uid !== lease.executionLeaseUid ||
      binding.agent_session_uid !== session.agentSessionUid ||
      binding.execution_lease_uid !== lease.executionLeaseUid ||
      decodeSequence(binding.worker_generation) !== workerGeneration ||
      binding.space_uid !== session.spaceUid ||
      binding.thread_uid !== session.threadUid ||
      binding.turn_uid !== lease.turnUid ||
      session.state !== AgentSessionState.WAITING_ASK ||
      ask.state !== AskState.PENDING
    ) {
      throw new DurableLedgerInvariantError(
        "interruption lost its active Agent-Turn Ask binding");
    }
    const cancellationReason = reasonRef === "turn_cancelled" ||
        reasonRef === "dispatch_cancelled"
      ? reasonRef
      : "agent_detached";
    const resolution = create(AskResolutionSchema, {
      outcome: {
        case: "cancellation",
        value: create(AskCancellationSchema, {
          reason: cancellationReason,
        }),
      },
      resolvedAt: clone(TimestampSchema, interruptedAt),
    });
    const envelope = appendInsideTransaction(ctx.database, ctx.askStorageLimits, ctx.boardEventMaxFrameBytes, ctx.clock, session.spaceUid, {
      ...(requestingParticipantUid === undefined
        ? {}
        : { participantUid: requestingParticipantUid }),
      emittedAt: interruptedDate,
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "askResolved",
          value: create(AskResolvedEventSchema, {
            askUid: ask.askUid,
            state: AskState.CANCELLED,
            resolution,
          }),
        },
      }),
    });
    const removed = ctx.database.query(
      `DELETE FROM active_agent_turn_asks
       WHERE ask_uid = ? AND agent_session_uid = ?
         AND execution_lease_uid = ?`).run(
      ask.askUid,
      session.agentSessionUid,
      lease.executionLeaseUid);
    if (removed.changes !== 1) {
      throw new DurableLedgerInvariantError(
        "interruption lost Agent-Turn Ask ownership");
    }
    session.state = postRetirementState;
    session.updatedAt = clone(TimestampSchema, interruptedAt);
    updateEntity(ctx.database, 
      "agent_sessions",
      "agent_session_uid",
      session.agentSessionUid,
      AgentSessionSchema,
      session);
    return {
      askUid: ask.askUid,
      envelope,
      attentionSequence: lgcAdvanceAttentionSequenceInsideTransaction(ctx),
    };
  }

export function lgcRetireAgentTurnAskForLostRuntimeInsideTransaction(
  ctx: lgcCtx,
  lease: ExecutionLease,
  session: AgentSession,
  resolutionKind: "agent_detached" | "session_lost",
  resolvedAt: MessageShape<typeof TimestampSchema>,
  resolvedDate: Date,
): {
    readonly askUid?: string;
    readonly envelope?: EventEnvelope;
    readonly attentionSequence?: bigint;
  } {
    if (session.state === AgentSessionState.RUNNING) return {};
    if (session.state !== AgentSessionState.WAITING_ASK) {
      throw new DurableLedgerInvariantError(
        "lost runtime has no running or waiting AgentSession");
    }
    const active = ctx.database.query(
      `SELECT ask_uid, agent_session_uid, execution_lease_uid
       FROM active_agent_turn_asks WHERE execution_lease_uid = ?`).get(lease.executionLeaseUid) as {
      ask_uid: string;
      agent_session_uid: string;
      execution_lease_uid: string;
    } | null;
    if (
      active === null ||
      active.agent_session_uid !== session.agentSessionUid ||
      active.execution_lease_uid !== lease.executionLeaseUid
    ) {
      throw new DurableLedgerInvariantError(
        "lost runtime has no exact active Agent-Turn Ask");
    }
    const ask = readRequired(ctx.database, 
      "asks",
      "ask_uid",
      active.ask_uid,
      AskSchema);
    if (ask.state !== AskState.PENDING) {
      throw new DurableLedgerInvariantError(
        "lost runtime Agent-Turn Ask is not pending");
    }
    const state = resolutionKind === "session_lost"
      ? AskState.EXPIRED
      : AskState.CANCELLED;
    const resolution = create(AskResolutionSchema, {
      outcome: resolutionKind === "session_lost"
        ? {
          case: "expiry",
          value: create(AskExpirySchema, { reason: "session_lost" }),
        }
        : {
          case: "cancellation",
          value: create(AskCancellationSchema, {
            reason: "agent_detached",
          }),
        },
      resolvedAt: clone(TimestampSchema, resolvedAt),
    });
    const envelope = appendInsideTransaction(ctx.database, ctx.askStorageLimits, ctx.boardEventMaxFrameBytes, ctx.clock, session.spaceUid, {
      emittedAt: resolvedDate,
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "askResolved",
          value: create(AskResolvedEventSchema, {
            askUid: ask.askUid,
            state,
            resolution,
          }),
        },
      }),
    });
    const removed = ctx.database.query(
      `DELETE FROM active_agent_turn_asks
       WHERE ask_uid = ? AND agent_session_uid = ?
         AND execution_lease_uid = ?`).run(
      ask.askUid,
      session.agentSessionUid,
      lease.executionLeaseUid);
    if (removed.changes !== 1) {
      throw new DurableLedgerInvariantError(
        "lost runtime Agent-Turn Ask ownership disappeared");
    }
    return {
      askUid: ask.askUid,
      envelope,
      attentionSequence: lgcAdvanceAttentionSequenceInsideTransaction(ctx),
    };
  }

export function lgcFindAskAuthorizationSpaceUid(
  ctx: lgcCtx,
  askUid: string,
): string | undefined {
    return ledgerFindAskAuthorizationSpaceUid(ctx.database, askUid);
  }

export function lgcFindAsk(
  ctx: lgcCtx,
  askUid: string,
): Ask | undefined {
    requireTypedUID(askUid, "ask", "ask_uid");
    const ask = readOptional(ctx.database, "asks", "ask_uid", askUid, AskSchema);
    return ask !== undefined && lgcFindSpace(ctx, ask.spaceUid) !== undefined
      ? ask
      : undefined;
  }

export function lgcListAsksAt(
  ctx: lgcCtx,
  query: DurableAskPageQuery,
): readonly Ask[] {
    return ledgerListAsksAt(ctx.database, ctx.askStorageLimits, query);
  }

export function lgcExpireAutonomyAskInsideTransaction(
  ctx: lgcCtx,
  ask: Ask,
  _observingParticipantUid: string,
  at: Date,
): {
    readonly ask: Ask;
    readonly envelopes: readonly EventEnvelope[];
    readonly grantAuditEnvelopes: readonly EventEnvelope[];
    readonly attentionSequence: bigint;
  } {
    if (
      ask.kind !== AskKind.APPROVAL ||
      ask.detail.case !== "approval" ||
      ask.detail.value.approval.case !== "autonomy"
    ) {
      throw new DurableLedgerInvariantError("due Ask is not an autonomy approval");
    }
    const resolvedAt = timestamp(at);
    const resolution = create(AskResolutionSchema, {
      outcome: {
        case: "expiry",
        value: create(AskExpirySchema, { reason: "expired" }),
      },
      resolvedAt,
    });
    const envelope = appendInsideTransaction(ctx.database, ctx.askStorageLimits, ctx.boardEventMaxFrameBytes, ctx.clock, ask.spaceUid, {
      emittedAt: at,
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "askResolved",
          value: create(AskResolvedEventSchema, {
            askUid: ask.askUid,
            state: AskState.EXPIRED,
            resolution,
          }),
        },
      }),
    });
    const audit = appendGrantAuditInsideTransaction(ctx.database, ctx.grantAuditEventMaxFrameBytes, 
      ctx.autonomyHostUid!,
      create(GrantAuditEventSchema, {
        kind: {
          case: "promptResolved",
          value: create(PromptResolvedSchema, {
            askUid: ask.askUid,
            outcomeRef: "expired",
          }),
        },
      }),
      undefined,
      undefined,
      at);
    const deliverySha256 = autonomyAnswerDeliverySha256(
      ask.askUid,
      undefined,
      AnswerCommitMode.FORK_RESUME,
      resolvedAt);
    ctx.database.query(
      `INSERT INTO autonomy_answer_deliveries(
         ask_uid, autonomy_session_uid, committed_mode,
         queued_at, delivery_sha256, delivered_at
       ) VALUES (?, NULL, ?, ?, ?, NULL)`).run(
      ask.askUid,
      AnswerCommitMode.FORK_RESUME,
      canonicalProtoBytes(TimestampSchema, resolvedAt),
      deliverySha256);
    const attentionSequence =
      lgcAdvanceAttentionSequenceInsideTransaction(ctx);
    return {
      ask: readRequired(ctx.database, "asks", "ask_uid", ask.askUid, AskSchema),
      envelopes: [envelope],
      grantAuditEnvelopes: [audit],
      attentionSequence,
    };
  }

export function lgcMaterializeExpiredWireAsksInsideTransaction(
  ctx: lgcCtx,
  at: Date,
): void {
    const rows = ctx.database.query(
      `SELECT asks.message
       FROM wire_ask_owners AS owner
       JOIN asks ON asks.ask_uid = owner.ask_uid
       ORDER BY owner.ask_uid`).all() as Array<{ message: SQLiteBlob }>;
    for (const row of rows) {
      const ask = decodeStoredCanonical(
        AskSchema,
        row.message,
        "stored wire Ask is invalid");
      if (ask.state === AskState.PENDING) {
        lgcResolveDueWireAskInsideTransaction(ctx, ask, at);
      }
    }
  }

export function lgcValidateWireAskOwnersInsideTransaction(
  ctx: lgcCtx,

): void {
    for (const [name, expected] of [
      [
        "wire_ask_owners_update",
        `CREATE TRIGGER wire_ask_owners_update
         BEFORE UPDATE ON wire_ask_owners BEGIN
           SELECT RAISE(ABORT, 'wire Ask owner is immutable');
         END`,
      ],
      [
        "wire_ask_owners_delete",
        `CREATE TRIGGER wire_ask_owners_delete
         BEFORE DELETE ON wire_ask_owners BEGIN
           SELECT RAISE(ABORT, 'wire Ask owner is append-only');
         END`,
      ],
    ] as const) {
      const trigger = ctx.database.query(
        "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?").get(name) as { sql: string | null } | null;
      if (canonicalSql(trigger?.sql ?? null) !== canonicalSql(expected)) {
        throw new DurableLedgerInvariantError(
          `wire Ask owner trigger is invalid: ${name}`);
      }
    }
    const rows = ctx.database.query(
      `SELECT owner.*, asks.message AS current_ask,
              ledger.envelope AS raised_envelope,
              result.request AS raise_request,
              result.result_type AS raise_result_type,
              result.result AS raise_result,
              participant.message AS owner_participant,
              CASE WHEN agent.ask_uid IS NULL THEN 0 ELSE 1 END AS agent_owned
       FROM wire_ask_owners AS owner
       JOIN asks ON asks.ask_uid = owner.ask_uid
       JOIN space_ledger AS ledger
         ON ledger.space_uid = owner.space_uid
        AND ledger.seq = owner.raised_space_seq
       JOIN idempotency_results AS result
         ON result.principal_uid = owner.owner_principal_uid
        AND result.method = ?
        AND result.idempotency_key = owner.raise_idempotency_key
       JOIN participants AS participant
         ON participant.participant_uid = owner.owner_participant_uid
       LEFT JOIN agent_turn_ask_bindings AS agent
         ON agent.ask_uid = owner.ask_uid
       ORDER BY owner.ask_uid`).all(RaiseAskRequestSchema.typeName) as Array<{
      ask_uid: string;
      space_uid: string;
      thread_uid: string;
      owner_principal_uid: string;
      owner_participant_uid: string;
      accepted_session_uid: string;
      accepted_client_uid: string | null;
      raise_idempotency_key: string;
      raise_request_sha256: SQLiteBlob;
      raised_space_seq: SQLiteBlob;
      accepted_at: SQLiteBlob;
      current_ask: SQLiteBlob;
      raised_envelope: SQLiteBlob;
      raise_request: SQLiteBlob;
      raise_result_type: string;
      raise_result: SQLiteBlob;
      owner_participant: SQLiteBlob;
      agent_owned: number;
    }>;
    const ownerCount = (
      ctx.database.query(
        "SELECT COUNT(*) AS count FROM wire_ask_owners").get() as { count: number }
    ).count;
    if (rows.length !== ownerCount) {
      throw new DurableLedgerInvariantError(
        "wire Ask owner coverage is incomplete");
    }
    for (const row of rows) {
      const currentAsk = decodeStoredCanonical(
        AskSchema,
        row.current_ask,
        "stored wire Ask is invalid");
      const participant = decodeStoredCanonical(
        ParticipantSchema,
        row.owner_participant,
        "stored wire Ask owner participant is invalid");
      const request = decodeStoredCanonical(
        RaiseAskRequestSchema,
        row.raise_request,
        "stored wire RaiseAsk request is invalid");
      const response = decodeStoredCanonical(
        RaiseAskResponseSchema,
        row.raise_result,
        "stored wire RaiseAsk response is invalid");
      const raisedAsk = response.ask;
      const envelope = decodeStoredCanonical(
        EventEnvelopeSchema,
        row.raised_envelope,
        "stored wire Ask raised envelope is invalid");
      const eventAsk = envelope.event.case === "ledger" &&
          envelope.event.value.event.case === "askRaised"
        ? envelope.event.value.event.value.ask
        : undefined;
      if (
        raisedAsk === undefined ||
        eventAsk === undefined ||
        row.raise_result_type !== RaiseAskResponseSchema.typeName ||
        !bytesEqual(row.raise_request_sha256, sha256(row.raise_request)) ||
        !wireRaiseMatchesAsk(request, raisedAsk) ||
        row.ask_uid !== raisedAsk.askUid ||
        row.ask_uid !== currentAsk.askUid ||
        row.space_uid !== raisedAsk.spaceUid ||
        row.thread_uid !== raisedAsk.threadUid ||
        row.owner_participant_uid !== raisedAsk.askingParticipantUid ||
        participant.principalUid !== row.owner_principal_uid ||
        row.accepted_session_uid.length === 0 ||
        row.raise_idempotency_key !== request.idempotencyKey ||
        decodeSequence(row.raised_space_seq) !== raisedAsk.raisedSeq ||
        !bytesEqual(
          row.accepted_at,
          canonicalProtoBytes(
            TimestampSchema,
            requireMessage(raisedAsk.createdAt, "wire Ask.created_at"))) ||
        !equals(AskSchema, raisedAsk, eventAsk) ||
        raisedAsk.commitMode !== AnswerCommitMode.FORK_RESUME ||
        (
          raisedAsk.kind !== AskKind.QUESTION &&
          raisedAsk.kind !== AskKind.CONFIRMATION &&
          raisedAsk.kind !== AskKind.INPUT
        ) ||
        (
          raisedAsk.detail.case !== undefined &&
          raisedAsk.detail.case !== "extension"
        ) ||
        row.agent_owned !== 0
      ) {
        throw new DurableLedgerInvariantError(
          "stored wire Ask owner is inconsistent");
      }
    }
    const resultCount = (
      ctx.database.query(
        `SELECT COUNT(*) AS count FROM idempotency_results
         WHERE method = ? AND result_type = ?`).get(
        RaiseAskRequestSchema.typeName,
        RaiseAskResponseSchema.typeName) as { count: number }
    ).count;
    if (resultCount !== ownerCount) {
      throw new DurableLedgerInvariantError(
        "wire RaiseAsk idempotency ownership is incomplete");
    }
    const terminalSources = new Set<string>();
    const answerRows = ctx.database.query(
      `SELECT principal_uid, request, result
       FROM idempotency_results
       WHERE method = ? AND result_type = ?
       ORDER BY principal_uid, idempotency_key`).all(
      AnswerAskRequestSchema.typeName,
      AnswerAskResponseSchema.typeName) as Array<{
      principal_uid: string;
      request: SQLiteBlob;
      result: SQLiteBlob;
    }>;
    for (const row of answerRows) {
      const response = decodeStoredCanonical(
        AnswerAskResponseSchema,
        row.result,
        "stored AnswerAsk response is invalid");
      const ask = response.ask;
      if (ask === undefined || lgcWireAskOwner(ctx, ask.askUid) === undefined) {
        continue;
      }
      const request = decodeStoredCanonical(
        AnswerAskRequestSchema,
        row.request,
        "stored wire AnswerAsk request is invalid");
      const answer = ask.resolution?.outcome.case === "answer"
        ? ask.resolution.outcome.value
        : undefined;
      const participant = answer === undefined
        ? undefined
        : readOptional(ctx.database, 
          "participants",
          "participant_uid",
          answer.answeringParticipantUid,
          ParticipantSchema);
      const current = readRequired(ctx.database, 
        "asks",
        "ask_uid",
        ask.askUid,
        AskSchema);
      if (
        request.askUid !== ask.askUid ||
        request.selectedOptionKey !== answer?.selectedOptionKey ||
        request.text !== answer?.text ||
        request.detail.case !== undefined ||
        answer?.committedMode !== AnswerCommitMode.FORK_RESUME ||
        participant?.principalUid !== row.principal_uid ||
        !equals(AskSchema, ask, current) ||
        terminalSources.has(ask.askUid)
      ) {
        throw new DurableLedgerInvariantError(
          "stored wire AnswerAsk source is inconsistent");
      }
      terminalSources.add(ask.askUid);
    }
    const cancelRows = ctx.database.query(
      `SELECT principal_uid, request, result
       FROM idempotency_results
       WHERE method = ? AND result_type = ?
       ORDER BY principal_uid, idempotency_key`).all(
      CancelAskRequestSchema.typeName,
      CancelAskResponseSchema.typeName) as Array<{
      principal_uid: string;
      request: SQLiteBlob;
      result: SQLiteBlob;
    }>;
    for (const row of cancelRows) {
      const response = decodeStoredCanonical(
        CancelAskResponseSchema,
        row.result,
        "stored CancelAsk response is invalid");
      const ask = response.ask;
      const owner = ask === undefined
        ? undefined
        : lgcWireAskOwner(ctx, ask.askUid);
      if (ask === undefined || owner === undefined) continue;
      const request = decodeStoredCanonical(
        CancelAskRequestSchema,
        row.request,
        "stored wire CancelAsk request is invalid");
      const cancellation = ask.resolution?.outcome.case === "cancellation"
        ? ask.resolution.outcome.value
        : undefined;
      const current = readRequired(ctx.database, 
        "asks",
        "ask_uid",
        ask.askUid,
        AskSchema);
      if (
        request.askUid !== ask.askUid ||
        request.reason !== cancellation?.reason ||
        request.supersededByAskUid !== cancellation?.supersededByAskUid ||
        owner.principalUid !== row.principal_uid ||
        !equals(AskSchema, ask, current) ||
        terminalSources.has(ask.askUid)
      ) {
        throw new DurableLedgerInvariantError(
          "stored wire CancelAsk source is inconsistent");
      }
      terminalSources.add(ask.askUid);
    }
    for (const row of rows) {
      const ask = decodeStoredCanonical(
        AskSchema,
        row.current_ask,
        "stored wire Ask is invalid");
      if (
        ask.state === AskState.ANSWERED ||
        ask.state === AskState.CANCELLED
      ) {
        if (!terminalSources.has(ask.askUid)) {
          throw new DurableLedgerInvariantError(
            "terminal wire Ask source is missing");
        }
      } else if (
        ask.state === AskState.EXPIRED &&
        terminalSources.has(ask.askUid)
      ) {
        throw new DurableLedgerInvariantError(
          "expired wire Ask has a public terminal source");
      }
    }
  }
