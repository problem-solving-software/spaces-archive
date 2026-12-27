/**
 * Ledger operations extracted from DurableSpaceLedgerRepository. Readonly
 * constructor fields are threaded as explicit parameters. Behaviour unchanged.
 */

import {
  Database,
} from "bun:sqlite";
import {
  create,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import type {
  Ask,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AskExpirySchema,
  AskExpiryBehavior,
  AskResolutionSchema,
  AskSchema,
  AskState,
  TurnSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type {
  BudgetDraft,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";

import {
  BudgetSchema,
  BudgetState,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  Budget,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  concreteHostBudgetWindow,
  hostBudgetMatches,
} from "./host-budget-policy.ts";
import {
  BudgetReservationPlan,
  ExecutionLeaseBudgetAdmission,
  budgetReservationDigest,
  compareTimestamps,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  requireMessage,
  terminal,
  timestamp,
  validateBudgetReservationCaps,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
  DurableBudgetCapacityError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import {
  releaseDispatchAggregateAllocationsForTurnInsideTransaction,
  nextBudgetChangeSequenceInsideTransaction,
  validateStoredBudgetMirrors,
} from "./durable-space-ledger-validators.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  AskStorageLimits,
  BudgetStorageLimits,
} from "./durable-space-ledger.ts";
import {
  ZERO_SEQUENCE,
} from "./durable-space-ledger.ts";

import {
  resolveBlockedBudgetDenialInsideTransaction,
} from "./dlo-budget-group3.ts";
import {
  releaseBudgetReservationsForTurnBudgetsInsideTransaction,
} from "./dlo-budget-release.ts";

export function insertExecutionLeaseBudgetBindingsInsideTransaction(
  database: Database,
  executionLeaseUid: string,
  turnUid: string,
  admission: ExecutionLeaseBudgetAdmission): void {
  const createdChangeSeq = admission.bindings.length === 0
    ? undefined
    : nextBudgetChangeSequenceInsideTransaction(database);
  for (const binding of admission.bindings) {
    database.query(
      `INSERT INTO execution_lease_budget_bindings(
         execution_lease_uid, budget_uid, turn_uid,
         budget_revision_count, window_key, reservation_sha256
       ) VALUES (?, ?, ?, ?, ?, ?)`).run(
      executionLeaseUid,
      binding.budgetUid,
      turnUid,
      binding.budgetRevisionCount,
      binding.windowKey,
      binding.reservationSha256);
    database.query(
      `INSERT INTO execution_lease_budget_binding_lifecycle(
         execution_lease_uid, budget_uid, turn_uid,
         budget_revision_count, window_key, reservation_sha256,
         created_change_seq
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      executionLeaseUid,
      binding.budgetUid,
      turnUid,
      binding.budgetRevisionCount,
      binding.windowKey,
      binding.reservationSha256,
      createdChangeSeq!);
  }
  for (const binding of admission.aggregateBindings) {
    database.query(
      `INSERT INTO execution_lease_aggregate_bindings(
         execution_lease_uid, limit_kind, dispatch_uid, turn_uid,
         aggregate_reservation_sha256, allocation_sha256,
         binding_sha256
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      executionLeaseUid,
      binding.limitKind,
      binding.dispatchUid,
      turnUid,
      binding.reservationSha256,
      binding.allocationSha256,
      binding.bindingSha256);
  }
}

export function requireBudgetScopeMoveCapacityInsideTransaction(
  database: Database,
  budgetStorageLimits: BudgetStorageLimits,
  current: Budget,
  draft: BudgetDraft): void {
  const currentScope = requireMessage(current.scope, "Budget.scope");
  const nextScope = requireMessage(draft.scope, "BudgetDraft.scope");
  if (
    nextScope.container.case !== "spaceUid" ||
    (
      currentScope.container.case === "spaceUid" &&
      currentScope.container.value === nextScope.container.value
    )
  ) {
    return;
  }
  requireBudgetSpaceCapacityInsideTransaction(database, budgetStorageLimits, 
    nextScope.container.value,
    current.budgetUid);
}

export function matchingBudgetsForAdmission(
  database: Database,
  context: {
    readonly spaceUid: string;
    readonly participantUid: string;
    readonly autonomySessionUid?: string;
    readonly providerRef: string;
    readonly modelRef: string;
  },
  at: Date): Budget[] {
  const budgets = (database.query(
    `SELECT message FROM budgets
     WHERE state = ? AND (container_kind = 1 OR space_uid = ?)
     ORDER BY budget_uid`).all(BudgetState.ACTIVE, context.spaceUid) as Array<{
    message: SQLiteBlob;
  }>).map(({ message }) => {
    const budget = decodeStoredCanonical(
      BudgetSchema,
      message,
      "stored Budget is invalid during admission");
    validateStoredBudgetMirrors(database, budget);
    return budget;
  });
  return budgets.filter((budget) =>
    hostBudgetMatches(
      requireMessage(budget.scope, "Budget.scope"),
      context) &&
    concreteHostBudgetWindow(
        requireMessage(budget.window, "Budget.window"),
        at) !== undefined
  );
}

export function sweepBudgetReservationsInsideTransaction(
  database: Database,
  sweptAt: MessageShape<typeof TimestampSchema>): void {
  const rows = database.query(
    `SELECT pending.turn_uid, turn.message
     FROM (
       SELECT turn_uid FROM budget_reservations
       WHERE released_at IS NULL
       UNION
       SELECT turn_uid FROM dispatch_target_aggregate_allocations
       WHERE released_at IS NULL
     ) AS pending
     LEFT JOIN turns AS turn ON turn.turn_uid = pending.turn_uid
     ORDER BY pending.turn_uid`).all() as Array<{
    turn_uid: string;
    message: SQLiteBlob | null;
  }>;
  for (const row of rows) {
    if (row.message === null) {
      throw new DurableLedgerInvariantError(
        "Budget reservation references a missing Turn");
    }
    const turn = decodeStoredCanonical(
      TurnSchema,
      row.message,
      "stored Budget reservation Turn is invalid");
    if (terminal(turn.status)) {
      releaseBudgetReservationsForTurnInsideTransaction(database, 
        row.turn_uid,
        sweptAt);
    }
  }
  database.query(
    `UPDATE budget_accounting_state
     SET last_sweep_at = ? WHERE singleton = 1`).run(canonicalProtoBytes(TimestampSchema, sweptAt));
  database.query(
    `UPDATE dispatch_aggregate_accounting_state
     SET last_sweep_at = ? WHERE singleton = 1`).run(canonicalProtoBytes(TimestampSchema, sweptAt));
}

export function requireBudgetCreateCapacityInsideTransaction(
  database: Database,
  budgetStorageLimits: BudgetStorageLimits,
  draft: BudgetDraft): void {
  const hostCount = (
    database.query(
      "SELECT COUNT(*) AS count FROM budgets").get() as { count: number }
  ).count;
  if (hostCount >= budgetStorageLimits.maxBudgetsPerHost) {
    throw new DurableBudgetCapacityError(
      "max_budgets_per_host",
      budgetStorageLimits.maxBudgetsPerHost);
  }
  const scope = requireMessage(draft.scope, "BudgetDraft.scope");
  if (scope.container.case !== "spaceUid") return;
  requireBudgetSpaceCapacityInsideTransaction(database, budgetStorageLimits, 
    scope.container.value,
    undefined);
}

export function requireBudgetSpaceCapacityInsideTransaction(
  database: Database,
  budgetStorageLimits: BudgetStorageLimits,
  spaceUid: string,
  excludingBudgetUid: string | undefined): void {
  const count = excludingBudgetUid === undefined
    ? (
      database.query(
        `SELECT COUNT(*) AS count FROM budgets
         WHERE container_kind = 2 AND space_uid = ?`).get(spaceUid) as { count: number }
    ).count
    : (
      database.query(
        `SELECT COUNT(*) AS count FROM budgets
         WHERE container_kind = 2 AND space_uid = ?
           AND budget_uid != ?`).get(spaceUid, excludingBudgetUid) as { count: number }
    ).count;
  if (count >= budgetStorageLimits.maxBudgetsPerSpace) {
    throw new DurableBudgetCapacityError(
      "max_budgets_per_space",
      budgetStorageLimits.maxBudgetsPerSpace,
      spaceUid);
  }
}

export function expireBlockedBudgetAskInsideTransaction(
  database: Database,
  askStorageLimits: AskStorageLimits,
  boardEventMaxFrameBytes: number | undefined,
  clock: () => Date,
  ask: Ask,
  at: Date): { ask: Ask; envelopes: EventEnvelope[] } {
  if (
    ask.expiresAt === undefined ||
    compareTimestamps(ask.expiresAt, timestamp(at)) > 0 ||
    ask.expiryBehavior !== AskExpiryBehavior.RESOLVE_DEFAULT ||
    ask.defaultOptionKey !== "deny"
  ) {
    throw new DurableLedgerInvariantError(
      "Budget Ask is not eligible for default expiry");
  }
  const resolution = create(AskResolutionSchema, {
    outcome: {
      case: "expiry",
      value: create(AskExpirySchema, {
        appliedDefaultOptionKey: "deny",
        reason: "timeout",
      }),
    },
    resolvedAt: timestamp(at),
  });
  const envelopes = resolveBlockedBudgetDenialInsideTransaction(database, askStorageLimits, boardEventMaxFrameBytes, clock, 
    ask,
    AskState.EXPIRED,
    resolution,
    undefined,
    at);
  return {
    ask: readRequired(database, "asks", "ask_uid", ask.askUid, AskSchema),
    envelopes,
  };
}

export function insertBudgetReservationInsideTransaction(
  database: Database,
  reservation: BudgetReservationPlan,
  admittedAt: MessageShape<typeof TimestampSchema>): void {
  const caps = reservation.caps;
  validateBudgetReservationCaps(caps);
  const budgetCaps = requireMessage(
    reservation.budget.caps,
    "Budget.caps");
  const changeSeq = nextBudgetChangeSequenceInsideTransaction(database);
  database.query(
    `INSERT INTO budget_windows(
       budget_uid, window_key, kind, starts_at, ends_at,
       spent_token_count, reserved_token_count, cost_currency_ref,
       spent_cost_micros, reserved_cost_micros, updated_change_seq
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(budget_uid, window_key) DO NOTHING`).run(
    reservation.budget.budgetUid,
    reservation.windowKey,
    reservation.window.kind,
    reservation.window.startsAt === undefined
      ? null
      : canonicalProtoBytes(TimestampSchema, reservation.window.startsAt),
    reservation.window.endsAt === undefined
      ? null
      : canonicalProtoBytes(TimestampSchema, reservation.window.endsAt),
    ZERO_SEQUENCE,
    ZERO_SEQUENCE,
    budgetCaps.maximumCost?.currencyRef ?? null,
    budgetCaps.maximumCost === undefined ? null : ZERO_SEQUENCE,
    budgetCaps.maximumCost === undefined ? null : ZERO_SEQUENCE,
    changeSeq);
  const digest = budgetReservationDigest(reservation, admittedAt);
  database.query(
    `INSERT INTO budget_reservations(
       budget_uid, turn_uid, dispatch_uid, budget_revision_count,
       window_key, admitted_at, total_token_count,
       remaining_token_count, cost_currency_ref, total_cost_micros,
       remaining_cost_micros, reservation_sha256, created_change_seq
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    reservation.budget.budgetUid,
    reservation.turnUid,
    reservation.dispatchUid,
    reservation.budget.revisionCount,
    reservation.windowKey,
    canonicalProtoBytes(TimestampSchema, admittedAt),
    caps.maximumTokenCount === undefined
      ? null
      : encodeSequence(caps.maximumTokenCount),
    caps.maximumTokenCount === undefined
      ? null
      : encodeSequence(caps.maximumTokenCount),
    caps.maximumCost?.currencyRef ?? null,
    caps.maximumCost === undefined
      ? null
      : encodeSequence(caps.maximumCost.amountMicros),
    caps.maximumCost === undefined
      ? null
      : encodeSequence(caps.maximumCost.amountMicros),
    digest,
    changeSeq);
  const current = database.query(
    `SELECT reserved_token_count, reserved_cost_micros
     FROM budget_windows WHERE budget_uid = ? AND window_key = ?`).get(
    reservation.budget.budgetUid,
    reservation.windowKey) as {
    reserved_token_count: SQLiteBlob;
    reserved_cost_micros: SQLiteBlob | null;
  };
  database.query(
    `UPDATE budget_windows
     SET reserved_token_count = ?, reserved_cost_micros = ?,
         updated_change_seq = ?
     WHERE budget_uid = ? AND window_key = ?`).run(
    encodeSequence(
      decodeSequence(current.reserved_token_count) +
        (caps.maximumTokenCount ?? 0n)),
    current.reserved_cost_micros === null
      ? null
      : encodeSequence(
        decodeSequence(current.reserved_cost_micros) +
          (caps.maximumCost?.amountMicros ?? 0n)),
    changeSeq,
    reservation.budget.budgetUid,
    reservation.windowKey);
}

export function releaseBudgetReservationsForTurnInsideTransaction(
  database: Database,
  turnUid: string,
  releasedAt: MessageShape<typeof TimestampSchema>): void {
  releaseBudgetReservationsForTurnBudgetsInsideTransaction(
    database, turnUid, undefined, releasedAt);
  releaseDispatchAggregateAllocationsForTurnInsideTransaction(database, 
    turnUid,
    releasedAt);
}

export function requireBudgetThresholdCapacity(
  budgetStorageLimits: BudgetStorageLimits,
  draft: BudgetDraft): void {
  if (
    draft.warningThresholdPercents.length >
      budgetStorageLimits.maxWarningThresholdCount
  ) {
    throw new DurableBudgetCapacityError(
      "max_warning_threshold_count",
      budgetStorageLimits.maxWarningThresholdCount);
  }
}
