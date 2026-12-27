import { Database } from "bun:sqlite";
import type {
  UsageAttributionRevision,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type { SQLiteBlob } from "./durable-host-security-utils.ts";
import {
  bytesEqual,
  decodeSequence,
} from "./durable-space-ledger-support.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";

interface BudgetChargeBindingValidationRow {
  readonly budget_uid: string;
  readonly turn_uid: string;
  readonly budget_revision_count: number;
  readonly window_key: SQLiteBlob;
  readonly reservation_sha256: SQLiteBlob;
  readonly cost_currency_ref: string | null;
}

interface BudgetChargeValidationRow {
  readonly budget_uid: string;
  readonly turn_uid: string;
  readonly budget_revision_count: number;
  readonly window_key: SQLiteBlob;
  readonly reservation_sha256: SQLiteBlob;
  readonly token_delta: SQLiteBlob;
  readonly cost_currency_ref: string | null;
  readonly cost_delta_micros: SQLiteBlob | null;
}

interface UsageAccountingValidationRow {
  readonly prompt_token_delta: SQLiteBlob;
  readonly completion_token_delta: SQLiteBlob;
  readonly cost_currency_ref: string | null;
  readonly cost_delta_micros: SQLiteBlob | null;
}

export function validateBudgetChargeSetForAttributionInsideTransaction(
  database: Database,
  attribution: UsageAttributionRevision,
): void {
  const bindings = database.query(
    `SELECT binding.budget_uid, binding.turn_uid,
            binding.budget_revision_count, binding.window_key,
            binding.reservation_sha256, reservation.cost_currency_ref
     FROM execution_lease_budget_bindings AS binding
     JOIN budget_reservations AS reservation
       ON reservation.budget_uid = binding.budget_uid
      AND reservation.turn_uid = binding.turn_uid
      AND reservation.budget_revision_count = binding.budget_revision_count
      AND reservation.window_key = binding.window_key
      AND reservation.reservation_sha256 = binding.reservation_sha256
     WHERE binding.execution_lease_uid = ?
     ORDER BY binding.budget_uid`,
  ).all(attribution.executionLeaseUid!) as BudgetChargeBindingValidationRow[];
  const charges = database.query(
    `SELECT budget_uid, turn_uid, budget_revision_count, window_key,
            reservation_sha256, token_delta, cost_currency_ref,
            cost_delta_micros
     FROM budget_charge_entries
     WHERE turn_uid = ? AND revision_count = ?
     ORDER BY budget_uid`,
  ).all(
    attribution.turnUid,
    attribution.usageRevisionCount,
  ) as BudgetChargeValidationRow[];
  const accounting = database.query(
    `SELECT prompt_token_delta, completion_token_delta,
            cost_currency_ref, cost_delta_micros
     FROM usage_accounting_entries
     WHERE turn_uid = ? AND revision_count = ?`,
  ).get(
    attribution.turnUid,
    attribution.usageRevisionCount,
  ) as UsageAccountingValidationRow | null;
  if (accounting === null || charges.length !== bindings.length) {
    throw new DurableLedgerInvariantError(
      "Budget charge set is incomplete for its usage attribution",
    );
  }
  const tokenDelta = decodeSequence(accounting.prompt_token_delta) +
    decodeSequence(accounting.completion_token_delta);
  for (let index = 0; index < bindings.length; index += 1) {
    const binding = bindings[index]!;
    const charge = charges[index]!;
    const expectedCostCurrency = binding.cost_currency_ref === null
      ? null
      : accounting.cost_currency_ref;
    const expectedCostDelta = binding.cost_currency_ref === null
      ? null
      : accounting.cost_delta_micros;
    if (
      charge.budget_uid !== binding.budget_uid ||
      charge.turn_uid !== binding.turn_uid ||
      charge.budget_revision_count !== binding.budget_revision_count ||
      !bytesEqual(charge.window_key, binding.window_key) ||
      !bytesEqual(charge.reservation_sha256, binding.reservation_sha256) ||
      decodeSequence(charge.token_delta) !== tokenDelta ||
      (binding.cost_currency_ref !== null &&
        binding.cost_currency_ref !== accounting.cost_currency_ref) ||
      charge.cost_currency_ref !== expectedCostCurrency ||
      (charge.cost_delta_micros === null) !== (expectedCostDelta === null) ||
      (charge.cost_delta_micros !== null &&
        expectedCostDelta !== null &&
        decodeSequence(charge.cost_delta_micros) !==
          decodeSequence(expectedCostDelta))
    ) {
      throw new DurableLedgerInvariantError(
        "Budget charge set conflicts with its usage attribution",
      );
    }
  }
}
