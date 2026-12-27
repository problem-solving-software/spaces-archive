import {
  Database,
} from "bun:sqlite";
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
  AutonomyApproval,
  AutonomyApprovalVariant,
  Grant,
  SpaceLedgerEvent,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AutonomySessionSchema,
  AutonomySessionStartedSchema,
  AutonomyState,
  BudgetThresholdReachedSchema,
  DispatchSchema,
  GrantAuditEventSchema,
  GrantCreatedSchema,
  GrantDecision,
  GrantScopeSchema,
  GrantSchema,
  MonetaryAmountSchema,
  SpaceLedgerEventSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import {
  BudgetWindowKind,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  Budget,
  UsageAttributionRevision,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  type ConcreteBudgetWindow,
} from "./host-budget-policy.ts";
import {
  autonomyGrantScopeContains,
  autonomyGrantScopeKey,
  autonomySessionEffectiveDeadline,
  budgetThresholdMarkerDigest,
  budgetWindowDigest,
  compareUtf8,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  grantScopeKindCode,
  requireMessage,
  requireTypedUID,
  rollingConcreteWindowAt,
  sha256,
  timestamp,
  timestampDate,
  timestampScalar,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readOptional,
  requireLiveSpace,
  requireMutableSpace,
  requireParticipant,
} from "./durable-space-ledger-kernel.ts";
import {
  projectAskQueryVersionInsideTransaction,
  recordAskExpiryScheduleInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import {
  projectAskTemporalMembershipsInsideTransaction,
  projectBoundWorkDispatchStateInsideTransaction,
  projectBoundWorkDispatchTerminalInsideTransaction,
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
  DurableLedgerAppend,
} from "./durable-space-ledger.ts";
import {
  recordPendingAskInventoryWitnessInsideTransaction,
  requirePendingAskHostInventoryWitnessInsideTransaction,
  requirePendingAskInventoryWitnessInsideTransaction,
} from "./dlo-ask.ts";
import {
  appendGrantAuditInsideTransaction,
} from "./dlo-grant.ts";
import {
  applyProjection,
} from "./dlo-misc-apply.ts";

export function createAutonomyAuthorityInsideTransaction(
  database: Database,
  autonomyAuthorityUid: ((prefix: "aut" | "grt") => string) | undefined,
  autonomyHostUid: string | undefined,
  grantAuditEventMaxFrameBytes: number | undefined,
  input: {
  readonly ask: Ask;
  readonly approval: AutonomyApproval;
  readonly variant: AutonomyApprovalVariant;
  readonly principalUid: string;
  readonly answeringParticipantUid: string;
  readonly answeringClientUid: string;
  readonly authorizationMethodRef: string;
  readonly authorizationAssertionSha256: Uint8Array;
  readonly at: Date;
  readonly grantAuditEnvelopes: EventEnvelope[];
}): {
  readonly session: MessageShape<typeof AutonomySessionSchema>;
  readonly sessionStartedEnvelope: EventEnvelope;
} {
  const envelope = input.variant.envelope!;
  const expiresAt = input.variant.expiresAt!;
  const sessionUid = autonomyAuthorityUid!("aut");
  requireTypedUID(sessionUid, "aut", "autonomy_session_uid");
  const requirements = envelope.capabilityAllowances.flatMap((allowance) =>
    allowance.scopes.map((scope) => ({
      capability: allowance.capability,
      level: allowance.maximumLevel,
      scope: clone(GrantScopeSchema, scope),
      key: `${allowance.capability}\0${allowance.maximumLevel}\0${
        autonomyGrantScopeKey(scope)
      }`,
    }))
  ).sort((left, right) => compareUtf8(left.key, right.key));
  const existing = database.query(
    "SELECT message FROM grants ORDER BY grant_uid").all() as Array<{ message: SQLiteBlob }>;
  const candidates = existing.map((row) =>
    decodeStoredCanonical(
      GrantSchema,
      row.message,
      "stored Grant is invalid during autonomy approval")
  );
  const selected = new Map<string, {
    readonly grant: Grant;
    readonly sourceKind: 1 | 2;
    readonly sha256: Uint8Array;
  }>();
  const sessionExpiry = timestampScalar(
    expiresAt,
    "autonomy session expires_at");
  const nowNanos = BigInt(input.at.getTime()) * 1_000_000n;
  for (const requirement of requirements) {
    let grant = candidates.find((candidate) =>
      candidate.decision === GrantDecision.ALLOW &&
      candidate.capability === requirement.capability &&
      candidate.level >= requirement.level &&
      candidate.principalUid === input.approval.delegatePrincipalUid &&
      candidate.participantUid ===
        input.approval.delegateParticipantUid &&
      candidate.scope !== undefined &&
      autonomyGrantScopeContains(candidate.scope, requirement.scope) &&
      candidate.revokedAt === undefined &&
      candidate.createdAt !== undefined &&
      timestampScalar(candidate.createdAt, "Grant.created_at") <= nowNanos &&
      candidate.expiresAt !== undefined &&
      timestampScalar(candidate.expiresAt, "Grant.expires_at") >=
        sessionExpiry
    );
    if (grant === undefined) {
      const conflictingLiveGrant = candidates.find((candidate) =>
        candidate.decision === GrantDecision.ALLOW &&
        candidate.capability === requirement.capability &&
        candidate.principalUid === input.approval.delegatePrincipalUid &&
        candidate.participantUid ===
          input.approval.delegateParticipantUid &&
        candidate.scope !== undefined &&
        equals(
          GrantScopeSchema,
          candidate.scope,
          requirement.scope) &&
        candidate.revokedAt === undefined &&
        (
          candidate.expiresAt === undefined ||
          timestampScalar(candidate.expiresAt, "Grant.expires_at") >
            nowNanos
        )
      );
      if (conflictingLiveGrant !== undefined) {
        throw new DurableLedgerInvariantError(
          "autonomy approval cannot replace a live exact-natural-key Grant");
      }
      const grantUid = autonomyAuthorityUid!("grt");
      requireTypedUID(grantUid, "grt", "grant_uid");
      grant = create(GrantSchema, {
        grantUid,
        capability: requirement.capability,
        level: requirement.level,
        decision: GrantDecision.ALLOW,
        principalUid: input.approval.delegatePrincipalUid,
        participantUid: input.approval.delegateParticipantUid,
        scope: requirement.scope,
        expiresAt: clone(TimestampSchema, expiresAt),
        createdAt: timestamp(input.at),
        createdByPrincipalUid: input.principalUid,
        reason: `autonomy approval ${input.ask.askUid} ${sessionUid}`,
      });
      const grantBytes = canonicalProtoBytes(GrantSchema, grant);
      const grantSha256 = sha256(grantBytes);
      candidates.push(grant);
      selected.set(grant.grantUid, {
        grant,
        sourceKind: 2,
        sha256: grantSha256,
      });
    } else if (!selected.has(grant.grantUid)) {
      const grantBytes = canonicalProtoBytes(GrantSchema, grant);
      selected.set(grant.grantUid, {
        grant,
        sourceKind: 1,
        sha256: sha256(grantBytes),
      });
    }
  }
  const createdGrants = [...selected.values()]
    .filter((entry) => entry.sourceKind === 2)
    .sort((left, right) =>
      compareUtf8(left.grant.grantUid, right.grant.grantUid)
    );
  for (const entry of createdGrants) {
    const grantBytes = canonicalProtoBytes(GrantSchema, entry.grant);
    const audit = appendGrantAuditInsideTransaction(database, grantAuditEventMaxFrameBytes, 
      autonomyHostUid!,
      create(GrantAuditEventSchema, {
        kind: {
          case: "grantCreated",
          value: create(GrantCreatedSchema, { grant: entry.grant }),
        },
      }),
      input.principalUid,
      input.answeringParticipantUid,
      input.at);
    input.grantAuditEnvelopes.push(audit);
    const auditSeq = encodeSequence(audit.seq);
    const scope = requireMessage(
      entry.grant.scope,
      "autonomy-created Grant.scope");
    database.query(
      `INSERT INTO grants(
         grant_uid, message, message_sha256, created_audit_seq,
         capability, principal_uid, participant_uid,
         natural_participant_uid, scope_kind, scope_key,
         decision, level, expires_seconds, expires_nanos, revoked,
         current_audit_seq
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`).run(
      entry.grant.grantUid,
      grantBytes,
      entry.sha256,
      auditSeq,
      entry.grant.capability,
      entry.grant.principalUid,
      entry.grant.participantUid ?? null,
      entry.grant.participantUid ?? "",
      grantScopeKindCode(scope),
      canonicalProtoBytes(GrantScopeSchema, scope),
      entry.grant.decision,
      entry.grant.level,
      Number(expiresAt.seconds),
      expiresAt.nanos,
      auditSeq);
    database.query(
      `INSERT INTO grant_versions(
         grant_uid, valid_from_audit_seq, valid_to_audit_seq,
         message, message_sha256
       ) VALUES (?, ?, NULL, ?, ?)`).run(
      entry.grant.grantUid,
      auditSeq,
      grantBytes,
      entry.sha256);
  }
  const grants = [...selected.values()].sort((left, right) =>
    compareUtf8(left.grant.grantUid, right.grant.grantUid)
  );
  if (grants.length === 0) {
    throw new DurableLedgerInvariantError(
      "autonomy approval created no Grant authority");
  }
  const createdAt = timestamp(input.at);
  const session = create(AutonomySessionSchema, {
    autonomySessionUid: sessionUid,
    authorizingPrincipalUid: input.principalUid,
    delegatePrincipalUid: input.approval.delegatePrincipalUid,
    delegateParticipantUid: input.approval.delegateParticipantUid,
    spaceUid: input.approval.spaceUid,
    ...(input.approval.threadUid === undefined
      ? {}
      : { threadUid: input.approval.threadUid }),
    mode: input.variant.mode,
    missionDigestSha256: input.approval.missionDigestSha256,
    missionSummary: input.approval.missionSummary,
    envelope,
    grantUids: grants.map((entry) => entry.grant.grantUid),
    state: AutonomyState.ACTIVE,
    createdAt,
    expiresAt,
    lastActivityAt: createdAt,
    answeringClientUid: input.answeringClientUid,
    authorizationMethodRef: input.authorizationMethodRef,
    authorizationAssertionSha256: input.authorizationAssertionSha256,
    ...(input.variant.approvedBudgetBinding === undefined
      ? {}
      : {
        approvedBudgetBinding: input.variant.approvedBudgetBinding,
      }),
  });
  const sessionBytes = canonicalProtoBytes(AutonomySessionSchema, session);
  const sessionSha256 = sha256(sessionBytes);
  const sessionAudit = appendGrantAuditInsideTransaction(database, grantAuditEventMaxFrameBytes, 
    autonomyHostUid!,
    create(GrantAuditEventSchema, {
      kind: {
        case: "autonomySessionStarted",
        value: create(AutonomySessionStartedSchema, { session }),
      },
    }),
    input.principalUid,
    input.answeringParticipantUid,
    input.at);
  input.grantAuditEnvelopes.push(sessionAudit);
  database.query(
    `INSERT INTO autonomy_sessions(
       autonomy_session_uid, approval_ask_uid, space_uid,
       delegate_principal_uid, delegate_participant_uid, state,
       expires_seconds, expires_nanos, message, message_sha256,
       immutable_start_sha256, started_audit_seq, ended_audit_seq
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`).run(
    session.autonomySessionUid,
    input.ask.askUid,
    session.spaceUid,
    session.delegatePrincipalUid,
    session.delegateParticipantUid,
    session.state,
    Number(expiresAt.seconds),
    expiresAt.nanos,
    sessionBytes,
    sessionSha256,
    sessionSha256,
    encodeSequence(sessionAudit.seq));
  const effectiveDeadline = autonomySessionEffectiveDeadline(session);
  database.query(
    `INSERT INTO autonomy_session_liveness(
       autonomy_session_uid, state,
       last_activity_seconds, last_activity_nanos,
       effective_deadline_seconds, effective_deadline_nanos,
       ended_seconds, ended_nanos, ended_by_principal_uid,
       current_message, current_message_sha256, revision_count,
       ended_audit_seq, current_audit_seq
     ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, 1, NULL, ?)`).run(
    session.autonomySessionUid,
    session.state,
    Number(session.lastActivityAt!.seconds),
    session.lastActivityAt!.nanos,
    Number(effectiveDeadline.seconds),
    effectiveDeadline.nanos,
    sessionBytes,
    sessionSha256,
    encodeSequence(sessionAudit.seq));
  database.query(
    `INSERT INTO autonomy_session_versions(
       autonomy_session_uid, valid_from_audit_seq, valid_to_audit_seq,
       state, message, message_sha256
     ) VALUES (?, ?, NULL, ?, ?, ?)`).run(
    session.autonomySessionUid,
    encodeSequence(sessionAudit.seq),
    session.state,
    sessionBytes,
    sessionSha256);
  grants.forEach((entry, ordinal) => {
    database.query(
      `INSERT INTO autonomy_session_grants(
         autonomy_session_uid, ordinal, grant_uid, source_kind,
         approval_grant_sha256
       ) VALUES (?, ?, ?, ?, ?)`).run(
      session.autonomySessionUid,
      ordinal,
      entry.grant.grantUid,
      entry.sourceKind,
      entry.sha256);
  });
  return { session, sessionStartedEnvelope: sessionAudit };
}

export function appendInsideTransaction(
  database: Database,
  askStorageLimits: AskStorageLimits,
  boardEventMaxFrameBytes: number | undefined,
  clock: () => Date,
  spaceUid: string,
  append: DurableLedgerAppend,
  restorationTimestamp?: MessageShape<typeof TimestampSchema>): EventEnvelope {
  if (restorationTimestamp === undefined) requireMutableSpace(database, spaceUid);
  else requireLiveSpace(database, spaceUid);
  if (append.event.event.case === undefined) {
    throw new DurableLedgerInvariantError("SpaceLedgerEvent event must be set");
  }
  if (append.participantUid !== undefined) {
    requireParticipant(database, spaceUid, append.participantUid);
  }
  const headRow = database
    .query("SELECT last_seq FROM stream_heads WHERE space_uid = ?")
    .get(spaceUid) as { last_seq: SQLiteBlob } | null;
  if (headRow === null) {
    throw new DurableLedgerInvariantError(`Space does not exist: ${spaceUid}`);
  }
  const current = decodeSequence(headRow.last_seq);
  if (current >= MAX_ASSIGNABLE_SEQUENCE) {
    throw new DurableLedgerInvariantError("Space ledger sequence is exhausted");
  }
  const sequence = current + 1n;
  const durableEvent = clone(SpaceLedgerEventSchema, append.event);
  if (durableEvent.event.case === "askRaised") {
    const ask = requireMessage(
      durableEvent.event.value.ask,
      "AskRaisedEvent.ask");
    ask.raisedSeq = sequence;
  }
  const priorDispatch =
    durableEvent.event.case === "dispatchStatusChanged"
      ? readOptional(database, 
        "dispatches",
        "dispatch_uid",
        durableEvent.event.value.dispatchUid,
        DispatchSchema)
      : undefined;
  if (
    durableEvent.event.case === "askRaised" ||
    durableEvent.event.case === "askResolved"
  ) {
    requirePendingAskInventoryWitnessInsideTransaction(database, askStorageLimits, spaceUid);
    requirePendingAskHostInventoryWitnessInsideTransaction(database, askStorageLimits);
  }
  applyProjection(database, askStorageLimits, 
    spaceUid,
    durableEvent,
    sequence,
    append.participantUid,
    restorationTimestamp !== undefined);
  projectAskQueryVersionInsideTransaction(database, 
    spaceUid,
    durableEvent,
    sequence);
  projectAskTemporalMembershipsInsideTransaction(database, 
    spaceUid,
    durableEvent,
    sequence);
  const emittedAt = restorationTimestamp === undefined
    ? timestamp(append.emittedAt ?? clock())
    : clone(TimestampSchema, restorationTimestamp);
  const envelope = create(EventEnvelopeSchema, {
    stream: { scopeUid: spaceUid, kind: StreamKind.SPACE_LEDGER },
    seq: sequence,
    emittedAt,
    participantUid: append.participantUid,
    event: {
      case: "ledger",
      value: durableEvent,
    },
  });
  const envelopeBytes = canonicalProtoBytes(EventEnvelopeSchema, envelope);
  database
    .query(
      "INSERT INTO space_ledger(space_uid, seq, envelope) VALUES (?, ?, ?)")
    .run(spaceUid, encodeSequence(sequence), envelopeBytes);
  recordPendingAskInventoryWitnessInsideTransaction(database, askStorageLimits, 
    spaceUid,
    durableEvent,
    sequence);
  recordAskExpiryScheduleInsideTransaction(database, 
    spaceUid,
    durableEvent,
    sequence);
  database
    .query("UPDATE stream_heads SET last_seq = ? WHERE space_uid = ?")
    .run(encodeSequence(sequence), spaceUid);
  if (restorationTimestamp === undefined) {
    projectBoundWorkDispatchStateInsideTransaction(database, boardEventMaxFrameBytes, 
      durableEvent,
      envelope,
      sha256(envelopeBytes),
      false,
      priorDispatch);
    projectBoundWorkDispatchTerminalInsideTransaction(database, boardEventMaxFrameBytes, 
      durableEvent,
      envelope,
      sha256(envelopeBytes));
  }
  return envelope;
}

export function appendRestorationLedgerEvent(
  database: Database,
  askStorageLimits: AskStorageLimits,
  boardEventMaxFrameBytes: number | undefined,
  clock: () => Date,
  spaceUid: string,
  event: SpaceLedgerEvent,
  emittedAt: MessageShape<typeof TimestampSchema>): EventEnvelope {
  timestampScalar(emittedAt, "Bundle ledger event timestamp");
  return appendInsideTransaction(database, askStorageLimits, boardEventMaxFrameBytes, clock, spaceUid, { event }, emittedAt);
}

export function appendProviderReconciliationThresholdsInsideTransaction(
  database: Database,
  askStorageLimits: AskStorageLimits,
  boardEventMaxFrameBytes: number | undefined,
  clock: () => Date,
  attribution: UsageAttributionRevision,
  budget: Budget,
  windowKind: number,
  startsAtBytes: Uint8Array | null,
  endsAtBytes: Uint8Array | null,
  priorSpentCost: bigint,
  nextSpentCost: bigint,
  thresholdEnvelopes: EventEnvelope[]): void {
  const caps = requireMessage(budget.caps, "Budget.caps");
  if (caps.maximumCost === undefined) return;
  const window: ConcreteBudgetWindow = {
    kind: windowKind as BudgetWindowKind,
    ...(startsAtBytes === null
      ? {}
      : {
        startsAt: decodeStoredCanonical(
          TimestampSchema,
          startsAtBytes,
          "stored provider reconciliation window start is invalid"),
      }),
    ...(endsAtBytes === null
      ? {}
      : {
        endsAt: decodeStoredCanonical(
          TimestampSchema,
          endsAtBytes,
          "stored provider reconciliation window end is invalid"),
      }),
  };
  const thresholdWindow =
    budget.window?.kind === BudgetWindowKind.ROLLING
      ? rollingConcreteWindowAt(
        budget,
        requireMessage(
          attribution.occurredAt,
          "provider reconciliation occurred_at"))
      : window;
  const thresholdWindowKey = budgetWindowDigest(thresholdWindow);
  for (
    const threshold of [...budget.warningThresholdPercents].sort(
      (left, right) => left - right)
  ) {
    if (
      priorSpentCost * 100n >=
          caps.maximumCost.amountMicros * BigInt(threshold) ||
      nextSpentCost * 100n <
          caps.maximumCost.amountMicros * BigInt(threshold) ||
      database.query(
        `SELECT 1 FROM budget_threshold_markers
         WHERE budget_uid = ? AND window_key = ?
           AND threshold_percent = ?`).get(budget.budgetUid, thresholdWindowKey, threshold) !== null
    ) {
      continue;
    }
    const hostWide = budget.scope?.container.case === "hostWide";
    const envelope = appendInsideTransaction(database, askStorageLimits, boardEventMaxFrameBytes, clock, attribution.spaceUid, {
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "budgetThresholdReached",
          value: create(BudgetThresholdReachedSchema, {
            budgetUid: budget.budgetUid,
            spaceUid: attribution.spaceUid,
            thresholdPercent: threshold,
            ...(hostWide
              ? {}
              : {
                spent: create(MonetaryAmountSchema, {
                  currencyRef: caps.maximumCost.currencyRef,
                  amountMicros: nextSpentCost,
                }),
                limit: clone(
                  MonetaryAmountSchema,
                  caps.maximumCost),
              }),
            valuesRedacted: hostWide,
          }),
        },
      }),
      emittedAt: timestampDate(
        attribution.accountedAt,
        "provider reconciliation accounted_at"),
    });
    const markerSha256 = budgetThresholdMarkerDigest({
      budgetUid: budget.budgetUid,
      policyRevisionCount: budget.revisionCount,
      window: thresholdWindow,
      windowKey: thresholdWindowKey,
      thresholdPercent: threshold,
      firstTurnUid: attribution.turnUid,
      firstRevisionCount: attribution.usageRevisionCount,
      spaceUid: attribution.spaceUid,
      ledgerSeq: encodeSequence(envelope.seq),
      priorSpentCostMicros: priorSpentCost,
      crossingSpentCostMicros: nextSpentCost,
      limitCostMicros: caps.maximumCost.amountMicros,
      valuesRedacted: hostWide,
    });
    database.query(
      `INSERT INTO budget_threshold_markers(
         budget_uid, window_key, threshold_percent,
         policy_revision_count, window_kind,
         window_starts_seconds, window_starts_nanos,
         window_ends_seconds, window_ends_nanos,
         first_turn_uid, first_revision_count, space_uid,
         ledger_seq, prior_spent_cost_micros,
         crossing_spent_cost_micros, limit_cost_micros,
         values_redacted, marker_sha256
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      budget.budgetUid,
      thresholdWindowKey,
      threshold,
      budget.revisionCount,
      thresholdWindow.kind,
      thresholdWindow.startsAt === undefined
        ? null
        : Number(thresholdWindow.startsAt.seconds),
      thresholdWindow.startsAt?.nanos ?? null,
      thresholdWindow.endsAt === undefined
        ? null
        : Number(thresholdWindow.endsAt.seconds),
      thresholdWindow.endsAt?.nanos ?? null,
      attribution.turnUid,
      attribution.usageRevisionCount,
      attribution.spaceUid,
      encodeSequence(envelope.seq),
      encodeSequence(priorSpentCost),
      encodeSequence(nextSpentCost),
      encodeSequence(caps.maximumCost.amountMicros),
      hostWide ? 1 : 0,
      markerSha256);
    thresholdEnvelopes.push(envelope);
  }
}
