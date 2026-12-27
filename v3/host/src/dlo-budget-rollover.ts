import { Database } from "bun:sqlite";
import { clone, create, type MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  BudgetExceededSchema,
  BudgetLimitKind,
  BudgetViolationSchema,
  DispatchSchema,
  MonetaryAmountSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { BudgetSchema, BudgetState, BudgetWindowKind } from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { concreteHostBudgetWindow, hostBudgetMatches, type ConcreteBudgetWindow } from "./host-budget-policy.ts";
import {
  budgetWindowDigest,
  bytesEqual,
  compareTimestamps,
  costQuantity,
  decodeSequence,
  decodeStoredCanonical,
  requireMessage,
  timestamp,
  tokenQuantity,
  type BudgetReservationPlan,
} from "./durable-space-ledger-support.ts";
import { DurableBudgetRolloverExceededError, DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import type { SQLiteBlob } from "./durable-host-security-utils.ts";
import { readRequired } from "./durable-space-ledger-kernel.ts";
import { budgetUsageForAdmission } from "./durable-space-ledger-validators.ts";
import { insertBudgetReservationInsideTransaction } from "./dlo-budget-group4.ts";
import { releaseBudgetReservationsForTurnBudgetsInsideTransaction } from "./dlo-budget-release.ts";
import { budgetAdmissionRolloverDigest, budgetLiveReservationSetDigest } from "./dls-budget-rollover.ts";
import {
  rolloverReservationPlan,
  type ExpectedLiveReservationSet,
  type RolloverReservationRow,
} from "./dlo-budget-rollover-plan.ts";

export interface BudgetAdmissionPlanRolloverRow {
  readonly turn_uid: string;
  readonly dispatch_uid: string;
  readonly participant_uid: string;
  readonly provider_ref: string;
  readonly model_ref: string;
  readonly reservation_set_sha256: SQLiteBlob;
  readonly admitted_at: SQLiteBlob;
  readonly plan_sha256: SQLiteBlob;
}

function liveReservationRows(database: Database, turnUid: string): RolloverReservationRow[] {
  return database.query(
    `SELECT reservation.budget_uid, reservation.dispatch_uid,
            reservation.budget_revision_count, reservation.window_key,
            reservation.admitted_at, reservation.total_token_count,
            reservation.remaining_token_count, reservation.cost_currency_ref,
            reservation.total_cost_micros, reservation.remaining_cost_micros,
            reservation.reservation_sha256, reservation.created_change_seq,
            window.kind, window.starts_at, window.ends_at
     FROM budget_reservations AS reservation
     JOIN budget_windows AS window
       ON window.budget_uid = reservation.budget_uid
      AND window.window_key = reservation.window_key
     WHERE reservation.turn_uid = ? AND reservation.released_at IS NULL
     ORDER BY reservation.budget_uid`,
  ).all(turnUid) as RolloverReservationRow[];
}

export function liveBudgetReservationSetDigestInsideTransaction(
  database: Database,
  turnUid: string,
): Uint8Array {
  return budgetLiveReservationSetDigest(liveReservationRows(database, turnUid).map((row) => {
    const revision = database.query(
      `SELECT message FROM budget_revisions
       WHERE budget_uid = ? AND revision_count = ?`,
    ).get(row.budget_uid, row.budget_revision_count) as { message: SQLiteBlob } | null;
    if (revision === null) {
      throw new DurableLedgerInvariantError("live reservation lost its Budget revision");
    }
    return {
      reservation: rolloverReservationPlan(row, revision.message, turnUid),
      admittedAt: decodeStoredCanonical(
        TimestampSchema,
        row.admitted_at,
        "stored live reservation admission time is invalid",
      ),
    };
  }));
}

export function findStaleBudgetReservationsForTurnInsideTransaction(
  database: Database,
  turnUid: string,
  now: Date,
): readonly RolloverReservationRow[] {
  const validationAt = timestamp(now);
  return liveReservationRows(database, turnUid).filter((row) =>
    row.kind !== BudgetWindowKind.ROLLING &&
    row.ends_at !== null &&
    compareTimestamps(
      validationAt,
      decodeStoredCanonical(
        TimestampSchema,
        row.ends_at,
        "stored rollover window end is invalid",
      ),
    ) >= 0
  );
}

export function requireUnrolledBudgetReservationWindow(
  validationAt: MessageShape<typeof TimestampSchema>,
  window: ConcreteBudgetWindow,
): void {
  if (
    window.kind !== BudgetWindowKind.ROLLING &&
    window.endsAt !== undefined &&
    compareTimestamps(validationAt, window.endsAt) >= 0
  ) {
    throw new DurableLedgerInvariantError(
      "ExecutionLease Budget reservation window has rolled over",
    );
  }
}

export function expectedLiveReservationSetInsideTransaction(
  database: Database,
  turnUid: string,
  plan: Pick<
    BudgetAdmissionPlanRolloverRow,
    "reservation_set_sha256" | "admitted_at" | "plan_sha256"
  >,
): ExpectedLiveReservationSet {
  const admittedAtByBudget = new Map<string, MessageShape<typeof TimestampSchema>>();
  const initialAt = decodeStoredCanonical(
    TimestampSchema,
    plan.admitted_at,
    "stored Budget admission time is invalid",
  );
  for (const row of database.query(
    `SELECT budget_uid FROM budget_reservations
     WHERE turn_uid = ?
     GROUP BY budget_uid ORDER BY budget_uid`,
  ).all(turnUid) as Array<{ budget_uid: string }>) {
    admittedAtByBudget.set(row.budget_uid, initialAt);
  }
  let expectedSet = Uint8Array.from(plan.reservation_set_sha256);
  let expectedCount = 0;
  const rollovers = database.query(
    `SELECT rollover_count, plan_sha256, rolled_at,
            predecessor_set_sha256, successor_set_sha256, rollover_sha256
     FROM budget_admission_rollovers
     WHERE turn_uid = ? ORDER BY rollover_count`,
  ).all(turnUid) as Array<{
    rollover_count: number;
    plan_sha256: SQLiteBlob;
    rolled_at: SQLiteBlob;
    predecessor_set_sha256: SQLiteBlob;
    successor_set_sha256: SQLiteBlob;
    rollover_sha256: SQLiteBlob;
  }>;
  for (const rollover of rollovers) {
    expectedCount += 1;
    const rolledAt = decodeStoredCanonical(
      TimestampSchema,
      rollover.rolled_at,
      "stored Budget rollover time is invalid",
    );
    if (
      rollover.rollover_count !== expectedCount ||
      !bytesEqual(rollover.plan_sha256, plan.plan_sha256) ||
      !bytesEqual(rollover.predecessor_set_sha256, expectedSet) ||
      !bytesEqual(
        budgetAdmissionRolloverDigest({
          planSha256: rollover.plan_sha256,
          rolloverCount: rollover.rollover_count,
          predecessorSetSha256: rollover.predecessor_set_sha256,
          successorSetSha256: rollover.successor_set_sha256,
          rolledAt,
        }),
        rollover.rollover_sha256,
      )
    ) {
      throw new DurableLedgerInvariantError(
        "Budget admission rollover digest chain is invalid",
      );
    }
    const children = database.query(
      `SELECT budget_uid, successor_reservation_sha256
       FROM budget_reservation_rollovers
       WHERE turn_uid = ? AND rollover_count = ? ORDER BY budget_uid`,
    ).all(turnUid, expectedCount) as Array<{
      budget_uid: string;
      successor_reservation_sha256: SQLiteBlob | null;
    }>;
    if (children.length === 0) {
      throw new DurableLedgerInvariantError("Budget admission rollover has no children");
    }
    for (const child of children) {
      if (child.successor_reservation_sha256 === null) {
        admittedAtByBudget.delete(child.budget_uid);
      } else {
        admittedAtByBudget.set(child.budget_uid, rolledAt);
      }
    }
    expectedSet = Uint8Array.from(rollover.successor_set_sha256);
  }
  return {
    setSha256: expectedSet,
    admittedAtByBudget,
    nextRolloverCount: rollovers.length + 1,
    admittedAtFor(budgetUid) {
      const value = admittedAtByBudget.get(budgetUid);
      if (value === undefined) {
        throw new DurableLedgerInvariantError(
          "live Budget reservation is absent from the rollover chain",
        );
      }
      return value;
    },
  };
}

export function rolloverStaleBudgetReservationsForTurnInsideTransaction(
  database: Database,
  turnUid: string,
  now: Date,
): { readonly rolloverCount: number; readonly rolloverSha256: Uint8Array } | undefined {
  const stale = findStaleBudgetReservationsForTurnInsideTransaction(database, turnUid, now);
  if (stale.length === 0) return undefined;
  const plan = database.query(
    `SELECT turn_uid, dispatch_uid, participant_uid, provider_ref, model_ref,
            reservation_set_sha256, admitted_at, plan_sha256
     FROM dispatch_target_admission_plans WHERE turn_uid = ?`,
  ).get(turnUid) as BudgetAdmissionPlanRolloverRow | null;
  if (plan === null) {
    throw new DurableLedgerInvariantError("stale Budget reservation lost its admission plan");
  }
  const expected = expectedLiveReservationSetInsideTransaction(database, turnUid, plan);
  const dispatch = readRequired(
    database,
    "dispatches",
    "dispatch_uid",
    plan.dispatch_uid,
    DispatchSchema,
  );
  const rolledAt = timestamp(now);
  const successors = new Map<string, BudgetReservationPlan>();
  const violations: MessageShape<typeof BudgetViolationSchema>[] = [];
  for (const row of stale) {
    const totalTokens = row.total_token_count === null
      ? undefined
      : decodeSequence(row.total_token_count);
    const remainingTokens = row.remaining_token_count === null
      ? undefined
      : decodeSequence(row.remaining_token_count);
    const totalCost = row.total_cost_micros === null
      ? undefined
      : decodeSequence(row.total_cost_micros);
    const remainingCost = row.remaining_cost_micros === null
      ? undefined
      : decodeSequence(row.remaining_cost_micros);
    if (
      (totalTokens !== undefined && remainingTokens! > totalTokens) ||
      (totalCost !== undefined && remainingCost! > totalCost) ||
      database.query(
        `SELECT 1 FROM budget_charge_entries
         WHERE budget_uid = ? AND turn_uid = ? AND budget_revision_count = ? AND window_key = ? AND reservation_sha256 = ?
         LIMIT 1`,
      ).get(row.budget_uid, turnUid, row.budget_revision_count, row.window_key, row.reservation_sha256) !== null
    ) {
      throw new DurableLedgerInvariantError(
        "stale Budget reservation was consumed before execution start",
      );
    }
    const rolloverTokens = remainingTokens;
    const rolloverCost = remainingCost;
    const currentRow = database.query(
      "SELECT message FROM budgets WHERE budget_uid = ?",
    ).get(row.budget_uid) as { message: SQLiteBlob } | null;
    if (currentRow === null) {
      throw new DurableLedgerInvariantError("stale reservation Budget is missing");
    }
    const current = decodeStoredCanonical(
      BudgetSchema,
      currentRow.message,
      "stored current rollover Budget is invalid",
    );
    const matches = current.state === BudgetState.ACTIVE && hostBudgetMatches(
      requireMessage(current.scope, "Budget.scope"),
      {
        spaceUid: dispatch.spaceUid,
        participantUid: plan.participant_uid,
        ...(dispatch.autonomySessionUid === undefined
          ? {}
          : { autonomySessionUid: dispatch.autonomySessionUid }),
        providerRef: plan.provider_ref,
        modelRef: plan.model_ref,
      },
    );
    const window = matches
      ? concreteHostBudgetWindow(
        requireMessage(current.window, "Budget.window"),
        now,
      )
      : undefined;
    if (window === undefined) continue;
    const caps = requireMessage(current.caps, "Budget.caps");
    const windowKey = budgetWindowDigest(window);
    const usage = budgetUsageForAdmission(database, current, windowKey, window);
    if (rolloverTokens !== undefined) {
      if (caps.maximumTokenCount === undefined) {
        throw new DurableLedgerInvariantError(
          "current Budget removed a reserved token component",
        );
      }
      if (usage.spentTokens + usage.reservedTokens + rolloverTokens > caps.maximumTokenCount) {
        violations.push(create(BudgetViolationSchema, {
          budgetUid: current.budgetUid,
          limitKind: BudgetLimitKind.TOKEN_COUNT,
          spent: tokenQuantity(usage.spentTokens),
          reserved: tokenQuantity(usage.reservedTokens),
          requested: tokenQuantity(rolloverTokens),
          limit: tokenQuantity(caps.maximumTokenCount),
          ...(window.endsAt === undefined ? {} : { windowEndsAt: clone(TimestampSchema, window.endsAt) }),
        }));
      }
    }
    if (rolloverCost !== undefined) {
      if (caps.maximumCost === undefined) {
        throw new DurableLedgerInvariantError(
          "current Budget removed a reserved cost component",
        );
      }
      if (row.cost_currency_ref !== caps.maximumCost.currencyRef) {
        violations.push(create(BudgetViolationSchema, {
          budgetUid: current.budgetUid,
          limitKind: BudgetLimitKind.UNPRICED_COST,
          spent: costQuantity(caps.maximumCost.currencyRef, usage.spentCostMicros),
          reserved: costQuantity(caps.maximumCost.currencyRef, usage.reservedCostMicros),
          limit: costQuantity(caps.maximumCost.currencyRef, caps.maximumCost.amountMicros),
          ...(window.endsAt === undefined ? {} : { windowEndsAt: clone(TimestampSchema, window.endsAt) }),
        }));
      } else if (usage.spentCostMicros + usage.reservedCostMicros + rolloverCost > caps.maximumCost.amountMicros) {
        violations.push(create(BudgetViolationSchema, {
          budgetUid: current.budgetUid,
          limitKind: BudgetLimitKind.COST,
          spent: costQuantity(caps.maximumCost.currencyRef, usage.spentCostMicros),
          reserved: costQuantity(caps.maximumCost.currencyRef, usage.reservedCostMicros),
          requested: costQuantity(caps.maximumCost.currencyRef, rolloverCost),
          limit: costQuantity(caps.maximumCost.currencyRef, caps.maximumCost.amountMicros),
          ...(window.endsAt === undefined ? {} : { windowEndsAt: clone(TimestampSchema, window.endsAt) }),
        }));
      }
    }
    successors.set(row.budget_uid, {
      budget: current,
      dispatchUid: plan.dispatch_uid,
      turnUid,
      window,
      windowKey,
      caps: create(UsageCapsSchema, {
        ...(rolloverTokens === undefined ? {} : { maximumTokenCount: rolloverTokens }),
        ...(rolloverCost === undefined
          ? {}
          : {
            maximumCost: create(MonetaryAmountSchema, {
              currencyRef: row.cost_currency_ref!,
              amountMicros: rolloverCost,
            }),
          }),
      }),
    });
  }
  if (violations.length > 0) {
    throw new DurableBudgetRolloverExceededError(create(BudgetExceededSchema, {
      dispatchUid: plan.dispatch_uid,
      violations,
    }));
  }
  const released = releaseBudgetReservationsForTurnBudgetsInsideTransaction(
    database,
    turnUid,
    stale.map(({ budget_uid }) => budget_uid),
    rolledAt,
  );
  for (const successor of successors.values()) {
    insertBudgetReservationInsideTransaction(database, successor, rolledAt);
  }
  const liveRows = liveReservationRows(database, turnUid);
  const successorSetSha256 = liveBudgetReservationSetDigestInsideTransaction(database, turnUid);
  const rolloverCount = expected.nextRolloverCount;
  const rolloverSha256 = budgetAdmissionRolloverDigest({
    planSha256: plan.plan_sha256,
    rolloverCount,
    predecessorSetSha256: expected.setSha256,
    successorSetSha256,
    rolledAt,
  });
  database.query(
    `INSERT INTO budget_admission_rollovers(
       turn_uid, rollover_count, plan_sha256, rolled_at,
       predecessor_set_sha256, successor_set_sha256, rollover_sha256
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    turnUid,
    rolloverCount,
    plan.plan_sha256,
    canonicalProtoBytes(TimestampSchema, rolledAt),
    expected.setSha256,
    successorSetSha256,
    rolloverSha256,
  );
  for (const predecessor of stale) {
    const successor = liveRows.find(({ budget_uid }) => budget_uid === predecessor.budget_uid);
    const release = released.find(({ budgetUid }) => budgetUid === predecessor.budget_uid)!;
    database.query(
      `INSERT INTO budget_reservation_rollovers(
         turn_uid, rollover_count, budget_uid,
         predecessor_budget_revision_count, predecessor_window_key,
         predecessor_reservation_sha256, successor_budget_revision_count,
         successor_window_key, successor_reservation_sha256,
         released_change_seq, created_change_seq
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      turnUid,
      rolloverCount,
      predecessor.budget_uid,
      predecessor.budget_revision_count,
      predecessor.window_key,
      predecessor.reservation_sha256,
      successor?.budget_revision_count ?? null,
      successor?.window_key ?? null,
      successor?.reservation_sha256 ?? null,
      release.releasedChangeSeq,
      successor?.created_change_seq ?? null,
    );
  }
  return { rolloverCount, rolloverSha256 };
}
