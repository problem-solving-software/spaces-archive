import { Database } from "bun:sqlite";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import {
  type ExecutionLeaseBudgetAdmission,
} from "./durable-space-ledger-support.ts";
import { intelligenceTurnAggregateBindingDigest } from "./dlo-intelligence-budget-admission.ts";

export { intelligenceTurnAggregateBindingDigest } from "./dlo-intelligence-budget-admission.ts";

export type ExecutionBindingKey =
  { readonly leaseUid: string } | { readonly intelligenceTurnUid: string };
export interface BudgetBindingRow {
  budget_uid: string;
  budget_revision_count: number;
  window_key: Uint8Array;
  reservation_sha256: Uint8Array;
  remaining_token_count: Uint8Array | null;
  remaining_cost_micros: Uint8Array | null;
  cost_currency_ref: string | null;
  spent_token_count: Uint8Array;
  reserved_token_count: Uint8Array;
  spent_cost_micros: Uint8Array | null;
  reserved_cost_micros: Uint8Array | null;
  window_kind: number;
  window_starts_at: Uint8Array | null;
  window_ends_at: Uint8Array | null;
  budget_message: Uint8Array;
  current_budget_message: Uint8Array;
  intelligence_lane: number;
}
export interface AggregateBindingRow {
  limit_kind: number;
  dispatch_uid: string;
  turn_uid: string;
  aggregate_reservation_sha256: Uint8Array;
  allocation_sha256: Uint8Array;
  binding_sha256: Uint8Array;
  cost_currency_ref: string | null;
  total_amount: Uint8Array;
  remaining_amount: Uint8Array;
  released_at: Uint8Array | null;
  maximum_amount: Uint8Array;
  spent_amount: Uint8Array;
  reserved_amount: Uint8Array;
  intelligence_lane: number;
}

export const BUDGET_BINDING_SQL = `SELECT binding.budget_uid, binding.budget_revision_count,
            binding.window_key, binding.reservation_sha256,
            reservation.remaining_token_count,
            reservation.remaining_cost_micros,
            reservation.cost_currency_ref,
            window.spent_token_count, window.reserved_token_count,
            window.spent_cost_micros, window.reserved_cost_micros,
            window.kind AS window_kind,
            window.starts_at AS window_starts_at,
            window.ends_at AS window_ends_at,
            revision.message AS budget_message,
            current.message AS current_budget_message
     FROM execution_lease_budget_bindings AS binding
     JOIN budget_reservations AS reservation
       ON reservation.budget_uid = binding.budget_uid
      AND reservation.turn_uid = binding.turn_uid
      AND reservation.budget_revision_count =
        binding.budget_revision_count
      AND reservation.window_key = binding.window_key
      AND reservation.reservation_sha256 = binding.reservation_sha256
      AND reservation.released_at IS NULL
     JOIN budget_windows AS window
       ON window.budget_uid = binding.budget_uid
      AND window.window_key = binding.window_key
     JOIN budget_revisions AS revision
       ON revision.budget_uid = binding.budget_uid
      AND revision.revision_count = binding.budget_revision_count
     JOIN budgets AS current
       ON current.budget_uid = binding.budget_uid
     WHERE binding.execution_lease_uid = ?
     ORDER BY binding.budget_uid`;
export const BUDGET_BINDING_COUNT_SQL = `SELECT COUNT(*) AS count FROM execution_lease_budget_bindings
     WHERE execution_lease_uid = ?`;
export const AGGREGATE_BINDING_SQL = `SELECT binding.limit_kind, binding.dispatch_uid, binding.turn_uid,
            binding.aggregate_reservation_sha256,
            binding.allocation_sha256,
            binding.binding_sha256,
            allocation.cost_currency_ref, allocation.total_amount,
            allocation.remaining_amount, allocation.released_at,
            reservation.maximum_amount, reservation.spent_amount,
            reservation.reserved_amount
     FROM execution_lease_aggregate_bindings AS binding
     JOIN dispatch_target_aggregate_allocations AS allocation
       ON allocation.dispatch_uid = binding.dispatch_uid
      AND allocation.turn_uid = binding.turn_uid
      AND allocation.limit_kind = binding.limit_kind
      AND allocation.aggregate_reservation_sha256 =
        binding.aggregate_reservation_sha256
      AND allocation.allocation_sha256 = binding.allocation_sha256
     JOIN dispatch_aggregate_reservations AS reservation
       ON reservation.dispatch_uid = binding.dispatch_uid
      AND reservation.limit_kind = binding.limit_kind
      AND reservation.reservation_sha256 =
        binding.aggregate_reservation_sha256
     WHERE binding.execution_lease_uid = ?
     ORDER BY binding.limit_kind`;
export const AGGREGATE_BINDING_COUNT_SQL = `SELECT COUNT(*) AS count
     FROM execution_lease_aggregate_bindings
     WHERE execution_lease_uid = ?`;

function keyParts(key: ExecutionBindingKey): {
  table: string;
  column: string;
  value: string;
} {
  return "leaseUid" in key
    ? {
        table: "execution_lease",
        column: "execution_lease_uid",
        value: key.leaseUid,
      }
    : {
        table: "intelligence_turn",
        column: "turn_uid",
        value: key.intelligenceTurnUid,
      };
}
function querySql(
  key: ExecutionBindingKey,
  sql: string,
  suffix: string,
): string {
  const laneSql = sql.startsWith("SELECT COUNT")
    ? sql
    : sql.replace(
        "SELECT ",
        `SELECT ${"leaseUid" in key ? 0 : 1} AS intelligence_lane, `,
      );
  return "leaseUid" in key
    ? laneSql
    : laneSql
        .replaceAll(`execution_lease_${suffix}`, `intelligence_turn_${suffix}`)
        .replace("binding.execution_lease_uid = ?", "binding.turn_uid = ?")
        .replace("WHERE execution_lease_uid = ?", "WHERE turn_uid = ?");
}
export function resolveBudgetBindingsForExecution(
  database: Database,
  key: ExecutionBindingKey,
): BudgetBindingRow[] {
  const p = keyParts(key);
  const rows = database
    .query(querySql(key, BUDGET_BINDING_SQL, "budget_bindings"))
    .all(p.value) as BudgetBindingRow[];
  const count = database
    .query(querySql(key, BUDGET_BINDING_COUNT_SQL, "budget_bindings"))
    .get(p.value) as { count: number };
  if (rows.length !== count.count)
    throw new DurableLedgerInvariantError(
      "leaseUid" in key
        ? "ExecutionLease Budget bindings lost their live reservation"
        : "Execution Budget bindings lost their live reservation",
    );
  return rows;
}
export function resolveAggregateBindingsForExecution(
  database: Database,
  key: ExecutionBindingKey,
): AggregateBindingRow[] {
  const p = keyParts(key);
  const rows = database
    .query(querySql(key, AGGREGATE_BINDING_SQL, "aggregate_bindings"))
    .all(p.value) as AggregateBindingRow[];
  const count = database
    .query(querySql(key, AGGREGATE_BINDING_COUNT_SQL, "aggregate_bindings"))
    .get(p.value) as { count: number };
  if (rows.length !== count.count)
    throw new DurableLedgerInvariantError(
      "leaseUid" in key
        ? "ExecutionLease aggregate bindings lost their live allocation"
        : "Execution aggregate bindings lost their live allocation",
    );
  return rows;
}
export function insertIntelligenceTurnBudgetBindingsInsideTransaction(
  database: Database,
  turnUid: string,
  admission: ExecutionLeaseBudgetAdmission,
): void {
  for (const binding of admission.bindings)
    database
      .query(
        "INSERT INTO intelligence_turn_budget_bindings(turn_uid, budget_uid, budget_revision_count, window_key, reservation_sha256) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        turnUid,
        binding.budgetUid,
        binding.budgetRevisionCount,
        binding.windowKey,
        binding.reservationSha256,
      );
  for (const binding of admission.aggregateBindings)
    database
      .query(
        `INSERT INTO intelligence_turn_aggregate_bindings(
           turn_uid, limit_kind, dispatch_uid, aggregate_reservation_sha256,
           allocation_sha256, binding_sha256) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        turnUid,
        binding.limitKind,
        binding.dispatchUid,
        binding.reservationSha256,
        binding.allocationSha256,
        intelligenceTurnAggregateBindingDigest({
          turnUid,
          dispatchUid: binding.dispatchUid,
          limitKind: binding.limitKind,
          reservationSha256: binding.reservationSha256,
          allocationSha256: binding.allocationSha256,
        }),
      );
}

export { admitIntelligenceTurnBudgetInsideTransaction } from "./dlo-intelligence-budget-admission.ts";
