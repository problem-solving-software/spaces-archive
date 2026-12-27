/**
 * Ledger operations extracted from DurableSpaceLedgerRepository. Readonly
 * constructor fields are threaded as explicit parameters. Behaviour unchanged.
 */

import {
  Database,
} from "bun:sqlite";
import {
  equals,
} from "@bufbuild/protobuf";
import {
  createHash,
} from "node:crypto";
import type {
  Ask,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AskResolutionSchema,
  AskSchema,
  AskState,
  BudgetOverrideAllowanceSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentSessionSchema,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  askExpiryScheduleDigest,
  budgetDispatchOverrideDigest,
  budgetOverrideAllowanceSetDigest,
  budgetOverrideComponentAdjustmentDigest,
  budgetOverrideComponentDigest,
  bytesEqual,
  compareTimestamps,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  optionalMessageEquals,
  requireMessage,
  requireNarrowedRecoverySuccessor,
  samePricingBasis,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import {
  readExecutionLeaseBudgetBindingIdentitySetInsideTransaction,
  readExecutionLeaseAggregateBindingIdentitySetInsideTransaction,
  readExecutionLeasePricingBinding,
  executionLeaseHasBudgetInvalidation,
  budgetOverrideFundingStateBeforeInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import {
  BUDGET_OVERRIDE_SCHEMA_V36_SHA256,
} from "./durable-space-ledger.ts";
import {
  MAX_UINT64,
} from "./host-router.ts";

import {
  BUDGET_REPLAN_POLICY_V36_SHA256,
} from "./durable-space-ledger.ts";
import {
  readBudgetPreconsumeGenerationTeardownInsideTransaction,
} from "./dlo-budget-group3.ts";

export function validateAskBudgetOverrideStateInsideTransaction(
  database: Database): void {
  const marker = database.query(
    `SELECT schema_sha256 FROM budget_override_schema_state
     WHERE singleton = 1`).get() as { schema_sha256: SQLiteBlob } | null;
  if (
    marker === null ||
    !bytesEqual(marker.schema_sha256, BUDGET_OVERRIDE_SCHEMA_V36_SHA256)
  ) {
    throw new DurableLedgerInvariantError(
      "Budget override schema marker is invalid");
  }
  const schedules = database.query(
    `SELECT ask_uid, space_uid, raised_seq, expires_seconds,
            expires_nanos, expiry_behavior, default_option_key,
            resolved_seq, schedule_sha256
     FROM ask_expiry_schedule ORDER BY ask_uid`).all() as Array<{
    ask_uid: string;
    space_uid: string;
    raised_seq: SQLiteBlob;
    expires_seconds: number;
    expires_nanos: number;
    expiry_behavior: number;
    default_option_key: string | null;
    resolved_seq: SQLiteBlob | null;
    schedule_sha256: SQLiteBlob;
  }>;
  const schedulesByAsk = new Map(
    schedules.map((row) => [row.ask_uid, row] as const));
  const asks = database.query(
    "SELECT message FROM asks ORDER BY ask_uid").all() as Array<{ message: SQLiteBlob }>;
  const answeredBudgetAsks = new Map<string, Ask>();
  for (const row of asks) {
    const ask = decodeStoredCanonical(
      AskSchema,
      row.message,
      "stored Ask is invalid during override audit");
    const timed = ask.timeoutMs !== undefined || ask.expiresAt !== undefined;
    const schedule = schedulesByAsk.get(ask.askUid);
    if (timed !== (schedule !== undefined)) {
      throw new DurableLedgerInvariantError(
        "Ask expiry schedule coverage is incomplete");
    }
    if (schedule !== undefined) {
      const expiresAt = requireMessage(
        ask.expiresAt,
        "timed Ask.expires_at");
      const terminalAsk = ask.state !== AskState.PENDING;
      if (
        schedule.space_uid !== ask.spaceUid ||
        decodeSequence(schedule.raised_seq) !== ask.raisedSeq ||
        BigInt(schedule.expires_seconds) !== expiresAt.seconds ||
        schedule.expires_nanos !== expiresAt.nanos ||
        schedule.expiry_behavior !== ask.expiryBehavior ||
        (schedule.default_option_key ?? undefined) !== ask.defaultOptionKey ||
        !bytesEqual(
          schedule.schedule_sha256,
          askExpiryScheduleDigest(ask)) ||
        terminalAsk !== (schedule.resolved_seq !== null)
      ) {
        throw new DurableLedgerInvariantError(
          "Ask expiry schedule conflicts with its Ask");
      }
      if (schedule.resolved_seq !== null) {
        const envelopeRow = database.query(
          `SELECT envelope FROM space_ledger
           WHERE space_uid = ? AND seq = ?`).get(
          ask.spaceUid,
          schedule.resolved_seq) as { envelope: SQLiteBlob } | null;
        const envelope = envelopeRow === null
          ? undefined
          : decodeStoredCanonical(
            EventEnvelopeSchema,
            envelopeRow.envelope,
            "stored Ask resolution envelope is invalid");
        if (
          envelope?.event.case !== "ledger" ||
          envelope.event.value.event.case !== "askResolved" ||
          envelope.event.value.event.value.askUid !== ask.askUid ||
          envelope.event.value.event.value.state !== ask.state ||
          !optionalMessageEquals(
            AskResolutionSchema,
            envelope.event.value.event.value.resolution,
            ask.resolution)
        ) {
          throw new DurableLedgerInvariantError(
            "Ask expiry schedule lost its resolution event");
        }
      }
    }
    schedulesByAsk.delete(ask.askUid);
    if (
      ask.resolution?.outcome.case === "answer" &&
      ask.resolution.outcome.value.detail.case === "budget" &&
      ask.resolution.outcome.value.detail.value.appliedAllowances.length > 0
    ) {
      answeredBudgetAsks.set(ask.askUid, ask);
    }
  }
  if (schedulesByAsk.size !== 0) {
    throw new DurableLedgerInvariantError(
      "Ask expiry schedule references an unknown Ask");
  }
  const overrideRows = database.query(
    `SELECT ask_uid, budget_uid, dispatch_uid, space_uid,
            selected_option_key, budget_revision_count, window_key,
            allowance_message, resolved_seq, decision_change_seq,
            resolution_sha256, allowance_set_sha256, override_sha256
     FROM budget_dispatch_overrides
     ORDER BY ask_uid, budget_uid`).all() as Array<{
    ask_uid: string;
    budget_uid: string;
    dispatch_uid: string;
    space_uid: string;
    selected_option_key: string;
    budget_revision_count: number;
    window_key: SQLiteBlob;
    allowance_message: SQLiteBlob;
    resolved_seq: SQLiteBlob;
    decision_change_seq: SQLiteBlob;
    resolution_sha256: SQLiteBlob;
    allowance_set_sha256: SQLiteBlob;
    override_sha256: SQLiteBlob;
  }>;
  const overrideByKey = new Map<string, typeof overrideRows[number]>();
  for (const row of overrideRows) {
    const ask = answeredBudgetAsks.get(row.ask_uid);
    const allowance = decodeStoredCanonical(
      BudgetOverrideAllowanceSchema,
      row.allowance_message,
      "stored Budget override allowance is invalid");
    if (
      ask === undefined ||
      ask.dispatchUid !== row.dispatch_uid ||
      ask.spaceUid !== row.space_uid ||
      allowance.budgetUid !== row.budget_uid ||
      ask.resolution?.outcome.case !== "answer" ||
      ask.resolution.outcome.value.selectedOptionKey !==
        row.selected_option_key ||
      ask.resolution.outcome.value.detail.case !== "budget"
    ) {
      throw new DurableLedgerInvariantError(
        "Budget override conflicts with its resolved Ask");
    }
    const applied = ask.resolution.outcome.value.detail.value
      .appliedAllowances;
    const resolutionSha256 = createHash("sha256")
      .update(canonicalProtoBytes(AskResolutionSchema, ask.resolution))
      .digest();
    const allowanceSetSha256 = budgetOverrideAllowanceSetDigest(
      ask.askUid,
      row.dispatch_uid,
      row.selected_option_key,
      resolutionSha256,
      applied);
    const expected = budgetDispatchOverrideDigest({
      askUid: row.ask_uid,
      budgetUid: row.budget_uid,
      dispatchUid: row.dispatch_uid,
      spaceUid: row.space_uid,
      selectedOptionKey: row.selected_option_key,
      budgetRevisionCount: row.budget_revision_count,
      windowKey: row.window_key,
      allowanceBytes: row.allowance_message,
      resolvedSeq: decodeSequence(row.resolved_seq),
      decisionChangeSeq: row.decision_change_seq,
      resolutionSha256,
      allowanceSetSha256,
    });
    const resolvedEnvelopeRow = database.query(
      `SELECT envelope FROM space_ledger
       WHERE space_uid = ? AND seq = ?`).get(row.space_uid, row.resolved_seq) as {
      envelope: SQLiteBlob;
    } | null;
    const resolvedEnvelope = resolvedEnvelopeRow === null
      ? undefined
      : decodeStoredCanonical(
        EventEnvelopeSchema,
        resolvedEnvelopeRow.envelope,
        "stored Budget override resolution envelope is invalid");
    if (
      !applied.some((candidate) =>
        equals(BudgetOverrideAllowanceSchema, candidate, allowance)
      ) ||
      !bytesEqual(row.resolution_sha256, resolutionSha256) ||
      !bytesEqual(row.allowance_set_sha256, allowanceSetSha256) ||
      !bytesEqual(row.override_sha256, expected) ||
      resolvedEnvelope?.event.case !== "ledger" ||
      resolvedEnvelope.event.value.event.case !== "askResolved" ||
      resolvedEnvelope.event.value.event.value.askUid !== ask.askUid ||
      resolvedEnvelope.event.value.event.value.state !== AskState.ANSWERED ||
      !optionalMessageEquals(
        AskResolutionSchema,
        resolvedEnvelope.event.value.event.value.resolution,
        ask.resolution)
    ) {
      throw new DurableLedgerInvariantError(
        "Budget override digest or allowance set is invalid");
    }
    overrideByKey.set(
      `${row.ask_uid}\u0000${row.budget_uid}\u0000${row.dispatch_uid}`,
      row);
  }
  for (const ask of answeredBudgetAsks.values()) {
    const outcome = ask.resolution?.outcome;
    if (outcome?.case !== "answer") {
      throw new DurableLedgerInvariantError(
        "Budget override Ask lost its answer");
    }
    const detail = outcome.value.detail;
    if (detail.case !== "budget") continue;
    if (
      detail.value.appliedAllowances.some((allowance) =>
        !overrideByKey.has(
          `${ask.askUid}\u0000${allowance.budgetUid}\u0000${ask.dispatchUid}`)
      )
    ) {
      throw new DurableLedgerInvariantError(
        "resolved Budget Ask lost an override row");
    }
  }
  const components = database.query(
    `SELECT component.*, reservation.total_token_count,
            reservation.total_cost_micros,
            reservation.dispatch_uid AS reservation_dispatch_uid,
            reservation.cost_currency_ref AS reservation_currency_ref
     FROM budget_override_reservation_components AS component
     JOIN budget_reservations AS reservation
       ON reservation.budget_uid = component.budget_uid
      AND reservation.turn_uid = component.turn_uid
      AND reservation.budget_revision_count = component.budget_revision_count AND reservation.window_key = component.window_key AND reservation.reservation_sha256 = component.reservation_sha256
     ORDER BY component.ask_uid, component.budget_uid, component.turn_uid`).all() as Array<{
    budget_uid: string;
    turn_uid: string;
    ask_uid: string;
    dispatch_uid: string;
    budget_revision_count: number;
    window_key: SQLiteBlob;
    reservation_sha256: SQLiteBlob;
    override_sha256: SQLiteBlob;
    base_token_count: SQLiteBlob | null;
    allowance_token_count: SQLiteBlob | null;
    cost_currency_ref: string | null;
    base_cost_micros: SQLiteBlob | null;
    allowance_cost_micros: SQLiteBlob | null;
    component_sha256: SQLiteBlob;
    total_token_count: SQLiteBlob | null;
    total_cost_micros: SQLiteBlob | null;
    reservation_dispatch_uid: string;
    reservation_currency_ref: string | null;
  }>;
  const componentAllowanceTotals = new Map<string, {
    tokens: bigint;
    cost: bigint;
  }>();
  for (const row of components) {
    const baseTokens = row.base_token_count === null
      ? undefined
      : decodeSequence(row.base_token_count);
    const allowanceTokens = row.allowance_token_count === null
      ? undefined
      : decodeSequence(row.allowance_token_count);
    const baseCost = row.base_cost_micros === null
      ? undefined
      : decodeSequence(row.base_cost_micros);
    const allowanceCost = row.allowance_cost_micros === null
      ? undefined
      : decodeSequence(row.allowance_cost_micros);
    const override = overrideByKey.get(
      `${row.ask_uid}\u0000${row.budget_uid}\u0000${row.dispatch_uid}`);
    if (
      override === undefined ||
      !bytesEqual(override.override_sha256, row.override_sha256) ||
      override.budget_revision_count !== row.budget_revision_count ||
      !bytesEqual(override.window_key, row.window_key) ||
      row.dispatch_uid !== row.reservation_dispatch_uid ||
      row.cost_currency_ref !== row.reservation_currency_ref ||
      (row.total_token_count === null) !== (baseTokens === undefined) ||
      (row.total_cost_micros === null) !== (baseCost === undefined) ||
      (
        row.total_token_count !== null &&
        baseTokens! + allowanceTokens! !==
          decodeSequence(row.total_token_count)
      ) ||
      (
        row.total_cost_micros !== null &&
        baseCost! + allowanceCost! !==
          decodeSequence(row.total_cost_micros)
      ) ||
      ((allowanceTokens ?? 0n) === 0n &&
        (allowanceCost ?? 0n) === 0n)
    ) {
      throw new DurableLedgerInvariantError(
        "Budget override reservation component arithmetic is invalid");
    }
    const expected = budgetOverrideComponentDigest({
      askUid: row.ask_uid,
      budgetUid: row.budget_uid,
      dispatchUid: row.dispatch_uid,
      turnUid: row.turn_uid,
      budgetRevisionCount: row.budget_revision_count,
      windowKey: row.window_key,
      reservationSha256: row.reservation_sha256,
      overrideSha256: row.override_sha256,
      ...(baseTokens === undefined ? {} : { baseTokenCount: baseTokens }),
      ...(allowanceTokens === undefined
        ? {}
        : { allowanceTokenCount: allowanceTokens }),
      ...(row.cost_currency_ref === null
        ? {}
        : { currencyRef: row.cost_currency_ref }),
      ...(baseCost === undefined ? {} : { baseCostMicros: baseCost }),
      ...(allowanceCost === undefined
        ? {}
        : { allowanceCostMicros: allowanceCost }),
    });
    if (!bytesEqual(expected, row.component_sha256)) {
      throw new DurableLedgerInvariantError(
        "Budget override reservation component digest is invalid");
    }
    const overrideKey =
      `${row.ask_uid}\u0000${row.budget_uid}\u0000${row.dispatch_uid}`;
    const totals = componentAllowanceTotals.get(overrideKey) ?? {
      tokens: 0n,
      cost: 0n,
    };
    totals.tokens += allowanceTokens ?? 0n;
    totals.cost += allowanceCost ?? 0n;
    componentAllowanceTotals.set(overrideKey, totals);
  }
  for (const [key, totals] of componentAllowanceTotals) {
    const override = overrideByKey.get(key);
    if (override === undefined) {
      throw new DurableLedgerInvariantError(
        "Budget override component lost its allowance");
    }
    const allowance = decodeStoredCanonical(
      BudgetOverrideAllowanceSchema,
      override.allowance_message,
      "stored Budget override allowance is invalid");
    const caps = requireMessage(
      allowance.additionalCaps,
      "Budget override additional_caps");
    if (
      (caps.maximumTokenCount !== undefined &&
        totals.tokens > caps.maximumTokenCount) ||
      (caps.maximumCost !== undefined &&
        totals.cost > caps.maximumCost.amountMicros)
    ) {
      throw new DurableLedgerInvariantError(
        "Budget override components exceed the applied allowance");
    }
  }
  const missingComponentAdjustment = database.query(
    `SELECT adjustment.budget_uid, adjustment.turn_uid,
            adjustment.revision_count
     FROM budget_reservation_adjustments AS adjustment
     JOIN budget_override_reservation_components AS component
       ON component.budget_uid = adjustment.budget_uid AND component.turn_uid = adjustment.turn_uid AND component.budget_revision_count = adjustment.budget_revision_count
      AND component.window_key = adjustment.window_key
      AND component.reservation_sha256 = adjustment.reservation_sha256
     LEFT JOIN budget_override_component_adjustments AS split
       ON split.budget_uid = adjustment.budget_uid
      AND split.turn_uid = adjustment.turn_uid
      AND split.revision_count = adjustment.revision_count
     WHERE split.budget_uid IS NULL
     LIMIT 1`).get();
  if (missingComponentAdjustment !== null) {
    throw new DurableLedgerInvariantError(
      "Budget override replan lost its component adjustment");
  }
  const componentAdjustments = database.query(
    `SELECT split.*, adjustment.budget_revision_count, adjustment.window_key, adjustment.reservation_sha256,
            adjustment.old_remaining_token_count,
            adjustment.new_remaining_token_count,
            adjustment.old_remaining_cost_micros,
            adjustment.new_remaining_cost_micros,
            replan.policy_revision_sha256,
            reservation.remaining_token_count,
            reservation.remaining_cost_micros,
            reservation.released_at
     FROM budget_override_component_adjustments AS split
     JOIN budget_reservation_adjustments AS adjustment
       ON adjustment.budget_uid = split.budget_uid
      AND adjustment.turn_uid = split.turn_uid
      AND adjustment.revision_count = split.revision_count
     JOIN budget_cap_replans AS replan
       ON replan.budget_uid = split.budget_uid
      AND replan.revision_count = split.revision_count
      AND replan.change_seq = split.change_seq
     JOIN budget_reservations AS reservation
       ON reservation.budget_uid = adjustment.budget_uid AND reservation.turn_uid = adjustment.turn_uid AND reservation.budget_revision_count = adjustment.budget_revision_count
      AND reservation.window_key = adjustment.window_key AND reservation.reservation_sha256 = adjustment.reservation_sha256
     ORDER BY split.budget_uid, split.turn_uid, split.change_seq`).all() as Array<{
    budget_uid: string; turn_uid: string; budget_revision_count: number; window_key: SQLiteBlob; reservation_sha256: SQLiteBlob;
    revision_count: number;
    change_seq: SQLiteBlob;
    old_base_token_count: SQLiteBlob | null;
    new_base_token_count: SQLiteBlob | null;
    old_allowance_token_count: SQLiteBlob | null;
    new_allowance_token_count: SQLiteBlob | null;
    cost_currency_ref: string | null;
    old_base_cost_micros: SQLiteBlob | null;
    new_base_cost_micros: SQLiteBlob | null;
    old_allowance_cost_micros: SQLiteBlob | null;
    new_allowance_cost_micros: SQLiteBlob | null;
    adjustment_sha256: SQLiteBlob;
    old_remaining_token_count: SQLiteBlob | null;
    new_remaining_token_count: SQLiteBlob | null;
    old_remaining_cost_micros: SQLiteBlob | null;
    new_remaining_cost_micros: SQLiteBlob | null;
    policy_revision_sha256: SQLiteBlob;
    remaining_token_count: SQLiteBlob | null;
    remaining_cost_micros: SQLiteBlob | null;
    released_at: SQLiteBlob | null;
  }>;
  for (const row of componentAdjustments) {
    const decode = (value: SQLiteBlob | null) =>
      value === null ? undefined : decodeSequence(value);
    const oldBaseTokens = decode(row.old_base_token_count);
    const newBaseTokens = decode(row.new_base_token_count);
    const oldAllowanceTokens = decode(row.old_allowance_token_count);
    const newAllowanceTokens = decode(row.new_allowance_token_count);
    const oldBaseCost = decode(row.old_base_cost_micros);
    const newBaseCost = decode(row.new_base_cost_micros);
    const oldAllowanceCost = decode(row.old_allowance_cost_micros);
    const newAllowanceCost = decode(row.new_allowance_cost_micros);
    const oldTokens = decode(row.old_remaining_token_count);
    const newTokens = decode(row.new_remaining_token_count);
    const oldCost = decode(row.old_remaining_cost_micros);
    const newCost = decode(row.new_remaining_cost_micros);
    const prior = budgetOverrideFundingStateBeforeInsideTransaction(database,
      row.budget_uid, row.turn_uid, row.budget_revision_count,
      row.window_key, row.reservation_sha256, row.change_seq);
    const expectedDigest = budgetOverrideComponentAdjustmentDigest({
      budgetUid: row.budget_uid,
      turnUid: row.turn_uid,
      revisionCount: row.revision_count,
      changeSeq: row.change_seq,
      ...(oldTokens === undefined
        ? {}
        : {
          oldBaseTokens: oldBaseTokens!,
          newBaseTokens: newBaseTokens!,
          oldAllowanceTokens: oldAllowanceTokens!,
          newAllowanceTokens: newAllowanceTokens!,
        }),
      ...(oldCost === undefined
        ? {}
        : {
          currencyRef: row.cost_currency_ref!,
          oldBaseCost: oldBaseCost!,
          newBaseCost: newBaseCost!,
          oldAllowanceCost: oldAllowanceCost!,
          newAllowanceCost: newAllowanceCost!,
        }),
    });
    if (
      !bytesEqual(
        row.policy_revision_sha256,
        BUDGET_REPLAN_POLICY_V36_SHA256) ||
      prior === undefined ||
      (oldTokens === undefined) !== (oldBaseTokens === undefined) ||
      (oldTokens === undefined) !== (oldAllowanceTokens === undefined) ||
      (oldCost === undefined) !== (oldBaseCost === undefined) ||
      (oldCost === undefined) !== (oldAllowanceCost === undefined) ||
      (oldTokens ?? 0n) !==
        (oldBaseTokens ?? 0n) + (oldAllowanceTokens ?? 0n) ||
      (newTokens ?? 0n) !==
        (newBaseTokens ?? 0n) + (newAllowanceTokens ?? 0n) ||
      (oldCost ?? 0n) !==
        (oldBaseCost ?? 0n) + (oldAllowanceCost ?? 0n) ||
      (newCost ?? 0n) !==
        (newBaseCost ?? 0n) + (newAllowanceCost ?? 0n) ||
      (newBaseTokens ?? 0n) > (oldBaseTokens ?? 0n) ||
      (newAllowanceTokens ?? 0n) > (oldAllowanceTokens ?? 0n) ||
      (newBaseCost ?? 0n) > (oldBaseCost ?? 0n) ||
      (newAllowanceCost ?? 0n) > (oldAllowanceCost ?? 0n) ||
      (prior.baseTokens ?? 0n) !== (oldBaseTokens ?? 0n) ||
      (prior.allowanceTokens ?? 0n) !== (oldAllowanceTokens ?? 0n) ||
      (prior.baseCost ?? 0n) !== (oldBaseCost ?? 0n) ||
      (prior.allowanceCost ?? 0n) !== (oldAllowanceCost ?? 0n) ||
      !bytesEqual(row.adjustment_sha256, expectedDigest)
    ) {
      throw new DurableLedgerInvariantError(
        "Budget override component adjustment is invalid");
    }
  }
  const liveComponents = database.query(
    `SELECT component.budget_uid, component.turn_uid, component.budget_revision_count, component.window_key, component.reservation_sha256,
            reservation.remaining_token_count,
            reservation.remaining_cost_micros
     FROM budget_override_reservation_components AS component
     JOIN budget_reservations AS reservation
       ON reservation.budget_uid = component.budget_uid AND reservation.turn_uid = component.turn_uid
      AND reservation.budget_revision_count = component.budget_revision_count AND reservation.window_key = component.window_key
      AND reservation.reservation_sha256 = component.reservation_sha256
     WHERE reservation.released_at IS NULL
     ORDER BY component.budget_uid, component.turn_uid`).all() as Array<{
    budget_uid: string; turn_uid: string; budget_revision_count: number; window_key: SQLiteBlob; reservation_sha256: SQLiteBlob;
    remaining_token_count: SQLiteBlob | null;
    remaining_cost_micros: SQLiteBlob | null;
  }>;
  for (const row of liveComponents) {
    const state = budgetOverrideFundingStateBeforeInsideTransaction(database,
      row.budget_uid, row.turn_uid, row.budget_revision_count,
      row.window_key, row.reservation_sha256, encodeSequence(MAX_UINT64));
    if (
      state === undefined ||
      (row.remaining_token_count === null
        ? 0n
        : decodeSequence(row.remaining_token_count)) !==
        (state.baseTokens ?? 0n) + (state.allowanceTokens ?? 0n) ||
      (row.remaining_cost_micros === null
        ? 0n
        : decodeSequence(row.remaining_cost_micros)) !==
        (state.baseCost ?? 0n) + (state.allowanceCost ?? 0n)
    ) {
      throw new DurableLedgerInvariantError(
        "Budget override live funding projection is invalid");
    }
  }
}

export function validateStoredPreconsumeBudgetReplacementInsideTransaction(
  database: Database,
  predecessor: ExecutionLease,
  successor: ExecutionLease): void {
  requireNarrowedRecoverySuccessor(predecessor, successor);
  const predecessorFacts = database.query(
    `SELECT lease.state, lease.consumed_at,
            usage.execution_lease_uid AS usage_state,
            interruption.execution_lease_uid AS interruption_state,
            completion.execution_lease_uid AS completion_state,
            generation.execution_lease_uid AS generation_state
     FROM execution_leases AS lease
     LEFT JOIN execution_lease_usage_state AS usage
       ON usage.execution_lease_uid = lease.execution_lease_uid
     LEFT JOIN execution_lease_interruptions AS interruption
       ON interruption.execution_lease_uid = lease.execution_lease_uid
     LEFT JOIN execution_lease_completions AS completion
       ON completion.execution_lease_uid = lease.execution_lease_uid
     LEFT JOIN execution_lease_worker_generations AS generation
       ON generation.execution_lease_uid = lease.execution_lease_uid
     WHERE lease.execution_lease_uid = ?`).get(predecessor.executionLeaseUid) as {
    state: number;
    consumed_at: SQLiteBlob | null;
    usage_state: string | null;
    interruption_state: string | null;
    completion_state: string | null;
    generation_state: string | null;
  } | null;
  const invalidations = database.query(
    `SELECT budget_uid, turn_uid, budget_revision_count,
            window_key, reservation_sha256, prior_lease_state
     FROM execution_lease_budget_invalidations
     WHERE execution_lease_uid = ?
     ORDER BY budget_uid, revision_count`).all(predecessor.executionLeaseUid) as Array<{
    budget_uid: string;
    turn_uid: string;
    budget_revision_count: number;
    window_key: SQLiteBlob;
    reservation_sha256: SQLiteBlob;
    prior_lease_state: number;
  }>;
  const predecessorTeardown =
    predecessorFacts === null ||
      predecessorFacts.generation_state === null
    ? undefined
    : readBudgetPreconsumeGenerationTeardownInsideTransaction(database, 
      predecessor.executionLeaseUid);
  if (
    predecessorFacts === null ||
    predecessorFacts.state !== ExecutionLeaseState.REVOKED ||
    predecessorFacts.consumed_at !== null ||
    predecessorFacts.usage_state !== null ||
    predecessorFacts.interruption_state !== null ||
    predecessorFacts.completion_state !== null ||
    (
      predecessorFacts.generation_state !== null &&
      predecessorTeardown?.receipt === undefined
    ) ||
    invalidations.length === 0 ||
    invalidations.some(({ prior_lease_state }) =>
      prior_lease_state !== ExecutionLeaseState.ISSUED
    )
  ) {
    throw new DurableLedgerInvariantError(
      "pre-consume replacement predecessor is not quiescent");
  }
  const predecessorBindings =
    readExecutionLeaseBudgetBindingIdentitySetInsideTransaction(database, 
      predecessor.executionLeaseUid);
  const successorBindings =
    readExecutionLeaseBudgetBindingIdentitySetInsideTransaction(database, 
      successor.executionLeaseUid);
  const predecessorAggregateBindings =
    readExecutionLeaseAggregateBindingIdentitySetInsideTransaction(database, 
      predecessor.executionLeaseUid);
  const successorAggregateBindings =
    readExecutionLeaseAggregateBindingIdentitySetInsideTransaction(database, 
      successor.executionLeaseUid);
  const successorRow = database.query(
    `SELECT 1 FROM execution_leases WHERE execution_lease_uid = ?`).get(successor.executionLeaseUid);
  if (
    successorRow !== null &&
    (
      successorBindings.length !== predecessorBindings.length ||
      successorBindings.some((binding, index) => {
        const previous = predecessorBindings[index];
        return previous === undefined ||
          binding.budgetUid !== previous.budgetUid ||
          binding.budgetRevisionCount !==
            previous.budgetRevisionCount ||
          !bytesEqual(binding.windowKey, previous.windowKey) ||
          !bytesEqual(
            binding.reservationSha256,
            previous.reservationSha256);
      }) ||
      successorAggregateBindings.length !==
        predecessorAggregateBindings.length ||
      successorAggregateBindings.some((binding, index) => {
        const previous = predecessorAggregateBindings[index];
        return previous === undefined ||
          binding.limitKind !== previous.limitKind ||
          binding.dispatchUid !== previous.dispatchUid ||
          !bytesEqual(
            binding.reservationSha256,
            previous.reservationSha256) ||
          !bytesEqual(
            binding.allocationSha256,
            previous.allocationSha256);
      })
    )
  ) {
    throw new DurableLedgerInvariantError(
      "pre-consume replacement changed immutable Budget bindings");
  }
  const predecessorSession = readRequired(database, 
    "agent_sessions",
    "agent_session_uid",
    predecessor.agentSessionUid!,
    AgentSessionSchema);
  const predecessorPricing = readExecutionLeasePricingBinding(database, 
    predecessor,
    predecessorSession);
  if (successorRow !== null) {
    const successorPricing = readExecutionLeasePricingBinding(database, 
      successor,
      predecessorSession);
    if (!samePricingBasis(predecessorPricing, successorPricing)) {
      throw new DurableLedgerInvariantError(
        "pre-consume replacement changed immutable pricing");
    }
  }
}

export function validateBudgetPreconsumeGenerationTeardownsInsideTransaction(
  database: Database): void {
  const rows = database.query(
    `SELECT predecessor_execution_lease_uid
     FROM budget_preconsume_generation_teardown_requests
     ORDER BY predecessor_execution_lease_uid`).all() as Array<{ predecessor_execution_lease_uid: string }>;
  const leases = (database.query(
    "SELECT message FROM execution_leases ORDER BY execution_lease_uid").all() as Array<{ message: SQLiteBlob }>).map(({ message }) =>
    decodeStoredCanonical(
      ExecutionLeaseSchema,
      message,
      "stored ExecutionLease is invalid")
  );
  for (const row of rows) {
    const teardown =
      readBudgetPreconsumeGenerationTeardownInsideTransaction(database, 
        row.predecessor_execution_lease_uid);
    if (teardown === undefined) {
      throw new DurableLedgerInvariantError(
        "stored Budget pre-consume generation teardown disappeared");
    }
    const replacement = leases.find((lease) =>
      lease.predecessorExecutionLeaseUid ===
        row.predecessor_execution_lease_uid &&
      executionLeaseHasBudgetInvalidation(database, 
        row.predecessor_execution_lease_uid)
    );
    if (replacement !== undefined && teardown.receipt === undefined) {
      throw new DurableLedgerInvariantError(
        "stored Budget replacement lacks generation teardown receipt");
    }
    if (
      replacement?.issuedAt !== undefined &&
      teardown.receipt !== undefined &&
      compareTimestamps(
        replacement.issuedAt,
        teardown.receipt.recordedAt) < 0
    ) {
      throw new DurableLedgerInvariantError(
        "stored Budget replacement predates generation teardown");
    }
  }
}
