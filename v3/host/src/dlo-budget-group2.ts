/**
 * Ledger operations extracted from DurableSpaceLedgerRepository. Readonly
 * constructor fields are threaded as explicit parameters. Behaviour unchanged.
 */

import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import type {
  TurnUsage,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  BudgetLimitKind,
  BudgetThresholdReachedSchema,
  BudgetViolationSchema,
  MonetaryAmountSchema,
  SpaceLedgerEventSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import {
  BudgetSchema,
  BudgetViewSchema,
  BudgetWindowKind,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  Budget,
  BudgetView,
  UsageAttributionRevision,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  concreteHostBudgetWindow,
} from "./host-budget-policy.ts";
import {
  BudgetChargeBindingRow,
  bigintMinimum,
  budgetThresholdMarkerDigest,
  budgetWindowDigest,
  bytesEqual,
  compareBudgetViolations,
  costQuantity,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  requireMessage,
  rollingConcreteWindowAt,
  signedEntryValue,
  timestampDate,
  timestampScalar,
  tokenQuantity,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  budgetUsageForAdmission,
  budgetUsageAtSnapshot,
  nextBudgetChangeSequenceInsideTransaction,
  budgetViewWithUsage,
} from "./durable-space-ledger-validators.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  AskStorageLimits,
} from "./durable-space-ledger.ts";

import {
  appendInsideTransaction,
} from "./dlo-misc.ts";
import { resolveBudgetBindingsForExecution } from "./dlo-intelligence-budget.ts";

export function budgetViewInsideTransaction(
  database: Database,
  budget: Budget, at: Date): BudgetView {
  const window = concreteHostBudgetWindow(
    requireMessage(budget.window, "Budget.window"),
    at);
  if (window === undefined) {
    return create(BudgetViewSchema, {
      budget: clone(BudgetSchema, budget),
    });
  }
  const usage = budgetUsageForAdmission(database, 
    budget,
    budgetWindowDigest(window),
    window);
  return budgetViewWithUsage(budget, window, usage);
}

export function chargeBudgetAttributionInsideTransaction(
  database: Database,
  askStorageLimits: AskStorageLimits,
  boardEventMaxFrameBytes: number | undefined,
  clock: () => Date,
  attribution: UsageAttributionRevision,
  delta: TurnUsage,
  thresholdEnvelopes: EventEnvelope[]): MessageShape<typeof BudgetViolationSchema>[] {
  const bindingKey = attribution.executionLeaseUid === undefined
    ? { intelligenceTurnUid: attribution.turnUid } as const
    : { leaseUid: attribution.executionLeaseUid } as const;
  const bindings = resolveBudgetBindingsForExecution(database, bindingKey) as BudgetChargeBindingRow[];
  if (bindings.length === 0) return [];
  const accounting = database.query(
    `SELECT intelligence_lane FROM usage_accounting_entries
     WHERE turn_uid = ? AND revision_count = ?`,
  ).get(attribution.turnUid, attribution.usageRevisionCount) as {
    intelligence_lane: number;
  } | null;
  if (accounting?.intelligence_lane !== (attribution.executionLeaseUid === undefined ? 1 : 0)) {
    throw new DurableLedgerInvariantError("Budget charge lane is invalid");
  }
  const tokenDelta = delta.promptTokenCount + delta.completionTokenCount;
  const violations: MessageShape<typeof BudgetViolationSchema>[] = [];
  for (const row of bindings) {
    const changeSeq = nextBudgetChangeSequenceInsideTransaction(database);
    const budget = decodeStoredCanonical(
      BudgetSchema,
      row.budget_message,
      "stored charged Budget revision is invalid");
    const caps = requireMessage(budget.caps, "Budget.caps");
    const currentBudget = decodeStoredCanonical(
      BudgetSchema,
      row.current_budget_message,
      "stored current charged Budget is invalid");
    const currentCaps = requireMessage(
      currentBudget.caps,
      "current Budget.caps");
    const cost = caps.maximumCost === undefined ? undefined : delta.cost;
    const costDelta = cost?.amountMicros ?? 0n;
    if (
      (caps.maximumTokenCount === undefined) !==
        (currentCaps.maximumTokenCount === undefined) ||
      (caps.maximumCost === undefined) !==
        (currentCaps.maximumCost === undefined) ||
      (
        caps.maximumCost !== undefined &&
        currentCaps.maximumCost !== undefined &&
        caps.maximumCost.currencyRef !== currentCaps.maximumCost.currencyRef
      )
    ) {
      throw new DurableLedgerInvariantError(
        "current Budget charge components changed incompatibly");
    }
    const thresholdWindow = row.window_kind === BudgetWindowKind.ROLLING
      ? rollingConcreteWindowAt(
        currentBudget,
        requireMessage(
          attribution.occurredAt,
          "UsageAttribution.occurred_at"))
      : {
        kind: row.window_kind as BudgetWindowKind,
        ...(row.window_kind === BudgetWindowKind.LIFETIME
          ? {}
          : {
            startsAt: decodeStoredCanonical(
              TimestampSchema,
              row.window_starts_at!,
              "stored Budget window start is invalid"),
            endsAt: decodeStoredCanonical(
              TimestampSchema,
              row.window_ends_at!,
              "stored Budget window end is invalid"),
          }),
      };
    const thresholdWindowKey = budgetWindowDigest(thresholdWindow);
    const thresholdUsage = row.window_kind === BudgetWindowKind.ROLLING
      ? budgetUsageForAdmission(database, 
        currentBudget,
        thresholdWindowKey,
        thresholdWindow)
      : undefined;
    const remainingTokens = row.remaining_token_count === null
      ? 0n
      : decodeSequence(row.remaining_token_count);
    const remainingCost = row.remaining_cost_micros === null
      ? 0n
      : decodeSequence(row.remaining_cost_micros);
    const spentTokens = decodeSequence(row.spent_token_count);
    const reservedTokens = decodeSequence(row.reserved_token_count);
    const spentCost = row.spent_cost_micros === null
      ? 0n
      : decodeSequence(row.spent_cost_micros);
    const reservedCost = row.reserved_cost_micros === null
      ? 0n
      : decodeSequence(row.reserved_cost_micros);
    if (
      (caps.maximumCost === undefined) !==
        (row.cost_currency_ref === null) ||
      (cost !== undefined &&
        (
          row.cost_currency_ref === null ||
          cost.currencyRef !== row.cost_currency_ref
        ))
    ) {
      throw new DurableLedgerInvariantError(
        "Budget charge currency binding is invalid");
    }
    database.query(
      `INSERT INTO budget_charge_entries(
         budget_uid, turn_uid, revision_count, execution_lease_uid,
         intelligence_turn_uid, intelligence_lane,
         budget_revision_count, window_key, reservation_sha256, occurred_seconds,
         occurred_nanos, token_delta, cost_currency_ref,
         cost_delta_micros, change_seq
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.budget_uid,
      attribution.turnUid,
      attribution.usageRevisionCount,
      attribution.executionLeaseUid ?? null,
      attribution.executionLeaseUid === undefined ? attribution.turnUid : null,
      accounting.intelligence_lane,
      row.budget_revision_count,
      row.window_key,
      row.reservation_sha256,
      Number(attribution.occurredAt!.seconds),
      attribution.occurredAt!.nanos,
      encodeSequence(tokenDelta),
      cost?.currencyRef ?? null,
      cost === undefined ? null : encodeSequence(costDelta),
      changeSeq);
    const consumedTokens = tokenDelta < remainingTokens
      ? tokenDelta
      : remainingTokens;
    const consumedCost = costDelta < remainingCost
      ? costDelta
      : remainingCost;
    database.query(
      `UPDATE budget_reservations
       SET remaining_token_count = CASE
             WHEN remaining_token_count IS NULL THEN NULL ELSE ? END,
           remaining_cost_micros = CASE
             WHEN remaining_cost_micros IS NULL THEN NULL ELSE ? END
       WHERE budget_uid = ? AND turn_uid = ? AND budget_revision_count = ? AND window_key = ? AND reservation_sha256 = ?`).run(
      encodeSequence(remainingTokens - consumedTokens),
      encodeSequence(remainingCost - consumedCost),
      row.budget_uid, attribution.turnUid, row.budget_revision_count,
      row.window_key, row.reservation_sha256);
    const nextSpentTokens = spentTokens + tokenDelta;
    const nextSpentCost = spentCost + costDelta;
    database.query(
      `UPDATE budget_windows
       SET spent_token_count = ?, reserved_token_count = ?,
           spent_cost_micros = CASE
             WHEN spent_cost_micros IS NULL THEN NULL ELSE ? END,
           reserved_cost_micros = CASE
             WHEN reserved_cost_micros IS NULL THEN NULL ELSE ? END,
           updated_change_seq = ?
       WHERE budget_uid = ? AND window_key = ?`).run(
      encodeSequence(nextSpentTokens),
      encodeSequence(reservedTokens - consumedTokens),
      encodeSequence(nextSpentCost),
      encodeSequence(reservedCost - consumedCost),
      changeSeq,
      row.budget_uid,
      row.window_key);
    if (
      caps.maximumTokenCount !== undefined &&
      (
        tokenDelta > remainingTokens ||
        (
          thresholdUsage !== undefined &&
          thresholdUsage.spentTokens + thresholdUsage.reservedTokens +
              tokenDelta - consumedTokens >
            currentCaps.maximumTokenCount!
        )
      )
    ) {
      violations.push(create(BudgetViolationSchema, {
        budgetUid: row.budget_uid,
        limitKind: BudgetLimitKind.TOKEN_COUNT,
        spent: tokenQuantity(
          thresholdUsage?.spentTokens ?? spentTokens),
        reserved: tokenQuantity(
          thresholdUsage?.reservedTokens ?? reservedTokens),
        requested: tokenQuantity(tokenDelta),
        limit: tokenQuantity(currentCaps.maximumTokenCount!),
        ...(thresholdWindow.endsAt === undefined
          ? {}
          : {
            windowEndsAt: clone(
              TimestampSchema,
              thresholdWindow.endsAt),
          }),
      }));
    }
    if (
      caps.maximumCost !== undefined &&
      (
        costDelta > remainingCost ||
        (
          thresholdUsage !== undefined &&
          thresholdUsage.spentCostMicros +
              thresholdUsage.reservedCostMicros +
              costDelta - consumedCost >
            currentCaps.maximumCost!.amountMicros
        )
      )
    ) {
      violations.push(create(BudgetViolationSchema, {
        budgetUid: row.budget_uid,
        limitKind: BudgetLimitKind.COST,
        spent: costQuantity(
          caps.maximumCost.currencyRef,
          thresholdUsage?.spentCostMicros ?? spentCost),
        reserved: costQuantity(
          caps.maximumCost.currencyRef,
          thresholdUsage?.reservedCostMicros ?? reservedCost),
        requested: costQuantity(
          caps.maximumCost.currencyRef,
          costDelta),
        limit: costQuantity(
          currentCaps.maximumCost!.currencyRef,
          currentCaps.maximumCost!.amountMicros),
        ...(thresholdWindow.endsAt === undefined
          ? {}
          : {
            windowEndsAt: clone(
              TimestampSchema,
              thresholdWindow.endsAt),
          }),
      }));
    }
    if (currentCaps.maximumCost !== undefined) {
      const thresholdPriorSpentCost = thresholdUsage?.spentCostMicros ??
        spentCost;
      const thresholdCrossingSpentCost =
        thresholdPriorSpentCost + costDelta;
      for (
        const threshold of [...currentBudget.warningThresholdPercents].sort(
          (left, right) => left - right)
      ) {
        if (
          thresholdPriorSpentCost * 100n <
              currentCaps.maximumCost.amountMicros * BigInt(threshold) &&
          thresholdCrossingSpentCost * 100n >=
              currentCaps.maximumCost.amountMicros * BigInt(threshold)
        ) {
          if (
            database.query(
              `SELECT 1 FROM budget_threshold_markers
               WHERE budget_uid = ? AND window_key = ?
                 AND threshold_percent = ?`).get(
              currentBudget.budgetUid,
              thresholdWindowKey,
              threshold) !== null
          ) {
            continue;
          }
          const hostWide =
            currentBudget.scope?.container.case === "hostWide";
          const thresholdEvent = create(BudgetThresholdReachedSchema, {
            budgetUid: currentBudget.budgetUid,
            spaceUid: attribution.spaceUid,
            thresholdPercent: threshold,
            ...(hostWide
              ? {}
              : {
                spent: create(MonetaryAmountSchema, {
                  currencyRef: currentCaps.maximumCost.currencyRef,
                  amountMicros: thresholdCrossingSpentCost,
                }),
                limit: clone(
                  MonetaryAmountSchema,
                  currentCaps.maximumCost),
              }),
            valuesRedacted: hostWide,
          });
          const envelope = appendInsideTransaction(database, askStorageLimits, boardEventMaxFrameBytes, clock, 
            attribution.spaceUid,
            {
              event: create(SpaceLedgerEventSchema, {
                event: {
                  case: "budgetThresholdReached",
                  value: thresholdEvent,
                },
              }),
              emittedAt: timestampDate(
                attribution.accountedAt,
                "UsageAttribution.accounted_at"),
            });
          const markerSha256 = budgetThresholdMarkerDigest({
            budgetUid: currentBudget.budgetUid,
            policyRevisionCount: currentBudget.revisionCount,
            window: thresholdWindow,
            windowKey: thresholdWindowKey,
            thresholdPercent: threshold,
            firstTurnUid: attribution.turnUid,
            firstRevisionCount: attribution.usageRevisionCount,
            spaceUid: attribution.spaceUid,
            ledgerSeq: encodeSequence(envelope.seq),
            priorSpentCostMicros: thresholdPriorSpentCost,
            crossingSpentCostMicros: thresholdCrossingSpentCost,
            limitCostMicros: currentCaps.maximumCost.amountMicros,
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
            currentBudget.budgetUid,
            thresholdWindowKey,
            threshold,
            currentBudget.revisionCount,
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
            encodeSequence(thresholdPriorSpentCost),
            encodeSequence(thresholdCrossingSpentCost),
            encodeSequence(currentCaps.maximumCost.amountMicros),
            hostWide ? 1 : 0,
            markerSha256);
          thresholdEnvelopes.push(envelope);
        }
      }
    }
  }
  return violations.sort(compareBudgetViolations);
}

export function budgetOverrideAllowanceConsumedInsideTransaction(
  database: Database,
  budgetUid: string,
  filter: {
    readonly windowKey?: Uint8Array;
    readonly beforeChangeSeq?: Uint8Array;
    readonly startsExclusive?: MessageShape<typeof TimestampSchema>;
    readonly endsInclusive?: MessageShape<typeof TimestampSchema>;
  }): { tokens: bigint; cost: bigint } {
  const components = database.query(
    `SELECT turn_uid, budget_revision_count, window_key, reservation_sha256,
            base_token_count, allowance_token_count, base_cost_micros, allowance_cost_micros
     FROM budget_override_reservation_components
     WHERE budget_uid = ? ORDER BY turn_uid`).all(budgetUid) as Array<{
    turn_uid: string; budget_revision_count: number;
    window_key: SQLiteBlob; reservation_sha256: SQLiteBlob;
    base_token_count: SQLiteBlob | null;
    allowance_token_count: SQLiteBlob | null;
    base_cost_micros: SQLiteBlob | null;
    allowance_cost_micros: SQLiteBlob | null;
  }>;
  let tokens = 0n;
  let cost = 0n;
  for (const component of components) {
    let baseTokens = component.base_token_count === null
      ? 0n
      : decodeSequence(component.base_token_count);
    let allowanceTokens = component.allowance_token_count === null
      ? 0n
      : decodeSequence(component.allowance_token_count);
    let baseCost = component.base_cost_micros === null
      ? 0n
      : decodeSequence(component.base_cost_micros);
    let allowanceCost = component.allowance_cost_micros === null
      ? 0n
      : decodeSequence(component.allowance_cost_micros);
    let baseTokenCapacity = baseTokens;
    let allowanceTokenCapacity = allowanceTokens;
    let baseCostCapacity = baseCost;
    let allowanceCostCapacity = allowanceCost;
    const chargeClauses = ["budget_uid = ?", "turn_uid = ?", "budget_revision_count = ?", "window_key = ?", "reservation_sha256 = ?"];
    const chargeParameters: Array<string | number | Uint8Array> = [
      budgetUid, component.turn_uid, component.budget_revision_count,
      component.window_key, component.reservation_sha256];
    if (filter.beforeChangeSeq !== undefined) {
      chargeClauses.push("change_seq < ?");
      chargeParameters.push(filter.beforeChangeSeq);
    }
    const charges = database.query(
      `SELECT change_seq, revision_count, window_key,
              occurred_seconds, occurred_nanos, token_delta,
              token_delta_negative, cost_delta_micros,
              cost_delta_negative
       FROM budget_charge_entries
       WHERE ${chargeClauses.join(" AND ")}`).all(...chargeParameters) as Array<{
      change_seq: SQLiteBlob;
      revision_count: number;
      window_key: SQLiteBlob;
      occurred_seconds: number;
      occurred_nanos: number;
      token_delta: SQLiteBlob;
      token_delta_negative: number;
      cost_delta_micros: SQLiteBlob | null;
      cost_delta_negative: number;
    }>;
    const adjustmentClauses = ["history.budget_uid = ?", "history.turn_uid = ?",
      "history.budget_revision_count = ?", "history.window_key = ?", "history.reservation_sha256 = ?"];
    const adjustmentParameters: Array<string | number | Uint8Array> = [budgetUid, component.turn_uid, component.budget_revision_count, component.window_key,
      component.reservation_sha256];
    if (filter.beforeChangeSeq !== undefined) adjustmentClauses.push("component_adjustment.change_seq < ?");
    if (filter.beforeChangeSeq !== undefined) adjustmentParameters.push(filter.beforeChangeSeq);
    const adjustments = database.query(
      `SELECT component_adjustment.change_seq, component_adjustment.revision_count,
              old_base_token_count, new_base_token_count,
              old_allowance_token_count, new_allowance_token_count,
              old_base_cost_micros, new_base_cost_micros,
              old_allowance_cost_micros, new_allowance_cost_micros
       FROM budget_override_component_adjustments AS component_adjustment
       JOIN budget_reservation_adjustments AS history
         ON history.budget_uid = component_adjustment.budget_uid
        AND history.turn_uid = component_adjustment.turn_uid AND history.revision_count = component_adjustment.revision_count
       WHERE ${adjustmentClauses.join(" AND ")}`).all(...adjustmentParameters) as Array<{
      change_seq: SQLiteBlob;
      revision_count: number;
      old_base_token_count: SQLiteBlob | null;
      new_base_token_count: SQLiteBlob | null;
      old_allowance_token_count: SQLiteBlob | null;
      new_allowance_token_count: SQLiteBlob | null;
      old_base_cost_micros: SQLiteBlob | null;
      new_base_cost_micros: SQLiteBlob | null;
      old_allowance_cost_micros: SQLiteBlob | null;
      new_allowance_cost_micros: SQLiteBlob | null;
    }>;
    const events = [
      ...charges.map((value) => ({
        seq: decodeSequence(value.change_seq),
        order: value.revision_count,
        case: "charge" as const,
        value,
      })),
      ...adjustments.map((value) => ({
        seq: decodeSequence(value.change_seq),
        order: value.revision_count,
        case: "adjustment" as const,
        value,
      })),
    ].sort((left, right) =>
      left.seq < right.seq ? -1 : left.seq > right.seq ? 1 : left.order - right.order
    );
    for (const event of events) {
      if (event.case === "adjustment") {
        const row = event.value;
        const oldBaseTokens = row.old_base_token_count === null
          ? 0n
          : decodeSequence(row.old_base_token_count);
        const oldAllowanceTokens = row.old_allowance_token_count === null
          ? 0n
          : decodeSequence(row.old_allowance_token_count);
        const oldBaseCost = row.old_base_cost_micros === null
          ? 0n
          : decodeSequence(row.old_base_cost_micros);
        const oldAllowanceCost = row.old_allowance_cost_micros === null
          ? 0n
          : decodeSequence(row.old_allowance_cost_micros);
        if (
          oldBaseTokens !== baseTokens ||
          oldAllowanceTokens !== allowanceTokens ||
          oldBaseCost !== baseCost ||
          oldAllowanceCost !== allowanceCost
        ) {
          throw new DurableLedgerInvariantError(
            "Budget override component adjustment history is discontinuous");
        }
        baseTokens = row.new_base_token_count === null
          ? 0n
          : decodeSequence(row.new_base_token_count);
        allowanceTokens = row.new_allowance_token_count === null
          ? 0n
          : decodeSequence(row.new_allowance_token_count);
        baseCost = row.new_base_cost_micros === null
          ? 0n
          : decodeSequence(row.new_base_cost_micros);
        allowanceCost = row.new_allowance_cost_micros === null
          ? 0n
          : decodeSequence(row.new_allowance_cost_micros);
        baseTokenCapacity = baseTokens;
        allowanceTokenCapacity = allowanceTokens;
        baseCostCapacity = baseCost;
        allowanceCostCapacity = allowanceCost;
        continue;
      }
      const row = event.value;
      const selected =
        (
          filter.windowKey === undefined ||
          bytesEqual(row.window_key, filter.windowKey)
        ) &&
        (
          filter.startsExclusive === undefined ||
          BigInt(row.occurred_seconds) * 1_000_000_000n +
              BigInt(row.occurred_nanos) >
            timestampScalar(
              filter.startsExclusive,
              "Budget override allowance interval start")
        ) &&
        (
          filter.endsInclusive === undefined ||
          BigInt(row.occurred_seconds) * 1_000_000_000n +
              BigInt(row.occurred_nanos) <=
            timestampScalar(
              filter.endsInclusive,
              "Budget override allowance interval end")
        );
      let tokenDelta = signedEntryValue(
        row.token_delta,
        row.token_delta_negative);
      let allowanceTokenDelta = 0n;
      if (tokenDelta >= 0n) {
        const baseTokenDelta = bigintMinimum(tokenDelta, baseTokens);
        baseTokens -= baseTokenDelta;
        tokenDelta -= baseTokenDelta;
        allowanceTokenDelta = bigintMinimum(
          tokenDelta,
          allowanceTokens);
        allowanceTokens -= allowanceTokenDelta;
      } else {
        let restored = -tokenDelta;
        const allowanceRestore = bigintMinimum(
          restored,
          allowanceTokenCapacity - allowanceTokens);
        allowanceTokens += allowanceRestore;
        restored -= allowanceRestore;
        baseTokens += bigintMinimum(
          restored,
          baseTokenCapacity - baseTokens);
        allowanceTokenDelta = -allowanceRestore;
      }
      let costDelta = row.cost_delta_micros === null
        ? 0n
        : signedEntryValue(
          row.cost_delta_micros,
          row.cost_delta_negative);
      let allowanceCostDelta = 0n;
      if (costDelta >= 0n) {
        const baseCostDelta = bigintMinimum(costDelta, baseCost);
        baseCost -= baseCostDelta;
        costDelta -= baseCostDelta;
        allowanceCostDelta = bigintMinimum(costDelta, allowanceCost);
        allowanceCost -= allowanceCostDelta;
      } else {
        let restored = -costDelta;
        const allowanceRestore = bigintMinimum(
          restored,
          allowanceCostCapacity - allowanceCost);
        allowanceCost += allowanceRestore;
        restored -= allowanceRestore;
        baseCost += bigintMinimum(
          restored,
          baseCostCapacity - baseCost);
        allowanceCostDelta = -allowanceRestore;
      }
      if (selected) {
        tokens += allowanceTokenDelta;
        cost += allowanceCostDelta;
      }
    }
  }
  return { tokens, cost };
}

export function budgetViewAtSnapshotInsideTransaction(
  database: Database,
  budget: Budget,
  at: Date,
  snapshotSequence: bigint): BudgetView {
  const window = concreteHostBudgetWindow(
    requireMessage(budget.window, "Budget.window"),
    at);
  if (window === undefined) {
    return create(BudgetViewSchema, {
      budget: clone(BudgetSchema, budget),
    });
  }
  const usage = budgetUsageAtSnapshot(database, 
    budget,
    budgetWindowDigest(window),
    window,
    snapshotSequence);
  return budgetViewWithUsage(budget, window, usage);
}
