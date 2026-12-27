import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";
import {
  BudgetLimitKind,
  DispatchSchema,
  MonetaryAmountSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { AgentSession } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { BudgetSchema, BudgetWindowKind } from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import { readRequired } from "./durable-space-ledger-kernel.ts";
import {
  budgetAdmissionPlanDigest,
  budgetReservationDigest,
  budgetWindowDigest,
  bytesEqual,
  compareTimestamps,
  decodeSequence,
  decodeStoredCanonical,
  dispatchAggregateAllocationDigest,
  dispatchAggregateAllocationSetDigest,
  dispatchAggregatePlanBindingDigest,
  dispatchAggregateReservationDigest,
  digestLengthFramed,
  encodeSequence,
  rollingConcreteWindowAt,
  requireMessage,
  timestamp,
  validateBudgetReservationCaps,
  type BudgetReservationPlan,
  type ExecutionLeaseAggregateBinding,
  type ExecutionLeaseBudgetAdmission,
} from "./durable-space-ledger-support.ts";
import * as br from "./dlo-budget-rollover.ts";
import { budgetUsageForAdmission } from "./durable-space-ledger-validators.ts";

interface AdmissionPlanRow {
  dispatch_uid: string;
  participant_uid: string;
  policy_revision_sha256: Uint8Array;
  harness_ref: string;
  provider_ref: string;
  model_ref: string;
  reservation_caps: Uint8Array;
  reservation_set_sha256: Uint8Array;
  pricing_basis_sha256: Uint8Array | null;
  valid_before: Uint8Array | null;
  admitted_at: Uint8Array;
  plan_sha256: Uint8Array;
}

interface ReservationRow {
  budget_uid: string;
  budget_revision_count: number;
  window_key: Uint8Array;
  admitted_at: Uint8Array;
  total_token_count: Uint8Array | null;
  remaining_token_count: Uint8Array | null;
  cost_currency_ref: string | null;
  total_cost_micros: Uint8Array | null;
  remaining_cost_micros: Uint8Array | null;
  reservation_sha256: Uint8Array;
  budget_message: Uint8Array;
  current_budget_message: Uint8Array;
  kind: number;
  starts_at: Uint8Array | null;
  ends_at: Uint8Array | null;
}

export function intelligenceTurnAggregateBindingDigest(input: {
  turnUid: string;
  dispatchUid: string;
  limitKind: BudgetLimitKind;
  reservationSha256: Uint8Array;
  allocationSha256: Uint8Array;
}): Uint8Array {
  return digestLengthFramed([
    new TextEncoder().encode("spaces.intelligence-turn-aggregate-binding.v1"),
    new TextEncoder().encode(input.turnUid),
    new TextEncoder().encode(input.dispatchUid),
    encodeSequence(BigInt(input.limitKind)),
    input.reservationSha256,
    input.allocationSha256,
  ]);
}

function validateAggregateAdmission(
  database: import("bun:sqlite").Database,
  turnUid: string,
  plan: AdmissionPlanRow,
  targetCaps: ReturnType<typeof create<typeof UsageCapsSchema>>,
  admittedAt: ReturnType<typeof create<typeof TimestampSchema>>,
): readonly ExecutionLeaseAggregateBinding[] {
  const dispatch = readRequired(database, "dispatches", "dispatch_uid", plan.dispatch_uid, DispatchSchema);
  const requested = dispatch.requestedUsageCaps?.aggregateCaps;
  const binding = database.query(
    `SELECT target_plan_sha256, allocation_set_sha256, admitted_at, binding_sha256
     FROM dispatch_target_aggregate_plan_bindings
     WHERE dispatch_uid = ? AND turn_uid = ?`,
  ).get(plan.dispatch_uid, turnUid) as {
    target_plan_sha256: Uint8Array;
    allocation_set_sha256: Uint8Array;
    admitted_at: Uint8Array;
    binding_sha256: Uint8Array;
  } | null;
  if (requested === undefined) {
    if (binding !== null) {
      throw new DurableLedgerInvariantError("non-aggregate Dispatch has an aggregate target binding");
    }
    return [];
  }
  if (binding === null) {
    throw new DurableLedgerInvariantError("aggregate-capped Dispatch lost its target allocation binding");
  }
  const requestedCapsSha256 = createHash("sha256")
    .update(canonicalProtoBytes(UsageCapsSchema, requested))
    .digest();
  const rows = database.query(
    `SELECT allocation.limit_kind, allocation.cost_currency_ref,
            allocation.aggregate_reservation_sha256, allocation.plan_binding_sha256,
            allocation.total_amount, allocation.remaining_amount, allocation.allocation_sha256,
            allocation.released_at, reservation.maximum_amount, reservation.spent_amount,
            reservation.reserved_amount, reservation.admitted_at,
            reservation.policy_revision_sha256, reservation.requested_caps_sha256
     FROM dispatch_target_aggregate_allocations AS allocation
     JOIN dispatch_aggregate_reservations AS reservation
       ON reservation.dispatch_uid = allocation.dispatch_uid
      AND reservation.limit_kind = allocation.limit_kind
      AND reservation.reservation_sha256 = allocation.aggregate_reservation_sha256
     WHERE allocation.dispatch_uid = ? AND allocation.turn_uid = ? AND allocation.released_at IS NULL
     ORDER BY allocation.limit_kind`,
  ).all(plan.dispatch_uid, turnUid) as Array<{
    limit_kind: number;
    cost_currency_ref: string | null;
    aggregate_reservation_sha256: Uint8Array;
    plan_binding_sha256: Uint8Array;
    total_amount: Uint8Array;
    remaining_amount: Uint8Array;
    allocation_sha256: Uint8Array;
    released_at: Uint8Array | null;
    maximum_amount: Uint8Array;
    spent_amount: Uint8Array;
    reserved_amount: Uint8Array;
    admitted_at: Uint8Array;
    policy_revision_sha256: Uint8Array;
    requested_caps_sha256: Uint8Array;
  }>;
  const expectedKinds: Array<BudgetLimitKind.TOKEN_COUNT | BudgetLimitKind.COST> = [];
  if (requested.maximumTokenCount !== undefined) expectedKinds.push(BudgetLimitKind.TOKEN_COUNT);
  if (requested.maximumCost !== undefined) expectedKinds.push(BudgetLimitKind.COST);
  const admittedAtBytes = canonicalProtoBytes(TimestampSchema, admittedAt);
  if (
    rows.length !== expectedKinds.length ||
    !bytesEqual(binding.target_plan_sha256, plan.plan_sha256) ||
    !bytesEqual(binding.admitted_at, admittedAtBytes)
  ) {
    throw new DurableLedgerInvariantError("Dispatch aggregate allocation set is incomplete");
  }
  const digestEntries: Array<{
    limitKind: BudgetLimitKind.TOKEN_COUNT | BudgetLimitKind.COST;
    allocationSha256: Uint8Array;
  }> = [];
  const bindings: ExecutionLeaseAggregateBinding[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const limitKind = expectedKinds[index]!;
    const totalAmount = decodeSequence(row.total_amount);
    const remainingAmount = decodeSequence(row.remaining_amount);
    const maximumAmount = decodeSequence(row.maximum_amount);
    const spentAmount = decodeSequence(row.spent_amount);
    const reservedAmount = decodeSequence(row.reserved_amount);
    const currencyRef = limitKind === BudgetLimitKind.COST ? requested.maximumCost!.currencyRef : undefined;
    const reservationSha256 = dispatchAggregateReservationDigest({
      dispatchUid: plan.dispatch_uid,
      limitKind,
      ...(currencyRef === undefined ? {} : { currencyRef }),
      maximumAmount,
      admittedAt,
      policyRevisionSha256: row.policy_revision_sha256,
      requestedCapsSha256,
    });
    const allocationSha256 = dispatchAggregateAllocationDigest({
      dispatchUid: plan.dispatch_uid,
      turnUid,
      limitKind,
      ...(currencyRef === undefined ? {} : { currencyRef }),
      amount: totalAmount,
      reservationSha256: row.aggregate_reservation_sha256,
      targetPlanSha256: plan.plan_sha256,
    });
    const targetAmount = limitKind === BudgetLimitKind.TOKEN_COUNT
      ? targetCaps.maximumTokenCount
      : targetCaps.maximumCost?.amountMicros;
    if (
      row.limit_kind !== limitKind ||
      row.cost_currency_ref !== (currencyRef ?? null) ||
      row.released_at !== null ||
      remainingAmount > totalAmount ||
      totalAmount !== targetAmount ||
      spentAmount > (1n << 64n) - 1n ||
      reservedAmount > maximumAmount ||
      spentAmount + reservedAmount > maximumAmount ||
      !bytesEqual(row.admitted_at, admittedAtBytes) ||
      !bytesEqual(row.requested_caps_sha256, requestedCapsSha256) ||
      !bytesEqual(row.aggregate_reservation_sha256, reservationSha256) ||
      !bytesEqual(row.allocation_sha256, allocationSha256) ||
      !bytesEqual(row.plan_binding_sha256, binding.binding_sha256)
    ) {
      throw new DurableLedgerInvariantError("Dispatch aggregate allocation binding is invalid");
    }
    digestEntries.push({ limitKind, allocationSha256 });
    bindings.push({
      limitKind,
      dispatchUid: plan.dispatch_uid,
      reservationSha256: Uint8Array.from(row.aggregate_reservation_sha256),
      allocationSha256: Uint8Array.from(row.allocation_sha256),
      bindingSha256: intelligenceTurnAggregateBindingDigest({
        turnUid,
        dispatchUid: plan.dispatch_uid,
        limitKind,
        reservationSha256: row.aggregate_reservation_sha256,
        allocationSha256: row.allocation_sha256,
      }),
    });
  }
  const allocationSetSha256 = dispatchAggregateAllocationSetDigest(digestEntries);
  const bindingSha256 = dispatchAggregatePlanBindingDigest({
    dispatchUid: plan.dispatch_uid,
    turnUid,
    targetPlanSha256: plan.plan_sha256,
    allocationSetSha256,
    admittedAt,
  });
  if (
    !bytesEqual(binding.allocation_set_sha256, allocationSetSha256) ||
    !bytesEqual(binding.binding_sha256, bindingSha256)
  ) {
    throw new DurableLedgerInvariantError("Dispatch aggregate allocation-set digest is invalid");
  }
  return bindings;
}

export function admitIntelligenceTurnBudgetInsideTransaction(
  database: import("bun:sqlite").Database,
  turn: { turnUid: string; dispatchUid?: string | undefined; participantUid: string },
  session: AgentSession,
  validationDate: Date,
): ExecutionLeaseBudgetAdmission {
  const plan = database.query(
    `SELECT dispatch_uid, participant_uid, policy_revision_sha256, harness_ref,
            provider_ref, model_ref, reservation_caps, reservation_set_sha256,
            pricing_basis_sha256, valid_before, admitted_at, plan_sha256
     FROM dispatch_target_admission_plans WHERE turn_uid = ?`,
  ).get(turn.turnUid) as AdmissionPlanRow | null;
  if (plan === null) return { bindings: [], aggregateBindings: [] };
  const caps = decodeStoredCanonical(UsageCapsSchema, plan.reservation_caps, "stored Budget admission caps are invalid");
  validateBudgetReservationCaps(caps);
  const admittedAt = decodeStoredCanonical(
    TimestampSchema,
    plan.admitted_at,
    "stored Budget admission time is invalid",
  );
  const expected = br.expectedLiveReservationSetInsideTransaction(database, turn.turnUid, plan);
  const validBefore = plan.valid_before === null
    ? undefined
    : decodeStoredCanonical(TimestampSchema, plan.valid_before, "stored Budget admission validity is invalid");
  const expectedPlanSha256 = budgetAdmissionPlanDigest({
    dispatchUid: plan.dispatch_uid,
    turnUid: turn.turnUid,
    participantUid: plan.participant_uid,
    policyRevisionSha256: plan.policy_revision_sha256,
    harnessRef: plan.harness_ref,
    providerRef: plan.provider_ref,
    modelRef: plan.model_ref,
    capsBytes: plan.reservation_caps,
    reservationSetSha256: plan.reservation_set_sha256,
    ...(plan.pricing_basis_sha256 === null ? {} : { pricingBasisSha256: plan.pricing_basis_sha256 }),
    ...(validBefore === undefined ? {} : { validBefore }),
    admittedAt,
  });
  if (
    plan.dispatch_uid !== turn.dispatchUid ||
    plan.participant_uid !== turn.participantUid ||
    session.harnessRef !== plan.harness_ref ||
    session.providerRef !== plan.provider_ref ||
    session.modelRef !== plan.model_ref ||
    !bytesEqual(expectedPlanSha256, plan.plan_sha256) ||
    (plan.pricing_basis_sha256 === null) !== (validBefore === undefined)
  ) {
    throw new DurableLedgerInvariantError("Intelligence Turn conflicts with its durable Budget admission plan");
  }
  if (validBefore !== undefined && compareTimestamps(timestamp(validationDate), validBefore) >= 0) {
    throw new DurableLedgerInvariantError("Intelligence Budget admission plan is expired");
  }
  const rows = database.query(
    `SELECT reservation.budget_uid, reservation.budget_revision_count,
            reservation.window_key, reservation.admitted_at,
            reservation.total_token_count, reservation.remaining_token_count,
            reservation.cost_currency_ref, reservation.total_cost_micros,
            reservation.remaining_cost_micros, reservation.reservation_sha256,
            revision.message AS budget_message, current.message AS current_budget_message,
            window.kind, window.starts_at, window.ends_at
     FROM budget_reservations AS reservation
     JOIN budget_revisions AS revision ON revision.budget_uid = reservation.budget_uid
      AND revision.revision_count = reservation.budget_revision_count
     JOIN budgets AS current ON current.budget_uid = reservation.budget_uid
     JOIN budget_windows AS window ON window.budget_uid = reservation.budget_uid
      AND window.window_key = reservation.window_key
     WHERE reservation.turn_uid = ? AND reservation.released_at IS NULL
     ORDER BY reservation.budget_uid`,
  ).all(turn.turnUid) as ReservationRow[];
  const bindings = rows.map((row) => {
    const budget = decodeStoredCanonical(BudgetSchema, row.budget_message, "stored reservation Budget revision is invalid");
    const window = {
      kind: row.kind as BudgetWindowKind,
      ...(row.starts_at === null
        ? {}
        : { startsAt: decodeStoredCanonical(TimestampSchema, row.starts_at, "stored reservation window start is invalid") }),
      ...(row.ends_at === null
        ? {}
        : { endsAt: decodeStoredCanonical(TimestampSchema, row.ends_at, "stored reservation window end is invalid") }),
    };
    const reservationPlan: BudgetReservationPlan = {
      budget,
      dispatchUid: plan.dispatch_uid,
      turnUid: turn.turnUid,
      window,
      windowKey: Uint8Array.from(row.window_key),
      caps: create(UsageCapsSchema, {
        ...(row.total_token_count === null ? {} : { maximumTokenCount: decodeSequence(row.total_token_count) }),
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
    const rowAdmittedAt = decodeStoredCanonical(
      TimestampSchema,
      row.admitted_at,
      "stored reservation admission time is invalid",
    );
    if (
      budget.revisionCount !== row.budget_revision_count ||
      !bytesEqual(budgetReservationDigest(reservationPlan, rowAdmittedAt), row.reservation_sha256) ||
      !bytesEqual(budgetWindowDigest(window), row.window_key) ||
      compareTimestamps(rowAdmittedAt, expected.admittedAtFor(row.budget_uid)) !== 0 ||
      (row.kind !== BudgetWindowKind.ROLLING &&
        window.endsAt !== undefined &&
        compareTimestamps(timestamp(validationDate), window.endsAt) >= 0)
    ) {
      throw new DurableLedgerInvariantError("Intelligence Budget reservation binding is invalid");
    }
    const current = decodeStoredCanonical(BudgetSchema, row.current_budget_message, "stored current Budget is invalid");
    const currentWindow = row.kind === BudgetWindowKind.ROLLING
      ? rollingConcreteWindowAt(current, timestamp(validationDate))
      : window;
    const usage = budgetUsageForAdmission(database, current, budgetWindowDigest(currentWindow), currentWindow);
    const currentCaps = requireMessage(current.caps, "current Budget.caps");
    if (
      (currentCaps.maximumTokenCount !== undefined &&
        usage.spentTokens + usage.reservedTokens > currentCaps.maximumTokenCount) ||
      (currentCaps.maximumCost !== undefined &&
        usage.spentCostMicros + usage.reservedCostMicros > currentCaps.maximumCost.amountMicros)
    ) {
      throw new DurableLedgerInvariantError("Budget aggregate exceeds its current cap");
    }
    return {
      budgetUid: row.budget_uid,
      budgetRevisionCount: row.budget_revision_count,
      windowKey: Uint8Array.from(row.window_key),
      reservationSha256: Uint8Array.from(row.reservation_sha256),
    };
  });
  const liveSetSha256 = br.liveBudgetReservationSetDigestInsideTransaction(database, turn.turnUid);
  if (!bytesEqual(liveSetSha256, expected.setSha256)) {
    throw new DurableLedgerInvariantError("Intelligence Budget reservation set is incomplete");
  }
  return {
    bindings,
    aggregateBindings: validateAggregateAdmission(database, turn.turnUid, plan, caps, admittedAt),
    ...(plan.pricing_basis_sha256 === null
      ? {}
      : { pricingBasisSha256: Uint8Array.from(plan.pricing_basis_sha256) }),
  };
}
