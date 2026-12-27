import { create, type MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  MonetaryAmountSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  BudgetSchema,
  BudgetWindowKind,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type { SQLiteBlob } from "./durable-host-security-utils.ts";
import {
  decodeSequence,
  decodeStoredCanonical,
  type BudgetReservationPlan,
} from "./durable-space-ledger-support.ts";
import type { ConcreteBudgetWindow } from "./host-budget-policy.ts";

export interface RolloverReservationRow {
  readonly budget_uid: string;
  readonly dispatch_uid: string;
  readonly budget_revision_count: number;
  readonly window_key: SQLiteBlob;
  readonly admitted_at: SQLiteBlob;
  readonly total_token_count: SQLiteBlob | null;
  readonly remaining_token_count: SQLiteBlob | null;
  readonly cost_currency_ref: string | null;
  readonly total_cost_micros: SQLiteBlob | null;
  readonly remaining_cost_micros: SQLiteBlob | null;
  readonly reservation_sha256: SQLiteBlob;
  readonly created_change_seq: SQLiteBlob;
  readonly kind: number;
  readonly starts_at: SQLiteBlob | null;
  readonly ends_at: SQLiteBlob | null;
}

export interface ExpectedLiveReservationSet {
  readonly setSha256: Uint8Array;
  readonly admittedAtByBudget: ReadonlyMap<string, MessageShape<typeof TimestampSchema>>;
  readonly nextRolloverCount: number;
  admittedAtFor(budgetUid: string): MessageShape<typeof TimestampSchema>;
}

function concreteRolloverBudgetWindow(
  row: RolloverReservationRow,
): ConcreteBudgetWindow {
  return {
    kind: row.kind as BudgetWindowKind,
    ...(row.starts_at === null
      ? {}
      : {
        startsAt: decodeStoredCanonical(
          TimestampSchema,
          row.starts_at,
          "stored rollover window start is invalid",
        ),
      }),
    ...(row.ends_at === null
      ? {}
      : {
        endsAt: decodeStoredCanonical(
          TimestampSchema,
          row.ends_at,
          "stored rollover window end is invalid",
        ),
      }),
  };
}

export function rolloverReservationPlan(
  row: RolloverReservationRow,
  budgetBytes: SQLiteBlob,
  turnUid: string,
): BudgetReservationPlan {
  return {
    budget: decodeStoredCanonical(
      BudgetSchema,
      budgetBytes,
      "stored rollover Budget revision is invalid",
    ),
    dispatchUid: row.dispatch_uid,
    turnUid,
    window: concreteRolloverBudgetWindow(row),
    windowKey: Uint8Array.from(row.window_key),
    caps: create(UsageCapsSchema, {
      ...(row.total_token_count === null
        ? {}
        : { maximumTokenCount: decodeSequence(row.total_token_count) }),
      ...(row.total_cost_micros === null
        ? {}
        : {
          maximumCost: create(MonetaryAmountSchema, {
            currencyRef: row.cost_currency_ref!,
            amountMicros: decodeSequence(row.total_cost_micros),
          }),
        }),
    }),
  };
}
