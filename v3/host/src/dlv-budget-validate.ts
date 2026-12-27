/**
 * Validator and projection helpers extracted from
 * DurableSpaceLedgerRepository (Task 4c).
 *
 * Each was a #private method whose only dependency was #database, with no reference
 * to any other class member. Converted to module-level functions of
 * (database, ...args) so sibling domain modules can call them; ECMAScript #private
 * members cannot cross module boundaries. Behaviour unchanged.
 */

import {
  Database,
} from "bun:sqlite";
import {
  create,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import {
  BudgetSchema,
  BudgetWindowKind,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  Budget,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  type ConcreteBudgetWindow,
} from "./host-budget-policy.ts";

import {
  BudgetMirrorRow,
  ExecutionLeaseBudgetAdmission,
  budgetMirrorMatches,
  budgetThresholdMarkerDigest,
  budgetWindowDigest,
  bytesEqual,
  decodeSequence,
  decodeStoredCanonical,
  requireMessage,
  rollingConcreteWindowAt,
  signedEntryValue,
  timestampFromScalar,
  validateStoredBudgetShape,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
export {
  validateBudgetChargeSetForAttributionInsideTransaction,
} from "./durable-budget-charge-validation.ts";

import {
  BUDGET_BINDING_LIFECYCLE_SCHEMA_V35_SHA256,
  BUDGET_SNAPSHOT_SCHEMA_V31_SHA256,
  BUDGET_THRESHOLD_SCHEMA_V34_SHA256,
  SQLiteBlob,
} from "./durable-space-ledger.ts";

export function validateExecutionLeaseBudgetBindingsInsideTransaction(
  database: Database,
  executionLeaseUid: string,
  turnUid: string,
  admission: ExecutionLeaseBudgetAdmission,
): void {
  const rows = database.query(
    `SELECT budget_uid, turn_uid, budget_revision_count, window_key,
            reservation_sha256
     FROM execution_lease_budget_bindings
     WHERE execution_lease_uid = ?
     ORDER BY budget_uid`,
  ).all(executionLeaseUid) as Array<{
    budget_uid: string;
    turn_uid: string;
    budget_revision_count: number;
    window_key: SQLiteBlob;
    reservation_sha256: SQLiteBlob;
  }>;
  if (rows.length !== admission.bindings.length) {
    throw new DurableLedgerInvariantError(
      "ExecutionLease Budget binding set is incomplete",
    );
  }
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const expected = admission.bindings[index]!;
    if (
      row.budget_uid !== expected.budgetUid ||
      row.turn_uid !== turnUid ||
      row.budget_revision_count !== expected.budgetRevisionCount ||
      !bytesEqual(row.window_key, expected.windowKey) ||
      !bytesEqual(row.reservation_sha256, expected.reservationSha256)
    ) {
      throw new DurableLedgerInvariantError(
        "ExecutionLease Budget binding set conflicts with admission",
      );
    }
  }
  const aggregateRows = database.query(
    `SELECT limit_kind, dispatch_uid, turn_uid,
            aggregate_reservation_sha256, allocation_sha256,
            binding_sha256
     FROM execution_lease_aggregate_bindings
     WHERE execution_lease_uid = ?
     ORDER BY limit_kind`,
  ).all(executionLeaseUid) as Array<{
    limit_kind: number;
    dispatch_uid: string;
    turn_uid: string;
    aggregate_reservation_sha256: SQLiteBlob;
    allocation_sha256: SQLiteBlob;
    binding_sha256: SQLiteBlob;
  }>;
  if (aggregateRows.length !== admission.aggregateBindings.length) {
    throw new DurableLedgerInvariantError(
      "ExecutionLease aggregate binding set is incomplete",
    );
  }
  for (let index = 0; index < aggregateRows.length; index += 1) {
    const row = aggregateRows[index]!;
    const expected = admission.aggregateBindings[index]!;
    if (
      row.limit_kind !== expected.limitKind ||
      row.dispatch_uid !== expected.dispatchUid ||
      row.turn_uid !== turnUid ||
      !bytesEqual(
        row.aggregate_reservation_sha256,
        expected.reservationSha256,
      ) ||
      !bytesEqual(row.allocation_sha256, expected.allocationSha256) ||
      !bytesEqual(row.binding_sha256, expected.bindingSha256)
    ) {
      throw new DurableLedgerInvariantError(
        "ExecutionLease aggregate binding set conflicts with admission",
      );
    }
  }
}

export function validateStoredBudgetMirrors(
  database: Database,
  budget: Budget): void {
  validateStoredBudgetShape(budget);
  const row = database.query(
    `SELECT container_kind, host_wide, space_uid, participant_uid,
            autonomy_session_uid, provider_ref, model_ref, window_kind,
            fixed_starts_at, fixed_ends_at, rolling_window_ms,
            maximum_token_count, cost_currency_ref, maximum_cost_micros,
            state, revision_count, created_seconds, created_nanos,
            updated_seconds, updated_nanos, archived_seconds, archived_nanos,
            created_by_principal_uid, updated_by_principal_uid
     FROM budgets WHERE budget_uid = ?`,
  ).get(budget.budgetUid) as BudgetMirrorRow | null;
  if (row === null || !budgetMirrorMatches(budget, row)) {
    throw new DurableLedgerInvariantError(
      "stored Budget mirrors are invalid",
    );
  }
  const revision = database.query(
    `SELECT message FROM budget_revisions
     WHERE budget_uid = ? AND revision_count = ?`,
  ).get(budget.budgetUid, budget.revisionCount) as {
    message: SQLiteBlob;
  } | null;
  if (
    revision === null ||
    !bytesEqual(
      revision.message,
      canonicalProtoBytes(BudgetSchema, budget),
    )
  ) {
    throw new DurableLedgerInvariantError(
      "stored Budget current revision is invalid",
    );
  }
  const history = database.query(
    `SELECT revision_count, change_seq, message
     FROM budget_revisions
     WHERE budget_uid = ?
     ORDER BY revision_count`,
  ).all(budget.budgetUid) as Array<{
    revision_count: number;
    change_seq: SQLiteBlob;
    message: SQLiteBlob;
  }>;
  let previousChange = -1n;
  if (history.length !== budget.revisionCount) {
    throw new DurableLedgerInvariantError(
      "stored Budget revision history is noncontiguous",
    );
  }
  for (let index = 0; index < history.length; index += 1) {
    const row = history[index]!;
    const historical = decodeStoredCanonical(
      BudgetSchema,
      row.message,
      "stored Budget historical revision is invalid",
    );
    const change = decodeSequence(row.change_seq);
    if (
      row.revision_count !== index + 1 ||
      historical.budgetUid !== budget.budgetUid ||
      historical.revisionCount !== row.revision_count ||
      change <= previousChange
    ) {
      throw new DurableLedgerInvariantError(
        "stored Budget revision history is noncontiguous",
      );
    }
    previousChange = change;
  }
}

export function validateBudgetRevisionProjectionInsideTransaction(
  database: Database,
): void {
  const rows = database.query(
    `SELECT revision.budget_uid, revision.revision_count,
            revision.message, projection.container_kind,
            projection.space_uid, projection.state,
            projection.created_seconds, projection.created_nanos
     FROM budget_revisions AS revision
     LEFT JOIN budget_revision_projection AS projection
       ON projection.budget_uid = revision.budget_uid
      AND projection.revision_count = revision.revision_count
     ORDER BY revision.budget_uid, revision.revision_count`,
  ).all() as Array<{
    budget_uid: string;
    revision_count: number;
    message: SQLiteBlob;
    container_kind: number | null;
    space_uid: string | null;
    state: number | null;
    created_seconds: number | bigint | null;
    created_nanos: number | null;
  }>;
  for (const row of rows) {
    const budget = decodeStoredCanonical(
      BudgetSchema,
      row.message,
      "stored Budget revision projection source is invalid",
    );
    validateStoredBudgetShape(budget);
    const scope = requireMessage(budget.scope, "Budget.scope");
    const createdAt = requireMessage(
      budget.createdAt,
      "Budget.created_at",
    );
    if (
      budget.budgetUid !== row.budget_uid ||
      budget.revisionCount !== row.revision_count ||
      row.container_kind !==
        (scope.container.case === "hostWide" ? 1 : 2) ||
      row.space_uid !==
        (scope.container.case === "spaceUid"
          ? scope.container.value
          : null) ||
      row.state !== budget.state ||
      BigInt(row.created_seconds ?? -1) !== createdAt.seconds ||
      row.created_nanos !== createdAt.nanos
    ) {
      throw new DurableLedgerInvariantError(
        "stored Budget revision projection is invalid",
      );
    }
  }
}

export function validateBudgetSnapshotSequencesInsideTransaction(
  database: Database,
): void {
  const state = database.query(
    `SELECT last_change_seq FROM budget_accounting_state
     WHERE singleton = 1`,
  ).get() as { last_change_seq: SQLiteBlob } | null;
  const marker = database.query(
    `SELECT schema_sha256, minimum_snapshot_seq
     FROM budget_snapshot_schema_state WHERE singleton = 1`,
  ).get() as {
    schema_sha256: SQLiteBlob;
    minimum_snapshot_seq: SQLiteBlob;
  } | null;
  if (
    state === null ||
    marker === null ||
    !bytesEqual(
      marker.schema_sha256,
      BUDGET_SNAPSHOT_SCHEMA_V31_SHA256,
    ) ||
    decodeSequence(marker.minimum_snapshot_seq) >
      decodeSequence(state.last_change_seq)
  ) {
    throw new DurableLedgerInvariantError(
      "Budget snapshot sequence state is invalid",
    );
  }
  const invalidReservations = (
    database.query(
      `SELECT COUNT(*) AS count
       FROM budget_reservations
       WHERE created_change_seq IS NULL
         OR created_change_seq > ?
         OR (released_at IS NULL) != (released_change_seq IS NULL)
         OR (
           released_change_seq IS NOT NULL AND
           (
             released_change_seq < created_change_seq OR
             released_change_seq > ?
           )
         )`,
    ).get(state.last_change_seq, state.last_change_seq) as {
      count: number;
    }
  ).count;
  const invalidCharges = (
    database.query(
      `SELECT COUNT(*) AS count
       FROM budget_charge_entries AS charge
       LEFT JOIN budget_reservations AS reservation
        ON reservation.budget_uid = charge.budget_uid AND reservation.turn_uid = charge.turn_uid AND reservation.budget_revision_count = charge.budget_revision_count AND reservation.window_key = charge.window_key
        AND reservation.reservation_sha256 = charge.reservation_sha256
       WHERE charge.change_seq IS NULL
         OR charge.change_seq > ?
         OR reservation.created_change_seq IS NULL
         OR charge.change_seq < reservation.created_change_seq
         OR (
           reservation.released_change_seq IS NOT NULL AND
           charge.change_seq > reservation.released_change_seq AND
           NOT EXISTS (
             SELECT 1 FROM provider_usage_reconciliations AS reconciliation
             WHERE reconciliation.turn_uid = charge.turn_uid
               AND reconciliation.revision_count = charge.revision_count
           )
         )`,
    ).get(state.last_change_seq) as { count: number }
  ).count;
  if (invalidReservations !== 0 || invalidCharges !== 0) {
    throw new DurableLedgerInvariantError(
      "Budget snapshot lifecycle sequences are invalid",
    );
  }
}

export function validateBudgetThresholdMarkersInsideTransaction(
  database: Database,
): void {
  const state = database.query(
    `SELECT schema_sha256, minimum_change_seq
     FROM budget_threshold_schema_state WHERE singleton = 1`,
  ).get() as {
    schema_sha256: SQLiteBlob;
    minimum_change_seq: SQLiteBlob;
  } | null;
  if (
    state === null ||
    !bytesEqual(
      state.schema_sha256,
      BUDGET_THRESHOLD_SCHEMA_V34_SHA256,
    )
  ) {
    throw new DurableLedgerInvariantError(
      "Budget threshold marker schema state is invalid",
    );
  }
  decodeSequence(state.minimum_change_seq);
  const requiredObjects = database.query(
    `SELECT name FROM sqlite_master
     WHERE type IN ('index', 'trigger') AND name IN (
       'budget_threshold_markers_first_charge',
       'budget_threshold_marker_update',
       'budget_threshold_marker_delete'
     )`,
  ).all() as Array<{ name: string }>;
  if (new Set(requiredObjects.map(({ name }) => name)).size !== 3) {
    throw new DurableLedgerInvariantError(
      "Budget threshold marker protections are incomplete",
    );
  }
  const rows = database.query(
    `SELECT marker.*, revision.message AS budget_message,
            charge.window_key AS charge_window_key,
            charge.occurred_seconds, charge.occurred_nanos,
            charge.cost_delta_micros, ledger.envelope
     FROM budget_threshold_markers AS marker
     JOIN budget_revisions AS revision
       ON revision.budget_uid = marker.budget_uid
      AND revision.revision_count = marker.policy_revision_count
     JOIN budget_charge_entries AS charge
       ON charge.budget_uid = marker.budget_uid
      AND charge.turn_uid = marker.first_turn_uid
      AND charge.revision_count = marker.first_revision_count
     JOIN space_ledger AS ledger
       ON ledger.space_uid = marker.space_uid
      AND ledger.seq = marker.ledger_seq
     ORDER BY marker.budget_uid, marker.window_key,
              marker.threshold_percent`,
  ).all() as Array<{
    budget_uid: string;
    window_key: SQLiteBlob;
    threshold_percent: number;
    policy_revision_count: number;
    window_kind: number;
    window_starts_seconds: number | null;
    window_starts_nanos: number | null;
    window_ends_seconds: number | null;
    window_ends_nanos: number | null;
    first_turn_uid: string;
    first_revision_count: number;
    space_uid: string;
    ledger_seq: SQLiteBlob;
    prior_spent_cost_micros: SQLiteBlob;
    crossing_spent_cost_micros: SQLiteBlob;
    limit_cost_micros: SQLiteBlob;
    values_redacted: number;
    marker_sha256: SQLiteBlob;
    budget_message: SQLiteBlob;
    charge_window_key: SQLiteBlob;
    occurred_seconds: number;
    occurred_nanos: number;
    cost_delta_micros: SQLiteBlob | null;
    envelope: SQLiteBlob;
  }>;
  for (const row of rows) {
    const budget = decodeStoredCanonical(
      BudgetSchema,
      row.budget_message,
      "stored threshold Budget revision is invalid",
    );
    const caps = requireMessage(budget.caps, "threshold Budget.caps");
    const maximumCost = requireMessage(
      caps.maximumCost,
      "threshold Budget maximum_cost",
    );
    const window: ConcreteBudgetWindow = {
      kind: row.window_kind as BudgetWindowKind,
      ...(row.window_starts_seconds === null
        ? {}
        : {
          startsAt: timestampFromScalar(
            BigInt(row.window_starts_seconds) * 1_000_000_000n +
              BigInt(row.window_starts_nanos!),
            "threshold window starts_at",
          ),
          endsAt: timestampFromScalar(
            BigInt(row.window_ends_seconds!) * 1_000_000_000n +
              BigInt(row.window_ends_nanos!),
            "threshold window ends_at",
          ),
        }),
    };
    const occurredAt = create(TimestampSchema, {
      seconds: BigInt(row.occurred_seconds),
      nanos: row.occurred_nanos,
    });
    const expectedWindow = window.kind === BudgetWindowKind.ROLLING
      ? rollingConcreteWindowAt(budget, occurredAt)
      : window;
    const priorSpent = decodeSequence(row.prior_spent_cost_micros);
    const crossingSpent = decodeSequence(
      row.crossing_spent_cost_micros,
    );
    const limit = decodeSequence(row.limit_cost_micros);
    const costDelta = row.cost_delta_micros === null
      ? undefined
      : decodeSequence(row.cost_delta_micros);
    const hostWide = budget.scope?.container.case === "hostWide";
    const envelope = decodeStoredCanonical(
      EventEnvelopeSchema,
      row.envelope,
      "stored Budget threshold envelope is invalid",
    );
    const event = envelope.event.case === "ledger" &&
        envelope.event.value.event.case === "budgetThresholdReached"
      ? envelope.event.value.event.value
      : undefined;
    if (
      budget.budgetUid !== row.budget_uid ||
      budget.revisionCount !== row.policy_revision_count ||
      !budget.warningThresholdPercents.includes(row.threshold_percent) ||
      !bytesEqual(budgetWindowDigest(window), row.window_key) ||
      !bytesEqual(
        budgetWindowDigest(expectedWindow),
        row.window_key,
      ) ||
      (
        window.kind !== BudgetWindowKind.ROLLING &&
        !bytesEqual(row.charge_window_key, row.window_key)
      ) ||
      costDelta === undefined ||
      crossingSpent !== priorSpent + costDelta ||
      limit !== maximumCost.amountMicros ||
      priorSpent * 100n >= limit * BigInt(row.threshold_percent) ||
      crossingSpent * 100n < limit * BigInt(row.threshold_percent) ||
      hostWide !== (row.values_redacted === 1) ||
      event === undefined ||
      envelope.seq !== decodeSequence(row.ledger_seq) ||
      event.budgetUid !== row.budget_uid ||
      event.spaceUid !== row.space_uid ||
      event.thresholdPercent !== row.threshold_percent ||
      event.valuesRedacted !== hostWide ||
      (hostWide
        ? event.spent !== undefined || event.limit !== undefined
        : event.spent?.currencyRef !== maximumCost.currencyRef ||
          event.spent.amountMicros !== crossingSpent ||
          event.limit?.currencyRef !== maximumCost.currencyRef ||
          event.limit.amountMicros !== limit) ||
      !bytesEqual(
        budgetThresholdMarkerDigest({
          budgetUid: row.budget_uid,
          policyRevisionCount: row.policy_revision_count,
          window,
          windowKey: row.window_key,
          thresholdPercent: row.threshold_percent,
          firstTurnUid: row.first_turn_uid,
          firstRevisionCount: row.first_revision_count,
          spaceUid: row.space_uid,
          ledgerSeq: row.ledger_seq,
          priorSpentCostMicros: priorSpent,
          crossingSpentCostMicros: crossingSpent,
          limitCostMicros: limit,
          valuesRedacted: hostWide,
        }),
        row.marker_sha256,
      )
    ) {
      throw new DurableLedgerInvariantError(
        "stored Budget threshold marker is inconsistent",
      );
    }
  }
  const postFloorCharges = database.query(
    `SELECT budget_uid, window_key, occurred_seconds, occurred_nanos,
            cost_delta_micros, cost_delta_negative, change_seq
     FROM budget_charge_entries
     WHERE change_seq > ? AND cost_delta_micros IS NOT NULL
     ORDER BY change_seq, budget_uid, turn_uid, revision_count`,
  ).all(state.minimum_change_seq) as Array<{
    budget_uid: string;
    window_key: SQLiteBlob;
    occurred_seconds: number;
    occurred_nanos: number;
    cost_delta_micros: SQLiteBlob;
    cost_delta_negative: number;
    change_seq: SQLiteBlob;
  }>;
  for (const charge of postFloorCharges) {
    if (charge.cost_delta_negative !== 0) continue;
    const revision = database.query(
      `SELECT revision_count, message
       FROM budget_revisions
       WHERE budget_uid = ? AND change_seq <= ?
       ORDER BY change_seq DESC LIMIT 1`,
    ).get(charge.budget_uid, charge.change_seq) as {
      revision_count: number;
      message: SQLiteBlob;
    } | null;
    if (revision === null) {
      throw new DurableLedgerInvariantError(
        "Budget threshold charge lost its active policy revision",
      );
    }
    const budget = decodeStoredCanonical(
      BudgetSchema,
      revision.message,
      "stored active threshold Budget revision is invalid",
    );
    const maximumCost = requireMessage(
      requireMessage(budget.caps, "threshold Budget.caps").maximumCost,
      "threshold Budget maximum_cost",
    );
    const occurredAt = create(TimestampSchema, {
      seconds: BigInt(charge.occurred_seconds),
      nanos: charge.occurred_nanos,
    });
    const rolling = budget.window?.kind === BudgetWindowKind.ROLLING;
    const occurrenceWindow = rolling
      ? rollingConcreteWindowAt(budget, occurredAt)
      : undefined;
    const occurrenceKey = occurrenceWindow === undefined
      ? charge.window_key
      : budgetWindowDigest(occurrenceWindow);
    const priorRows = (rolling
      ? database.query(
        `SELECT cost_delta_micros, cost_delta_negative
         FROM budget_charge_entries
         WHERE budget_uid = ? AND change_seq < ?
           AND (
             occurred_seconds > ? OR
             (occurred_seconds = ? AND occurred_nanos > ?)
           )
           AND (
             occurred_seconds < ? OR
             (occurred_seconds = ? AND occurred_nanos <= ?)
           )`,
      ).all(
        charge.budget_uid,
        charge.change_seq,
        Number(occurrenceWindow!.startsAt!.seconds),
        Number(occurrenceWindow!.startsAt!.seconds),
        occurrenceWindow!.startsAt!.nanos,
        Number(occurrenceWindow!.endsAt!.seconds),
        Number(occurrenceWindow!.endsAt!.seconds),
        occurrenceWindow!.endsAt!.nanos,
      )
      : database.query(
        `SELECT cost_delta_micros, cost_delta_negative
         FROM budget_charge_entries
         WHERE budget_uid = ? AND window_key = ? AND change_seq < ?`,
      ).all(
        charge.budget_uid,
        charge.window_key,
        charge.change_seq,
      )) as Array<{
        cost_delta_micros: SQLiteBlob | null;
        cost_delta_negative: number;
      }>;
    const priorSpent = priorRows.reduce(
      (sum, prior) =>
        sum +
        (prior.cost_delta_micros === null
          ? 0n
          : signedEntryValue(
            prior.cost_delta_micros,
            prior.cost_delta_negative,
          )),
      0n,
    );
    const crossingSpent =
      priorSpent + decodeSequence(charge.cost_delta_micros);
    for (const threshold of budget.warningThresholdPercents) {
      if (
        priorSpent * 100n <
            maximumCost.amountMicros * BigInt(threshold) &&
        crossingSpent * 100n >=
            maximumCost.amountMicros * BigInt(threshold) &&
        database.query(
          `SELECT 1 FROM budget_threshold_markers
           WHERE budget_uid = ? AND window_key = ?
             AND threshold_percent = ?`,
        ).get(charge.budget_uid, occurrenceKey, threshold) === null
      ) {
        throw new DurableLedgerInvariantError(
          "Budget threshold crossing lost its durable marker",
        );
      }
    }
  }
}

export function validateBudgetBindingLifecycleInsideTransaction(
  database: Database,
): void {
  const state = database.query(
    `SELECT schema_sha256, minimum_change_seq
     FROM budget_binding_lifecycle_schema_state
     WHERE singleton = 1`,
  ).get() as {
    schema_sha256: SQLiteBlob;
    minimum_change_seq: SQLiteBlob;
  } | null;
  const accounting = database.query(
    `SELECT last_change_seq FROM budget_accounting_state
     WHERE singleton = 1`,
  ).get() as { last_change_seq: SQLiteBlob } | null;
  if (
    state === null ||
    accounting === null ||
    !bytesEqual(
      state.schema_sha256,
      BUDGET_BINDING_LIFECYCLE_SCHEMA_V35_SHA256,
    ) ||
    decodeSequence(state.minimum_change_seq) >
      decodeSequence(accounting.last_change_seq)
  ) {
    throw new DurableLedgerInvariantError(
      "Budget binding lifecycle schema state is invalid",
    );
  }
  const invalid = database.query(
    `SELECT 1
     FROM execution_lease_budget_bindings AS binding
     LEFT JOIN execution_lease_budget_binding_lifecycle AS lifecycle
       ON lifecycle.execution_lease_uid = binding.execution_lease_uid
      AND lifecycle.budget_uid = binding.budget_uid
      AND lifecycle.turn_uid = binding.turn_uid
      AND lifecycle.budget_revision_count = binding.budget_revision_count
      AND lifecycle.window_key = binding.window_key
      AND lifecycle.reservation_sha256 = binding.reservation_sha256
     JOIN budget_reservations AS reservation
       ON reservation.budget_uid = binding.budget_uid
      AND reservation.turn_uid = binding.turn_uid
      AND reservation.budget_revision_count =
           binding.budget_revision_count
      AND reservation.window_key = binding.window_key
      AND reservation.reservation_sha256 = binding.reservation_sha256
     WHERE lifecycle.execution_lease_uid IS NULL
        OR lifecycle.created_change_seq > ?
        OR lifecycle.created_change_seq < reservation.created_change_seq
     LIMIT 1`,
  ).get(accounting.last_change_seq);
  if (invalid !== null) {
    throw new DurableLedgerInvariantError(
      "Budget binding lifecycle population is invalid",
    );
  }
}
