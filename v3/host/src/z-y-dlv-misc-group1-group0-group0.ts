import {
  Database,
} from "bun:sqlite";
import {
  create,
  fromBinary,
  toBinary,
} from "@bufbuild/protobuf";
import type {
  DescMessage,
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  BudgetLimitKind,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  AgentSession,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentSessionSchema,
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
  StreamEndSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  SignedTurnUsageDelta,
  abs,
  decodeSequence,
  decodeStoredCanonical,
  dispatchAggregateChargeDigest,
  encodeSequence,
  encodeSignedMagnitude,
  providerAggregateAdjustmentDigest,
  requireMessage,
  requireText,
  requireUID,
  subtractCumulativeTurnUsage,
  timestamp,
  validateUsageAttributionForAccounting,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import {
  MAX_ASSIGNABLE_SEQUENCE,
  MAX_UINT64,
  SQLiteBlob,
} from "./durable-space-ledger.ts";

export function readLedgerEnvelopeAt(
  database: Database,
  spaceUid: string,
  sequence: bigint,
): EventEnvelope {
  const row = database.query(
    "SELECT envelope FROM space_ledger WHERE space_uid = ? AND seq = ?",
  ).get(spaceUid, encodeSequence(sequence)) as {
    envelope: SQLiteBlob;
  } | null;
  if (row === null) {
    throw new DurableLedgerInvariantError(
      "Work Dispatch conversation evidence is missing",
    );
  }
  return decodeStoredCanonical(
    EventEnvelopeSchema,
    row.envelope,
    "stored Work Dispatch conversation envelope is invalid",
  );
}

export function appendStreamEndInsideTransaction(
  database: Database,
  spaceUid: string,
  actorParticipantUid: string,
  emittedAt: Date,
  reason: string,
): EventEnvelope {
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
  const envelope = create(EventEnvelopeSchema, {
    stream: { scopeUid: spaceUid, kind: StreamKind.SPACE_LEDGER },
    seq: sequence,
    emittedAt: timestamp(emittedAt),
    participantUid: actorParticipantUid,
    event: {
      case: "end",
      value: create(StreamEndSchema, { reason }),
    },
  });
  database
    .query(
      "INSERT INTO space_ledger(space_uid, seq, envelope) VALUES (?, ?, ?)",
    )
    .run(
      spaceUid,
      encodeSequence(sequence),
      toBinary(EventEnvelopeSchema, envelope),
    );
  database
    .query("UPDATE stream_heads SET last_seq = ? WHERE space_uid = ?")
    .run(encodeSequence(sequence), spaceUid);
  return envelope;
}

export function insertEntity<Desc extends DescMessage>(
  database: Database,
  table: string,
  keyColumn: string,
  key: string,
  spaceUid: string,
  schema: Desc,
  message: MessageShape<Desc>,
): void {
  requireUID(key, keyColumn);
  database
    .query(
      `INSERT INTO ${table}(${keyColumn}, space_uid, message) VALUES (?, ?, ?)`,
    )
    .run(
      key,
      spaceUid,
      table === "asks"
        ? canonicalProtoBytes(schema, message)
        : toBinary(schema, message),
    );
}

export function updateEntity<Desc extends DescMessage>(
  database: Database,
  table: string,
  keyColumn: string,
  key: string,
  schema: Desc,
  message: MessageShape<Desc>,
): boolean {
  let attentionChanged = false;
  let priorAgentSession: AgentSession | undefined;
  if (table === "agent_sessions" && keyColumn === "agent_session_uid") {
    priorAgentSession = readRequired(database, 
      table,
      keyColumn,
      key,
      AgentSessionSchema,
    );
    const nextAgentSession = message as unknown as AgentSession;
    attentionChanged =
      priorAgentSession.state !== nextAgentSession.state ||
      priorAgentSession.providerSessionRef !==
        nextAgentSession.providerSessionRef ||
      priorAgentSession.terminalUid !== nextAgentSession.terminalUid;
  }
  const result = database
    .query(`UPDATE ${table} SET message = ? WHERE ${keyColumn} = ?`)
    .run(
      table === "asks"
        ? canonicalProtoBytes(schema, message)
        : toBinary(schema, message),
      key,
    );
  if (result.changes !== 1) {
    throw new DurableLedgerInvariantError(`${keyColumn} does not exist: ${key}`);
  }
  if (priorAgentSession !== undefined) {
    const nextAgentSession = message as unknown as AgentSession;
    if (priorAgentSession.state !== nextAgentSession.state) {
      const stateChangedAt = requireMessage(
        nextAgentSession.updatedAt,
        "AgentSession.updated_at",
      );
      const changed = database.query(
        `UPDATE agent_session_attention_states
         SET state = ?, state_changed_at = ?
         WHERE agent_session_uid = ? AND state = ?`,
      ).run(
        nextAgentSession.state,
        canonicalProtoBytes(TimestampSchema, stateChangedAt),
        key,
        priorAgentSession.state,
      );
      if (changed.changes !== 1) {
        throw new DurableLedgerInvariantError(
          "AgentSession Attention transition CAS lost",
        );
      }
    }
  }
  return attentionChanged;
}

export function readJoinedMessages<Desc extends DescMessage>(
  database: Database,
  sql: string,
  scope: string,
  schema: Desc,
): MessageShape<Desc>[] {
  const rows = database.query(sql).all(scope) as Array<{
    message: SQLiteBlob;
  }>;
  return rows.map(({ message }) => fromBinary(schema, message));
}

export function insertReconciledUsageAccountingEntryInsideTransaction(
  database: Database,
  attribution: UsageAttributionRevision,
  delta: SignedTurnUsageDelta,
): void {
  validateUsageAttributionForAccounting(attribution);
  const executionLeaseUid = requireText(
    attribution.executionLeaseUid,
    "provider reconciliation execution lease uid",
  );
  if (
    attribution.tokenSource !== UsageAccountingSource.PROVIDER_RECONCILED ||
    attribution.costSource !== UsageAccountingSource.PROVIDER_RECONCILED
  ) {
    throw new DurableLedgerInvariantError(
      "provider reconciliation attribution provenance is invalid",
    );
  }
  const basePricing = database.query(
    `SELECT pricing_basis_sha256
     FROM usage_accounting_entries
     WHERE turn_uid = ? AND revision_count = ?`,
  ).get(
    attribution.turnUid,
    attribution.usageRevisionCount - 1,
  ) as { pricing_basis_sha256: SQLiteBlob | null } | null;
  if (
    basePricing === null ||
    basePricing.pricing_basis_sha256 === null
  ) {
    throw new DurableLedgerInvariantError(
      "provider reconciliation lost its frozen currency binding",
    );
  }
  const state = database.query(
    "SELECT last_seq FROM usage_accounting_state WHERE singleton = 1",
  ).get() as { last_seq: SQLiteBlob } | null;
  if (state === null) {
    throw new DurableLedgerInvariantError("usage accounting state is missing");
  }
  const nextSequence = decodeSequence(state.last_seq) + 1n;
  if (nextSequence > MAX_ASSIGNABLE_SEQUENCE) {
    throw new DurableLedgerInvariantError(
      "usage accounting sequence overflowed",
    );
  }
  const changed = database.query(
    `UPDATE usage_accounting_state SET last_seq = ?
     WHERE singleton = 1 AND last_seq = ?`,
  ).run(encodeSequence(nextSequence), state.last_seq);
  if (changed.changes !== 1) {
    throw new DurableLedgerInvariantError(
      "usage accounting sequence CAS lost",
    );
  }
  database.query(
    `INSERT INTO usage_accounting_entries(
       turn_uid, revision_count, accounting_seq, execution_lease_uid,
       intelligence_lane,
       space_uid, thread_uid, participant_uid, dispatch_uid,
       autonomy_session_uid, provider_ref, model_ref,
       occurred_seconds, occurred_nanos, terminal, token_source,
       prompt_token_delta, completion_token_delta, cached_prompt_token_delta,
       cost_currency_ref, cost_delta_micros, cost_source,
       pricing_basis_sha256, prompt_token_delta_negative,
       completion_token_delta_negative, cached_prompt_token_delta_negative,
       cost_delta_negative
     ) VALUES (
       ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
       ?, ?, ?, ?
     )`,
  ).run(
    attribution.turnUid,
    attribution.usageRevisionCount,
    encodeSequence(nextSequence),
    executionLeaseUid,
    0,
    attribution.spaceUid,
    attribution.threadUid,
    attribution.participantUid,
    attribution.dispatchUid ?? null,
    attribution.autonomySessionUid ?? null,
    attribution.providerRef ?? null,
    attribution.modelRef ?? null,
    Number(attribution.occurredAt!.seconds),
    attribution.occurredAt!.nanos,
    1,
    UsageAccountingSource.PROVIDER_RECONCILED,
    encodeSequence(abs(delta.promptTokenCount)),
    encodeSequence(abs(delta.completionTokenCount)),
    encodeSequence(abs(delta.cachedPromptTokenCount)),
    delta.costCurrencyRef,
    encodeSequence(abs(delta.costAmountMicros)),
    UsageAccountingSource.PROVIDER_RECONCILED,
    basePricing.pricing_basis_sha256,
    Number(delta.promptTokenCount < 0n),
    Number(delta.completionTokenCount < 0n),
    Number(delta.cachedPromptTokenCount < 0n),
    Number(delta.costAmountMicros < 0n),
  );
}

export function applyProviderAggregateReconciliationInsideTransaction(
  database: Database,
  attribution: UsageAttributionRevision,
  delta: SignedTurnUsageDelta,
): void {
  const executionLeaseUid = requireText(
    attribution.executionLeaseUid,
    "provider reconciliation execution lease uid",
  );
  const rows = database.query(
    `SELECT binding.limit_kind, binding.dispatch_uid,
            binding.aggregate_reservation_sha256,
            binding.allocation_sha256, binding.binding_sha256,
            reservation.spent_amount, reservation.cost_currency_ref
     FROM execution_lease_aggregate_bindings AS binding
     JOIN dispatch_aggregate_reservations AS reservation
       ON reservation.dispatch_uid = binding.dispatch_uid
      AND reservation.limit_kind = binding.limit_kind
      AND reservation.reservation_sha256 =
        binding.aggregate_reservation_sha256
     WHERE binding.execution_lease_uid = ?
     ORDER BY binding.limit_kind`,
  ).all(executionLeaseUid) as Array<{
    limit_kind: number;
    dispatch_uid: string;
    aggregate_reservation_sha256: SQLiteBlob;
    allocation_sha256: SQLiteBlob;
    binding_sha256: SQLiteBlob;
    spent_amount: SQLiteBlob;
    cost_currency_ref: string | null;
  }>;
  const tokenDelta =
    delta.promptTokenCount + delta.completionTokenCount;
  for (const row of rows) {
    const limitKind = row.limit_kind as
      | BudgetLimitKind.TOKEN_COUNT
      | BudgetLimitKind.COST;
    const amountDelta = limitKind === BudgetLimitKind.TOKEN_COUNT
      ? tokenDelta
      : delta.costAmountMicros;
    if (
      limitKind === BudgetLimitKind.COST &&
      row.cost_currency_ref !== delta.costCurrencyRef
    ) {
      throw new DurableLedgerInvariantError(
        "provider aggregate reconciliation changed currency",
      );
    }
    const spent = decodeSequence(row.spent_amount);
    const nextSpent = spent + amountDelta;
    if (nextSpent < 0n || nextSpent > MAX_UINT64) {
      throw new DurableLedgerInvariantError(
        "provider aggregate reconciliation projection underflowed",
      );
    }
    const chargeSha256 = dispatchAggregateChargeDigest({
      attribution,
      limitKind,
      amountDelta: abs(amountDelta),
      leaseBindingSha256: row.binding_sha256,
    });
    database.query(
      `INSERT INTO dispatch_aggregate_charge_entries(
         dispatch_uid, limit_kind, turn_uid, revision_count,
         execution_lease_uid, aggregate_reservation_sha256,
         allocation_sha256, lease_binding_sha256, amount_delta,
         charge_sha256, amount_delta_negative
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.dispatch_uid,
      limitKind,
      attribution.turnUid,
      attribution.usageRevisionCount,
      executionLeaseUid,
      row.aggregate_reservation_sha256,
      row.allocation_sha256,
      row.binding_sha256,
      encodeSequence(abs(amountDelta)),
      chargeSha256,
      Number(amountDelta < 0n),
    );
    const adjustmentSha256 = providerAggregateAdjustmentDigest({
      attribution,
      limitKind,
      amountDelta,
      reservationSha256: row.aggregate_reservation_sha256,
      allocationSha256: row.allocation_sha256,
      bindingSha256: row.binding_sha256,
    });
    database.query(
      `INSERT INTO dispatch_aggregate_reconciliation_adjustments(
         dispatch_uid, limit_kind, turn_uid, revision_count,
         execution_lease_uid, aggregate_reservation_sha256,
         allocation_sha256, lease_binding_sha256, amount_delta,
         adjustment_sha256
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.dispatch_uid,
      limitKind,
      attribution.turnUid,
      attribution.usageRevisionCount,
      executionLeaseUid,
      row.aggregate_reservation_sha256,
      row.allocation_sha256,
      row.binding_sha256,
      encodeSignedMagnitude(amountDelta),
      adjustmentSha256,
    );
    database.query(
      `UPDATE dispatch_aggregate_reservations
       SET spent_amount = ?
       WHERE dispatch_uid = ? AND limit_kind = ?
         AND reservation_sha256 = ?`,
    ).run(
      encodeSequence(nextSpent),
      row.dispatch_uid,
      limitKind,
      row.aggregate_reservation_sha256,
    );
  }
}

export function insertUsageAccountingEntryInsideTransaction(
  database: Database,
  attribution: UsageAttributionRevision,
  includeIntelligenceLane = true,
): void {
  validateUsageAttributionForAccounting(attribution);
  const priorRow = attribution.usageRevisionCount === 1
    ? null
    : database.query(
      `SELECT message FROM usage_attribution_revisions
       WHERE turn_uid = ? AND revision_count = ?`,
    ).get(
      attribution.turnUid,
      attribution.usageRevisionCount - 1,
    ) as { message: SQLiteBlob } | null;
  if (
    (attribution.usageRevisionCount === 1) !== (priorRow === null)
  ) {
    throw new DurableLedgerInvariantError(
      "usage accounting revision history is noncontiguous",
    );
  }
  const previous = priorRow === null
    ? create(TurnUsageSchema)
    : decodeStoredCanonical(
      UsageAttributionRevisionSchema,
      priorRow.message,
      "stored prior UsageAttributionRevision is invalid",
    ).cumulativeUsage;
  if (previous === undefined || attribution.cumulativeUsage === undefined) {
    throw new DurableLedgerInvariantError(
      "usage accounting revision lost cumulative usage",
    );
  }
  const delta = subtractCumulativeTurnUsage(
    attribution.cumulativeUsage,
    previous,
  );
  const cost = attribution.cumulativeUsage.cost;
  const costDelta = delta.cost;
  const pricing = cost === undefined ? null : attribution.executionLeaseUid === undefined
    ? database.query(
      `SELECT pricing_currency_ref AS currency_ref, pricing_basis_sha256
       FROM intelligence_turn_executions WHERE turn_uid = ?`,
    ).get(attribution.turnUid) as { currency_ref: string; pricing_basis_sha256: SQLiteBlob } | null
    : database.query(
      `SELECT currency_ref, pricing_basis_sha256
       FROM execution_lease_pricing_bindings
       WHERE execution_lease_uid = ?`,
    ).get(attribution.executionLeaseUid!) as { currency_ref: string; pricing_basis_sha256: SQLiteBlob } | null;
  if (
    (cost === undefined) !== (costDelta === undefined) ||
    (cost !== undefined &&
      (
        pricing === null ||
        pricing.currency_ref !== cost.currencyRef ||
        costDelta!.currencyRef !== cost.currencyRef ||
        attribution.costSource !== UsageAccountingSource.HOST_ESTIMATED
      ))
  ) {
    throw new DurableLedgerInvariantError(
      "usage accounting cost lost its durable pricing binding",
    );
  }
  const state = database.query(
    `SELECT last_seq FROM usage_accounting_state WHERE singleton = 1`,
  ).get() as { last_seq: SQLiteBlob } | null;
  if (state === null) {
    throw new DurableLedgerInvariantError("usage accounting state is missing");
  }
  const nextSequence = decodeSequence(state.last_seq) + 1n;
  if (nextSequence > MAX_ASSIGNABLE_SEQUENCE) {
    throw new DurableLedgerInvariantError("usage accounting sequence overflowed");
  }
  const changed = database.query(
    `UPDATE usage_accounting_state SET last_seq = ?
     WHERE singleton = 1 AND last_seq = ?`,
  ).run(
    encodeSequence(nextSequence),
    state.last_seq,
  );
  if (changed.changes !== 1) {
    throw new DurableLedgerInvariantError("usage accounting sequence CAS lost");
  }
  const accountingColumns = includeIntelligenceLane
    ? "turn_uid, revision_count, accounting_seq, execution_lease_uid, intelligence_lane,"
    : "turn_uid, revision_count, accounting_seq, execution_lease_uid,";
  const accountingValues = includeIntelligenceLane
    ? "?, ?, ?, ?, ?,"
    : "?, ?, ?, ?,";
  const parameters: Array<string | number | bigint | Uint8Array | null> = [
    attribution.turnUid, attribution.usageRevisionCount, encodeSequence(nextSequence),
    attribution.executionLeaseUid ?? null,
    ...(includeIntelligenceLane ? [attribution.executionLeaseUid === undefined ? 1 : 0] : []),
    attribution.spaceUid, attribution.threadUid, attribution.participantUid,
    attribution.dispatchUid ?? null, attribution.autonomySessionUid ?? null,
    attribution.providerRef ?? null, attribution.modelRef ?? null,
    Number(attribution.occurredAt!.seconds), attribution.occurredAt!.nanos,
    attribution.terminal ? 1 : 0, attribution.tokenSource,
    encodeSequence(delta.promptTokenCount), encodeSequence(delta.completionTokenCount),
    encodeSequence(delta.cachedPromptTokenCount ?? 0n), cost?.currencyRef ?? null,
    costDelta === undefined ? null : encodeSequence(costDelta.amountMicros),
    attribution.costSource ?? null, pricing?.pricing_basis_sha256 ?? null,
  ];
  database.query(
    `INSERT INTO usage_accounting_entries(
       ${accountingColumns}
       space_uid, thread_uid, participant_uid, dispatch_uid,
       autonomy_session_uid, provider_ref, model_ref,
       occurred_seconds, occurred_nanos, terminal, token_source,
       prompt_token_delta, completion_token_delta, cached_prompt_token_delta,
       cost_currency_ref, cost_delta_micros, cost_source,
       pricing_basis_sha256
     ) VALUES (${accountingValues} ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)` ,
  ).run(...parameters);
}
