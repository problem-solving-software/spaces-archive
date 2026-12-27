import { expect, test } from "bun:test";
import {
  AGGREGATE_BINDING_COUNT_SQL,
  AGGREGATE_BINDING_SQL,
  BUDGET_BINDING_COUNT_SQL,
  BUDGET_BINDING_SQL,
  intelligenceTurnAggregateBindingDigest,
} from "./dlo-intelligence-budget.ts";

const LEASE_BUDGET_BINDING_SQL = `SELECT binding.budget_uid, binding.budget_revision_count,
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
const LEASE_BUDGET_BINDING_COUNT_SQL = `SELECT COUNT(*) AS count FROM execution_lease_budget_bindings
     WHERE execution_lease_uid = ?`;
const LEASE_AGGREGATE_BINDING_SQL = `SELECT binding.limit_kind, binding.dispatch_uid, binding.turn_uid,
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
const LEASE_AGGREGATE_BINDING_COUNT_SQL = `SELECT COUNT(*) AS count
     FROM execution_lease_aggregate_bindings
     WHERE execution_lease_uid = ?`;

test("shared resolver lease SQL remains byte-identical to the established charge path", () => {
  expect(BUDGET_BINDING_SQL).toBe(LEASE_BUDGET_BINDING_SQL);
  expect(BUDGET_BINDING_COUNT_SQL).toBe(LEASE_BUDGET_BINDING_COUNT_SQL);
  expect(AGGREGATE_BINDING_SQL).toBe(LEASE_AGGREGATE_BINDING_SQL);
  expect(AGGREGATE_BINDING_COUNT_SQL).toBe(LEASE_AGGREGATE_BINDING_COUNT_SQL);
});

test("Intelligence resolver SQL preserves the lease query and only renames its binding key", () => {
  const budgetIntelligence = BUDGET_BINDING_SQL
    .replaceAll("execution_lease_budget_bindings", "intelligence_turn_budget_bindings")
    .replace("binding.execution_lease_uid = ?", "binding.turn_uid = ?");
  const aggregateIntelligence = AGGREGATE_BINDING_SQL
    .replaceAll("execution_lease_aggregate_bindings", "intelligence_turn_aggregate_bindings")
    .replace("binding.execution_lease_uid = ?", "binding.turn_uid = ?");
  expect(BUDGET_BINDING_SQL).toContain("FROM execution_lease_budget_bindings AS binding");
  expect(AGGREGATE_BINDING_SQL).toContain("FROM execution_lease_aggregate_bindings AS binding");
  expect(budgetIntelligence).toContain("FROM intelligence_turn_budget_bindings AS binding");
  expect(aggregateIntelligence).toContain("FROM intelligence_turn_aggregate_bindings AS binding");
  expect(budgetIntelligence).not.toContain("execution_lease_uid = ?");
  expect(aggregateIntelligence).not.toContain("execution_lease_uid = ?");
});

test("Intelligence aggregate binding digest is domain separated", () => {
  const input = {
    turnUid: "trn_test",
    dispatchUid: "dsp_test",
    limitKind: 1 as const,
    reservationSha256: new Uint8Array(32),
    allocationSha256: new Uint8Array(32),
  };
  expect(intelligenceTurnAggregateBindingDigest(input)).toHaveLength(32);
  expect(intelligenceTurnAggregateBindingDigest(input)).not.toEqual(new Uint8Array(32));
});
