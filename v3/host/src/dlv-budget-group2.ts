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
import type {
  DescMessage,
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  createHash,
} from "node:crypto";

import type {
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";

import {
  BudgetSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  Budget,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  ExecutionLeaseBudgetBinding,
  decodeSequence,
  encodeSequence,
  requireMessage,
  validateStoredBudgetShape,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";

import {
  MAX_ASSIGNABLE_SEQUENCE,
  SQLiteBlob,
} from "./durable-space-ledger.ts";

export function readExecutionLeaseBudgetBindingIdentitySetInsideTransaction(
  database: Database,
  executionLeaseUid: string,
): ExecutionLeaseBudgetBinding[] {
  return (database.query(
    `SELECT budget_uid, budget_revision_count, window_key,
            reservation_sha256
     FROM execution_lease_budget_bindings
     WHERE execution_lease_uid = ?
     ORDER BY budget_uid`,
  ).all(executionLeaseUid) as Array<{
    budget_uid: string;
    budget_revision_count: number;
    window_key: SQLiteBlob;
    reservation_sha256: SQLiteBlob;
  }>).map((row) => ({
    budgetUid: row.budget_uid,
    budgetRevisionCount: row.budget_revision_count,
    windowKey: Uint8Array.from(row.window_key),
    reservationSha256: Uint8Array.from(row.reservation_sha256),
  }));
}

export function insertBudgetRequestJournalInsideTransaction<Desc extends DescMessage>(
  database: Database,
  principalUid: string,
  method: string,
  idempotencyKey: string,
  requestBytes: Uint8Array,
  responseSchema: Desc,
  response: MessageShape<Desc>,
  budgetUid: string,
  revisionCount: number,
  changeSeq: Uint8Array,
): void {
  database.query(
    `INSERT INTO budget_request_journal(
       principal_uid, method, idempotency_key, request_sha256, request,
       response_type, response_sha256, response, budget_uid, revision_count,
       change_seq
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    principalUid,
    method,
    idempotencyKey,
    createHash("sha256").update(requestBytes).digest(),
    requestBytes,
    responseSchema.typeName,
    createHash("sha256")
      .update(canonicalProtoBytes(responseSchema, response))
      .digest(),
    canonicalProtoBytes(responseSchema, response),
    budgetUid,
    revisionCount,
    changeSeq,
  );
}

export function nextBudgetChangeSequenceInsideTransaction(
  database: Database,
): Uint8Array {
  const row = database.query(
    "SELECT last_change_seq FROM budget_accounting_state WHERE singleton = 1",
  ).get() as { last_change_seq: SQLiteBlob } | null;
  if (row === null) {
    throw new DurableLedgerInvariantError(
      "Budget accounting state is missing",
    );
  }
  const current = decodeSequence(row.last_change_seq);
  if (current >= MAX_ASSIGNABLE_SEQUENCE) {
    throw new DurableLedgerInvariantError(
      "Budget change sequence is exhausted",
    );
  }
  const next = encodeSequence(current + 1n);
  const changed = database.query(
    `UPDATE budget_accounting_state SET last_change_seq = ?
     WHERE singleton = 1 AND last_change_seq = ?`,
  ).run(next, row.last_change_seq);
  if (changed.changes !== 1) {
    throw new DurableLedgerInvariantError(
      "Budget change sequence CAS lost",
    );
  }
  return next;
}

export function insertBudgetRevisionInsideTransaction(
  database: Database,
  budget: Budget,
  changeSeq: Uint8Array,
): void {
  validateStoredBudgetShape(budget);
  const scope = requireMessage(budget.scope, "Budget.scope");
  const window = requireMessage(budget.window, "Budget.window");
  const caps = requireMessage(budget.caps, "Budget.caps");
  const createdAt = requireMessage(budget.createdAt, "Budget.created_at");
  const updatedAt = requireMessage(budget.updatedAt, "Budget.updated_at");
  const archivedAt = budget.archivedAt;
  const containerKind = scope.container.case === "hostWide" ? 1 : 2;
  const hostWide = scope.container.case === "hostWide" ? 1 : null;
  const spaceUid = scope.container.case === "spaceUid"
    ? scope.container.value
    : null;
  const message = canonicalProtoBytes(BudgetSchema, budget);
  database.query(
    `INSERT INTO budgets(
       budget_uid, message, container_kind, host_wide, space_uid,
       participant_uid, autonomy_session_uid, provider_ref, model_ref,
       window_kind, fixed_starts_at, fixed_ends_at, rolling_window_ms,
       maximum_token_count, cost_currency_ref, maximum_cost_micros,
       state, revision_count, created_seconds, created_nanos,
       updated_seconds, updated_nanos, archived_seconds, archived_nanos,
       created_by_principal_uid, updated_by_principal_uid
     ) VALUES (
       ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
       ?, ?, ?, ?, ?
     )
     ON CONFLICT(budget_uid) DO UPDATE SET
       message = excluded.message,
       container_kind = excluded.container_kind,
       host_wide = excluded.host_wide,
       space_uid = excluded.space_uid,
       participant_uid = excluded.participant_uid,
       autonomy_session_uid = excluded.autonomy_session_uid,
       provider_ref = excluded.provider_ref,
       model_ref = excluded.model_ref,
       window_kind = excluded.window_kind,
       fixed_starts_at = excluded.fixed_starts_at,
       fixed_ends_at = excluded.fixed_ends_at,
       rolling_window_ms = excluded.rolling_window_ms,
       maximum_token_count = excluded.maximum_token_count,
       cost_currency_ref = excluded.cost_currency_ref,
       maximum_cost_micros = excluded.maximum_cost_micros,
       state = excluded.state,
       revision_count = excluded.revision_count,
       updated_seconds = excluded.updated_seconds,
       updated_nanos = excluded.updated_nanos,
       archived_seconds = excluded.archived_seconds,
       archived_nanos = excluded.archived_nanos,
       updated_by_principal_uid = excluded.updated_by_principal_uid`,
  ).run(
    budget.budgetUid,
    message,
    containerKind,
    hostWide,
    spaceUid,
    scope.participantUid ?? null,
    scope.autonomySessionUid ?? null,
    scope.providerRef ?? null,
    scope.modelRef ?? null,
    window.kind,
    window.startsAt === undefined
      ? null
      : canonicalProtoBytes(TimestampSchema, window.startsAt),
    window.endsAt === undefined
      ? null
      : canonicalProtoBytes(TimestampSchema, window.endsAt),
    window.rollingWindowMs === undefined
      ? null
      : encodeSequence(window.rollingWindowMs),
    caps.maximumTokenCount === undefined
      ? null
      : encodeSequence(caps.maximumTokenCount),
    caps.maximumCost?.currencyRef ?? null,
    caps.maximumCost === undefined
      ? null
      : encodeSequence(caps.maximumCost.amountMicros),
    budget.state,
    budget.revisionCount,
    createdAt.seconds,
    createdAt.nanos,
    updatedAt.seconds,
    updatedAt.nanos,
    archivedAt?.seconds ?? null,
    archivedAt?.nanos ?? null,
    budget.createdByPrincipalUid,
    budget.updatedByPrincipalUid,
  );
  database.query(
    `INSERT INTO budget_revisions(
       budget_uid, revision_count, change_seq, message
     ) VALUES (?, ?, ?, ?)`,
  ).run(
    budget.budgetUid,
    budget.revisionCount,
    changeSeq,
    message,
  );
  database.query(
    `INSERT INTO budget_revision_projection(
       budget_uid, revision_count, container_kind, space_uid, state,
       created_seconds, created_nanos
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    budget.budgetUid,
    budget.revisionCount,
    containerKind,
    spaceUid,
    budget.state,
    createdAt.seconds,
    createdAt.nanos,
  );
}

export function executionLeaseHasBudgetInvalidation(
  database: Database,
  executionLeaseUid: string,
): boolean {
  return database.query(
    `SELECT 1 FROM execution_lease_budget_invalidations
     WHERE execution_lease_uid = ? LIMIT 1`,
  ).get(executionLeaseUid) !== null;
}

export function isPreconsumeBudgetReplacement(
  database: Database,
  lease: ExecutionLease): boolean {
  if (lease.predecessorExecutionLeaseUid === undefined) return false;
  const states = database.query(
    `SELECT DISTINCT prior_lease_state
     FROM execution_lease_budget_invalidations
     WHERE execution_lease_uid = ?
     ORDER BY prior_lease_state`,
  ).all(lease.predecessorExecutionLeaseUid) as Array<{
    prior_lease_state: number;
  }>;
  return states.length !== 0 &&
    states.every(({ prior_lease_state }) =>
      prior_lease_state === ExecutionLeaseState.ISSUED
    );
}
