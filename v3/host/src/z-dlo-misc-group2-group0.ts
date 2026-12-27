import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
  fromBinary,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import type {
  Turn,
  TurnUsage,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AutonomyActivityKind,
  type AutonomySession,
  AutonomySessionSchema,
  AutonomySessionEndedSchema,
  AutonomySessionActivityRecordedSchema,
  AutonomyState,
  GrantAuditEventSchema,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  GetAutonomySessionResponseSchema,
  ListAutonomySessionsResponseSchema,
  RevokeAutonomySessionResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
import type {
  AgentSession,
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentSessionSchema,
  ExecutionLeaseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  UsageAccountingSource,
  UsageAttributionRevisionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  UsageAttributionRevision,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  protoJsonSuccessResponseFrameByteLength,
} from "./proto-json-frame-codec.ts";
import {
  MAXIMUM_AUTONOMY_SESSION_PAGE_CURSOR_TOKEN,
} from "./autonomy-session-page-cursor.ts";
import {
  UsageAccountingReadRow,
  addTurnUsage,
  autonomySessionEffectiveDeadline,
  bytesEqual,
  compareTimestamps,
  decodeStoredCanonical,
  encodeSequence,
  framedSha256,
  requireMessage,
  requireText,
  sameTimestampColumns,
  sha256,
  signedEntryValue,
  subtractCumulativeTurnUsage,
  subtractReconciledTurnUsage,
  turnUsageHasNonzeroValue,
  validateCumulativeTurnUsage,
  validateUsageAttributionForAccounting,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import {
  grantAuditQueryProjectionInsideTransaction,
  executionLeaseRow,
  readExecutionLeasePricingBinding,
  budgetHasLiveReservationForTurn,
} from "./durable-space-ledger-validators.ts";
import {
  requireGrantAuditQueryRecordFrameCapacity,
} from "./durable-space-ledger-board.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  AskStorageLimits,
} from "./durable-space-ledger.ts";
import {
  MAX_ASSIGNABLE_SEQUENCE,
} from "./durable-space-ledger.ts";
import {
  MAX_UINT64,
} from "./host-router.ts";
import {
  chargeBudgetAttributionInsideTransaction,
  releaseBudgetReservationsForTurnInsideTransaction,
} from "./dlo-budget.ts";
import {
  chargeDispatchAggregateAttributionInsideTransaction,
} from "./dlo-dispatch.ts";
import {
  appendGrantAuditInsideTransaction,
  requireGrantAuditEventFrameCapacity,
} from "./dlo-grant.ts";
import {
  appendUsageAttributionInsideTransaction,
} from "./dlo-misc-group1.ts";
import { priceLeaseUsage } from "./dlo-misc-group3.ts";
import { validateIntelligenceUsagePricingBinding } from "./dlo-intelligence-usage-read.ts";
export function decodeUsageAccountingReadRow(
  database: Database,
  row: UsageAccountingReadRow,
  expectedTurnUid: string): UsageAttributionRevision {
  const attribution = decodeStoredCanonical(
    UsageAttributionRevisionSchema,
    row.message,
    "stored UsageAttributionRevision is invalid");
  validateUsageAttributionForAccounting(attribution);
  if (
    attribution.turnUid !== expectedTurnUid ||
    (row.turn_uid !== undefined && attribution.turnUid !== row.turn_uid) ||
    (row.revision_count !== undefined &&
      attribution.usageRevisionCount !== row.revision_count) ||
    attribution.spaceUid !== row.space_uid ||
    attribution.threadUid !== row.thread_uid ||
    attribution.participantUid !== row.participant_uid ||
    (attribution.dispatchUid ?? null) !== row.dispatch_uid ||
    (attribution.autonomySessionUid ?? null) !== row.autonomy_session_uid ||
    (attribution.executionLeaseUid ?? null) !== row.execution_lease_uid ||
    (attribution.providerRef ?? null) !== row.provider_ref ||
    (attribution.modelRef ?? null) !== row.model_ref ||
    attribution.occurredAt!.seconds !== BigInt(row.occurred_seconds) ||
    attribution.occurredAt!.nanos !== row.occurred_nanos ||
    (attribution.terminal ? 1 : 0) !== row.terminal ||
    attribution.tokenSource !== row.token_source
  ) {
    throw new DurableLedgerInvariantError(
      "usage accounting entry lost its attribution mirror");
  }
  const prior = attribution.usageRevisionCount === 1
    ? undefined
    : database.query(
      `SELECT message FROM usage_attribution_revisions
       WHERE turn_uid = ? AND revision_count = ?`).get(
      attribution.turnUid,
      attribution.usageRevisionCount - 1) as { message: SQLiteBlob } | null;
  if (
    attribution.usageRevisionCount > 1 &&
    (prior === null || prior === undefined)
  ) {
    throw new DurableLedgerInvariantError(
      "usage accounting entry lost its prior revision");
  }
  const priorUsage = prior === undefined || prior === null
    ? create(TurnUsageSchema)
    : decodeStoredCanonical(
      UsageAttributionRevisionSchema,
      prior.message,
      "stored prior UsageAttributionRevision is invalid").cumulativeUsage;
  const reconciled =
    attribution.tokenSource === UsageAccountingSource.PROVIDER_RECONCILED;
  const delta = reconciled
    ? subtractReconciledTurnUsage(
      attribution.cumulativeUsage!,
      priorUsage!)
    : (() => {
      const value = subtractCumulativeTurnUsage(
        attribution.cumulativeUsage!,
        priorUsage!);
      return {
        promptTokenCount: value.promptTokenCount,
        completionTokenCount: value.completionTokenCount,
        cachedPromptTokenCount: value.cachedPromptTokenCount ?? 0n,
        costCurrencyRef: value.cost?.currencyRef ?? "",
        costAmountMicros: value.cost?.amountMicros ?? 0n,
      };
    })();
  if (
    signedEntryValue(
      row.prompt_token_delta,
      row.prompt_token_delta_negative) !== delta.promptTokenCount ||
    signedEntryValue(
      row.completion_token_delta,
      row.completion_token_delta_negative) !== delta.completionTokenCount ||
    signedEntryValue(
      row.cached_prompt_token_delta,
      row.cached_prompt_token_delta_negative) !== delta.cachedPromptTokenCount ||
    (delta.costCurrencyRef || null) !== row.cost_currency_ref ||
    (delta.costCurrencyRef.length === 0
      ? row.cost_delta_micros !== null ||
        row.cost_delta_negative !== 0
      : row.cost_delta_micros === null ||
        signedEntryValue(
          row.cost_delta_micros,
          row.cost_delta_negative) !== delta.costAmountMicros) ||
    (attribution.costSource ?? null) !== row.cost_source ||
    (
      reconciled
        ? row.pricing_basis_sha256 === null
        : (delta.costCurrencyRef.length === 0) !==
          (row.pricing_basis_sha256 === null)
    )
  ) {
    throw new DurableLedgerInvariantError(
      "usage accounting entry lost its cumulative delta");
  }
  if (row.pricing_basis_sha256 !== null &&
    validateIntelligenceUsagePricingBinding(database, attribution, row.pricing_basis_sha256)) return attribution;
  if (row.pricing_basis_sha256 !== null) {
    const binding = database.query(
      `SELECT pricing_basis_sha256
       FROM execution_lease_pricing_bindings
       WHERE execution_lease_uid = ?`).get(attribution.executionLeaseUid!) as {
      pricing_basis_sha256: SQLiteBlob;
    } | null;
    if (
      binding === null ||
      !bytesEqual(binding.pricing_basis_sha256, row.pricing_basis_sha256)
    ) {
      throw new DurableLedgerInvariantError(
        "usage accounting entry lost its pricing basis");
    }
    const lease = fromBinary(
      ExecutionLeaseSchema,
      executionLeaseRow(database, attribution.executionLeaseUid!).message);
    const session = readRequired(database, 
      "agent_sessions",
      "agent_session_uid",
      lease.agentSessionUid!,
      AgentSessionSchema);
    readExecutionLeasePricingBinding(database, lease, session);
  }
  return attribution;
}

export function recordAutonomySessionActivityInsideTransaction(
  database: Database,
  autonomyHostUid: string | undefined,
  grantAuditEventMaxFrameBytes: number | undefined,
  input: {
  readonly lease: ExecutionLease;
  readonly kind: AutonomyActivityKind;
  readonly sourceSha256: Uint8Array;
  readonly sourceSeq?: bigint;
  readonly acceptedAt: MessageShape<typeof TimestampSchema>;
  readonly at: Date;
}): EventEnvelope | undefined {
  if (input.lease.autonomySessionUid === undefined) return undefined;
  if (
    input.sourceSha256.byteLength !== 32 ||
    input.kind === AutonomyActivityKind.UNSPECIFIED
  ) {
    throw new DurableLedgerInvariantError(
      "AutonomySession activity source is invalid");
  }
  const row = database.query(
    `SELECT live.state, live.last_activity_seconds, live.last_activity_nanos,
            live.effective_deadline_seconds, live.effective_deadline_nanos,
            live.current_message, live.current_message_sha256,
            live.revision_count, live.current_audit_seq,
            authority.autonomy_session_uid
     FROM autonomy_session_liveness AS live
     JOIN execution_lease_autonomy_authority AS authority
       ON authority.autonomy_session_uid = live.autonomy_session_uid
     WHERE authority.execution_lease_uid = ?`).get(input.lease.executionLeaseUid) as {
    state: number;
    last_activity_seconds: number;
    last_activity_nanos: number;
    effective_deadline_seconds: number;
    effective_deadline_nanos: number;
    current_message: SQLiteBlob;
    current_message_sha256: SQLiteBlob;
    revision_count: number;
    current_audit_seq: SQLiteBlob | null;
    autonomy_session_uid: string;
  } | null;
  if (
    row === null ||
    row.autonomy_session_uid !== input.lease.autonomySessionUid ||
    row.state !== AutonomyState.ACTIVE ||
    row.current_audit_seq === null ||
    !bytesEqual(row.current_message_sha256, sha256(row.current_message))
  ) {
    throw new DurableLedgerInvariantError(
      "AutonomySession activity lacks current durable authority");
  }
  const prior = decodeStoredCanonical(
    AutonomySessionSchema,
    row.current_message,
    "stored current AutonomySession is invalid");
  const priorActivity = requireMessage(
    prior.lastActivityAt,
    "AutonomySession.last_activity_at");
  const oldDeadline = create(TimestampSchema, {
    seconds: BigInt(row.effective_deadline_seconds),
    nanos: row.effective_deadline_nanos,
  });
  if (
    !sameTimestampColumns(
      priorActivity,
      row.last_activity_seconds,
      row.last_activity_nanos) ||
    compareTimestamps(input.acceptedAt, oldDeadline) >= 0
  ) {
    throw new DurableLedgerInvariantError(
      "AutonomySession activity was not accepted before its deadline");
  }
  const current = clone(AutonomySessionSchema, prior);
  const refreshed = compareTimestamps(input.acceptedAt, priorActivity) > 0;
  if (refreshed) {
    current.lastActivityAt = clone(TimestampSchema, input.acceptedAt);
  }
  const currentBytes = canonicalProtoBytes(AutonomySessionSchema, current);
  const currentSha256 = sha256(currentBytes);
  const deadline = autonomySessionEffectiveDeadline(current);
  const event = appendGrantAuditInsideTransaction(database, grantAuditEventMaxFrameBytes, 
    requireText(autonomyHostUid, "autonomy Host uid"),
    create(GrantAuditEventSchema, {
      kind: {
        case: "autonomySessionActivityRecorded",
        value: create(AutonomySessionActivityRecordedSchema, {
          session: current,
          kind: input.kind,
          executionLeaseUid: input.lease.executionLeaseUid,
          sourceSha256: input.sourceSha256,
          ...(input.sourceSeq === undefined
            ? {}
            : { sourceSeq: input.sourceSeq }),
        }),
      },
    }),
    current.delegatePrincipalUid,
    current.delegateParticipantUid,
    input.at);
  const auditSeq = encodeSequence(event.seq);
  const closed = database.query(
    `UPDATE autonomy_session_versions SET valid_to_audit_seq = ?
     WHERE autonomy_session_uid = ? AND valid_to_audit_seq IS NULL
       AND valid_from_audit_seq = ?`).run(
    auditSeq,
    current.autonomySessionUid,
    row.current_audit_seq);
  if (closed.changes !== 1) {
    throw new DurableLedgerInvariantError(
      "AutonomySession activity version close CAS lost");
  }
  database.query(
    `INSERT INTO autonomy_session_versions(
       autonomy_session_uid, valid_from_audit_seq, valid_to_audit_seq,
       state, message, message_sha256
     ) VALUES (?, ?, NULL, ?, ?, ?)`).run(
    current.autonomySessionUid,
    auditSeq,
    current.state,
    currentBytes,
    currentSha256);
  const sourceSeq = encodeSequence(input.sourceSeq ?? 0n);
  const acceptedAtBytes = canonicalProtoBytes(
    TimestampSchema,
    input.acceptedAt);
  const rowSha256 = framedSha256(
    "spaces.v1/autonomy-session-activity/1",
    [
      auditSeq,
      Buffer.from(current.autonomySessionUid, "utf8"),
      encodeSequence(BigInt(row.revision_count + 1)),
      Buffer.from([input.kind]),
      Buffer.from(input.lease.executionLeaseUid, "utf8"),
      sourceSeq,
      input.sourceSha256,
      acceptedAtBytes,
      row.current_message_sha256,
      currentSha256,
      canonicalProtoBytes(TimestampSchema, deadline),
      Buffer.from([refreshed ? 1 : 0]),
    ]);
  database.query(
    `INSERT INTO autonomy_session_activities(
       audit_seq, autonomy_session_uid, revision_count, kind,
       execution_lease_uid, source_seq, source_sha256, accepted_at,
       prior_message_sha256, current_message_sha256,
       effective_deadline_seconds, effective_deadline_nanos,
       refreshed, row_sha256
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    auditSeq,
    current.autonomySessionUid,
    row.revision_count + 1,
    input.kind,
    input.lease.executionLeaseUid,
    sourceSeq,
    input.sourceSha256,
    acceptedAtBytes,
    row.current_message_sha256,
    currentSha256,
    Number(deadline.seconds),
    deadline.nanos,
    refreshed ? 1 : 0,
    rowSha256);
  const changed = database.query(
    `UPDATE autonomy_session_liveness
     SET last_activity_seconds = ?, last_activity_nanos = ?,
         effective_deadline_seconds = ?, effective_deadline_nanos = ?,
         current_message = ?, current_message_sha256 = ?,
         revision_count = revision_count + 1, current_audit_seq = ?
     WHERE autonomy_session_uid = ? AND state = ?
       AND revision_count = ? AND current_audit_seq = ?`).run(
    Number(current.lastActivityAt!.seconds),
    current.lastActivityAt!.nanos,
    Number(deadline.seconds),
    deadline.nanos,
    currentBytes,
    currentSha256,
    auditSeq,
    current.autonomySessionUid,
    AutonomyState.ACTIVE,
    row.revision_count,
    row.current_audit_seq);
  if (changed.changes !== 1) {
    throw new DurableLedgerInvariantError(
      "AutonomySession activity liveness CAS lost");
  }
  return event;
}

export function requireAutonomySessionReadFrameCapacity(
  database: Database,
  grantAuditEventMaxFrameBytes: number | undefined,
  session: AutonomySession): void {
  const maximum = grantAuditEventMaxFrameBytes;
  if (maximum === undefined) return;
  const maximumTimestamp = create(TimestampSchema, {
    seconds: 253_402_300_799n,
    nanos: 999_999_999,
  });
  const candidates = [session];
  let maximumActive: AutonomySession | undefined;
  const terminalCandidates: AutonomySession[] = [];
  if (session.state === AutonomyState.ACTIVE) {
    maximumActive = clone(AutonomySessionSchema, session);
    maximumActive.lastActivityAt = clone(
      TimestampSchema,
      maximumTimestamp);
    candidates.push(maximumActive);
    for (const state of [
      AutonomyState.COMPLETED,
      AutonomyState.EXPIRED,
      AutonomyState.REVOKED,
      AutonomyState.SUPERSEDED,
    ]) {
      const terminal = clone(AutonomySessionSchema, maximumActive);
      terminal.state = state;
      terminal.endedAt = clone(TimestampSchema, maximumTimestamp);
      if (
        state === AutonomyState.REVOKED ||
        state === AutonomyState.SUPERSEDED
      ) {
        terminal.endedByPrincipalUid =
          "pri_018f0000000070008000000000000000";
      } else {
        delete terminal.endedByPrincipalUid;
      }
      terminalCandidates.push(terminal);
      candidates.push(terminal);
    }
  }
  for (const candidate of candidates) {
    const responses = [
      [
        GetAutonomySessionResponseSchema,
        create(GetAutonomySessionResponseSchema, {
          session: candidate,
        }),
      ],
      [
        ListAutonomySessionsResponseSchema,
        create(ListAutonomySessionsResponseSchema, {
          sessions: [candidate],
          nextCursor: MAXIMUM_AUTONOMY_SESSION_PAGE_CURSOR_TOKEN,
          asOfSeq: MAX_UINT64,
        }),
      ],
      [
        RevokeAutonomySessionResponseSchema,
        create(RevokeAutonomySessionResponseSchema, {
          session: candidate,
        }),
      ],
    ] as const;
    for (const [schema, payload] of responses) {
      const actual = protoJsonSuccessResponseFrameByteLength(
        schema,
        payload);
      if (actual > maximum) {
        throw new DurableLedgerInvariantError(
          `${schema.typeName} requires ${actual} bytes, exceeding the configured ${maximum}-byte Grant response frame limit`);
      }
    }
  }
  if (maximumActive === undefined) return;
  const maximumEnvelope = (
    event: MessageShape<typeof GrantAuditEventSchema>) =>
    create(EventEnvelopeSchema, {
      stream: {
        scopeUid: "host_018f0000000070008000000000000000",
        kind: StreamKind.GRANT_AUDIT,
      },
      seq: MAX_ASSIGNABLE_SEQUENCE,
      emittedAt: clone(TimestampSchema, maximumTimestamp),
      participantUid: "prt_018f0000000070008000000000000000",
      event: { case: "grantAudit", value: event },
    });
  const requireMaximumAuditCapacity = (
    event: MessageShape<typeof GrantAuditEventSchema>) => {
    const envelope = maximumEnvelope(event);
    requireGrantAuditEventFrameCapacity(grantAuditEventMaxFrameBytes, envelope);
    requireGrantAuditQueryRecordFrameCapacity(grantAuditEventMaxFrameBytes, 
      grantAuditQueryProjectionInsideTransaction(database, 
        envelope,
        "pri_018f0000000070008000000000000000").record);
  };
  requireMaximumAuditCapacity(
    create(GrantAuditEventSchema, {
      kind: {
        case: "autonomySessionActivityRecorded",
        value: create(AutonomySessionActivityRecordedSchema, {
          session: maximumActive,
          kind: AutonomyActivityKind.COMPLETION_USAGE_ACCEPTED,
          executionLeaseUid:
            "exl_018f0000000070008000000000000000",
          sourceSha256: new Uint8Array(32).fill(0xff),
          sourceSeq: MAX_UINT64,
        }),
      },
    }));
  for (const terminal of terminalCandidates) {
    requireMaximumAuditCapacity(
      create(GrantAuditEventSchema, {
        kind: {
          case: "autonomySessionEnded",
          value: create(AutonomySessionEndedSchema, {
            session: terminal,
          }),
        },
      }));
  }
}

export function accountTerminalAgentTurnUsageInsideTransaction(
  database: Database,
  askStorageLimits: AskStorageLimits,
  boardEventMaxFrameBytes: number | undefined,
  clock: () => Date,
  lease: ExecutionLease,
  session: AgentSession,
  turn: Turn,
  finalLeaseCumulativeUsage: TurnUsage,
  accountedAt: MessageShape<typeof TimestampSchema>,
  occurredAt: MessageShape<typeof TimestampSchema> = accountedAt): TurnUsage {
  validateCumulativeTurnUsage(
    finalLeaseCumulativeUsage,
    "completion final lease cumulative usage");
  if (lease.authority?.obligations?.reportUsage !== true) {
    if (budgetHasLiveReservationForTurn(database, turn.turnUid)) {
      throw new DurableLedgerInvariantError(
        "Budget-bound terminal accounting requires structured usage reporting");
    }
    return clone(TurnUsageSchema, finalLeaseCumulativeUsage);
  }
  if (finalLeaseCumulativeUsage.cost !== undefined) {
    throw new DurableLedgerInvariantError(
      "completion usage must not supply Worker-originated cost");
  }
  const state = database.query(
    `SELECT cumulative_usage, last_revision_count
     FROM execution_lease_usage_state WHERE execution_lease_uid = ?`).get(lease.executionLeaseUid) as {
    cumulative_usage: SQLiteBlob;
    last_revision_count: number;
  } | null;
  const previousLeaseUsage = state === null
    ? create(TurnUsageSchema)
    : decodeStoredCanonical(
      TurnUsageSchema,
      state.cumulative_usage,
      "stored lease cumulative usage is invalid");
  const delta = subtractCumulativeTurnUsage(
    finalLeaseCumulativeUsage,
    previousLeaseUsage);
  if (
    turnUsageHasNonzeroValue(finalLeaseCumulativeUsage) &&
    (state === null || turnUsageHasNonzeroValue(delta))
  ) {
    throw new DurableLedgerInvariantError(
      "nonzero completion usage must equal the last structured report");
  }
  const latest = database.query(
    `SELECT revision_count, message
     FROM usage_attribution_revisions
     WHERE turn_uid = ? ORDER BY revision_count DESC LIMIT 1`).get(turn.turnUid) as {
    revision_count: number;
    message: SQLiteBlob;
  } | null;
  if (state !== null && state.last_revision_count !== latest?.revision_count) {
    throw new DurableLedgerInvariantError(
      "completion usage revision state is noncontiguous");
  }
  const priorAttribution = latest === null
    ? undefined
    : decodeStoredCanonical(
      UsageAttributionRevisionSchema,
      latest.message,
        "stored UsageAttributionRevision is invalid");
  const pricedPreviousLeaseUsage = priceLeaseUsage(database, 
    lease,
    session,
    previousLeaseUsage);
  const pricedFinalLeaseUsage = priceLeaseUsage(database, 
    lease,
    session,
    finalLeaseCumulativeUsage);
  const pricedDelta = subtractCumulativeTurnUsage(
    pricedFinalLeaseUsage,
    pricedPreviousLeaseUsage);
  const turnCumulative = addTurnUsage(
    priorAttribution?.cumulativeUsage ?? create(TurnUsageSchema),
    pricedDelta);
  const revisionCount = (latest?.revision_count ?? 0) + 1;
  if (revisionCount > 0xffff_ffff) {
    throw new DurableLedgerInvariantError(
      "completion usage revision count overflowed");
  }
  const attribution = create(UsageAttributionRevisionSchema, {
    turnUid: turn.turnUid,
    usageRevisionCount: revisionCount,
    spaceUid: turn.spaceUid,
    threadUid: turn.threadUid,
    participantUid: turn.participantUid,
    dispatchUid: turn.dispatchUid,
    autonomySessionUid: lease.autonomySessionUid,
    executionLeaseUid: lease.executionLeaseUid,
    providerRef: session.providerRef,
    modelRef: session.modelRef,
    cumulativeUsage: turnCumulative,
    tokenSource: UsageAccountingSource.PROVIDER_REPORTED,
    ...(turnCumulative.cost === undefined
      ? {}
      : { costSource: UsageAccountingSource.HOST_ESTIMATED }),
    sourceEvidenceSha256: priorAttribution?.sourceEvidenceSha256,
    occurredAt,
    accountedAt,
    terminal: true,
  });
  appendUsageAttributionInsideTransaction(database, attribution);
  const terminalThresholds: EventEnvelope[] = [];
  chargeBudgetAttributionInsideTransaction(database, askStorageLimits, boardEventMaxFrameBytes, clock, 
    attribution,
    pricedDelta,
    terminalThresholds);
  chargeDispatchAggregateAttributionInsideTransaction(database, 
    attribution,
    pricedDelta);
  if (terminalThresholds.length > 0) {
    throw new DurableLedgerInvariantError(
      "terminal zero-delta attribution unexpectedly crossed a Budget threshold");
  }
  releaseBudgetReservationsForTurnInsideTransaction(database, 
    turn.turnUid,
    accountedAt);
  // No nonterminal report means there is no lease-usage checkpoint to
  // advance. The canonical zero TurnUsage is an empty protobuf message,
  // while the checkpoint table intentionally admits only nonempty bodies.
  if (state !== null || turnUsageHasNonzeroValue(finalLeaseCumulativeUsage)) {
    database.query(
      `INSERT INTO execution_lease_usage_state(
         execution_lease_uid, cumulative_usage, last_revision_count
       ) VALUES (?, ?, ?)
       ON CONFLICT(execution_lease_uid) DO UPDATE SET
         cumulative_usage = excluded.cumulative_usage,
         last_revision_count = excluded.last_revision_count`).run(
      lease.executionLeaseUid,
      canonicalProtoBytes(TurnUsageSchema, finalLeaseCumulativeUsage),
      revisionCount);
  }
  return turnCumulative;
}
