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
import {
  clone,
  create,
  equals,
} from "@bufbuild/protobuf";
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

import {
  DispatchStatus,
  DispatchSchema,
  MonetaryAmountSchema,
  TurnSchema,
  TurnStatus,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentSessionSchema,
  AgentSessionState,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";

import {
  BudgetSchema,
  BudgetViewSchema,
  BudgetWindowKind,
  BudgetWindowStateSchema,
  CurrencyUsageTotalSchema,
  UsageTotalsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  Budget,
  BudgetView,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  type ConcreteBudgetWindow,
} from "./host-budget-policy.ts";

import {
  BudgetAdmissionUsage,
  bigintMinimum,
  budgetFromResponse,
  budgetReplanChildSetDigest,
  bytesEqual,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  nullableBytesEqual,
  requireMessage,
  signedEntryValue,
  validateAgentTurnLeaseShape,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import {
  SQLiteBlob,
} from "./durable-space-ledger.ts";

export function budgetPreconsumeGenerationTeardownIdentityInsideTransaction(
  database: Database,
  predecessorExecutionLeaseUid: string,
  requireCurrentPristineExecution: boolean,
): {
  readonly predecessor: ExecutionLease;
  readonly workerGeneration: bigint;
  readonly allocatedAt: MessageShape<typeof TimestampSchema>;
  readonly predecessorLeaseSha256: Uint8Array;
  readonly invalidationSetSha256: Uint8Array;
} {
  const row = database.query(
    `SELECT lease.state, lease.message, lease.consumed_at,
            execution.current_execution_lease_uid,
            execution.last_progress_seq,
            usage.execution_lease_uid AS usage_state,
            interruption.execution_lease_uid AS interruption_state,
            completion.execution_lease_uid AS completion_state
     FROM execution_leases AS lease
     JOIN agent_turn_executions AS execution
       ON execution.turn_uid = lease.turn_uid
     LEFT JOIN execution_lease_usage_state AS usage
       ON usage.execution_lease_uid = lease.execution_lease_uid
     LEFT JOIN execution_lease_interruptions AS interruption
       ON interruption.execution_lease_uid = lease.execution_lease_uid
     LEFT JOIN execution_lease_completions AS completion
       ON completion.execution_lease_uid = lease.execution_lease_uid
     WHERE lease.execution_lease_uid = ?`,
  ).get(predecessorExecutionLeaseUid) as {
    state: number;
    message: SQLiteBlob;
    consumed_at: SQLiteBlob | null;
    current_execution_lease_uid: string;
    last_progress_seq: SQLiteBlob;
    usage_state: string | null;
    interruption_state: string | null;
    completion_state: string | null;
  } | null;
  if (
    row === null ||
    row.state !== ExecutionLeaseState.REVOKED ||
    row.consumed_at !== null ||
    row.usage_state !== null ||
    row.interruption_state !== null ||
    row.completion_state !== null
  ) {
    throw new DurableLedgerInvariantError(
      "Budget pre-consume generation teardown predecessor is not quiescent",
    );
  }
  const predecessor = decodeStoredCanonical(
    ExecutionLeaseSchema,
    row.message,
    "stored Budget pre-consume teardown predecessor is invalid",
  );
  validateAgentTurnLeaseShape(predecessor);
  const invalidations = database.query(
    `SELECT invalidation_sha256, prior_lease_state
     FROM execution_lease_budget_invalidations
     WHERE execution_lease_uid = ?
     ORDER BY budget_uid, revision_count`,
  ).all(predecessorExecutionLeaseUid) as Array<{
    invalidation_sha256: SQLiteBlob;
    prior_lease_state: number;
  }>;
  const accountingSuspension = database.query(
    `SELECT prior_lease_state, suspension_sha256
     FROM accounting_cap_sibling_suspensions
     WHERE execution_lease_uid = ?`,
  ).get(predecessorExecutionLeaseUid) as {
    prior_lease_state: number;
    suspension_sha256: SQLiteBlob;
  } | null;
  if (
    (
      invalidations.length === 0 &&
      accountingSuspension === null
    ) ||
    invalidations.some(({ prior_lease_state }) =>
      prior_lease_state !== ExecutionLeaseState.ISSUED
    ) ||
    (
      accountingSuspension !== null &&
      (
        accountingSuspension.prior_lease_state !==
          ExecutionLeaseState.ISSUED ||
        invalidations.length !== 0
      )
    )
  ) {
    throw new DurableLedgerInvariantError(
      "Budget pre-consume generation teardown lacks an issued invalidation",
    );
  }
  const generationRow = database.query(
    `SELECT worker_generation, allocated_at
     FROM execution_lease_worker_generations
     WHERE execution_lease_uid = ?
     ORDER BY worker_generation DESC LIMIT 1`,
  ).get(predecessorExecutionLeaseUid) as {
    worker_generation: SQLiteBlob;
    allocated_at: SQLiteBlob;
  } | null;
  if (generationRow === null) {
    throw new DurableLedgerInvariantError(
      "Budget pre-consume generation teardown lacks a Worker generation",
    );
  }
  const allocatedAt = decodeStoredCanonical(
    TimestampSchema,
    generationRow.allocated_at,
    "stored Budget pre-consume Worker allocation time is invalid",
  );
  const workerGeneration = decodeSequence(generationRow.worker_generation);
  if (workerGeneration === 0n) {
    throw new DurableLedgerInvariantError(
      "stored Budget pre-consume Worker generation is invalid",
    );
  }
  if (requireCurrentPristineExecution) {
    const session = readRequired(database, 
      "agent_sessions",
      "agent_session_uid",
      predecessor.agentSessionUid!,
      AgentSessionSchema,
    );
    const turn = readRequired(database, 
      "turns",
      "turn_uid",
      predecessor.turnUid!,
      TurnSchema,
    );
    const dispatch = readRequired(database, 
      "dispatches",
      "dispatch_uid",
      predecessor.dispatchUid!,
      DispatchSchema,
    );
    const sessionBinding = database.query(
      `SELECT 1 FROM agent_session_provider_bindings
       WHERE agent_session_uid = ?`,
    ).get(session.agentSessionUid);
    const turnBinding = database.query(
      "SELECT 1 FROM agent_turn_provider_bindings WHERE turn_uid = ?",
    ).get(turn.turnUid);
    if (
      row.current_execution_lease_uid !== predecessorExecutionLeaseUid ||
      decodeSequence(row.last_progress_seq) !== 0n ||
      (
        accountingSuspension === null
          ? session.state !== AgentSessionState.READY &&
            session.state !== AgentSessionState.STARTING
          : session.state !== AgentSessionState.DISCONNECTED
      ) ||
      session.providerSessionRef !== undefined ||
      sessionBinding !== null ||
      turnBinding !== null ||
      turn.status !== TurnStatus.QUEUED ||
      turn.parts.length !== 0 ||
      turn.startedAt !== undefined ||
      turn.completedAt !== undefined ||
      turn.providerRef !== undefined ||
      turn.modelRef !== undefined ||
      turn.usage !== undefined ||
      turn.error !== undefined ||
      turn.guardrail !== undefined ||
      dispatch.status !== DispatchStatus.RUNNING ||
      !dispatch.targets.some((target) =>
        target.turnUid === turn.turnUid &&
        target.participantUid === turn.participantUid &&
        target.turnStatus === TurnStatus.QUEUED
      )
    ) {
      throw new DurableLedgerInvariantError(
        "Budget pre-consume generation teardown lost its queued execution",
      );
    }
  }
  return {
    predecessor,
    workerGeneration,
    allocatedAt,
    predecessorLeaseSha256: createHash("sha256")
      .update(canonicalProtoBytes(ExecutionLeaseSchema, predecessor))
      .digest(),
    invalidationSetSha256: budgetReplanChildSetDigest(
      accountingSuspension === null
        ? "spaces.budget-preconsume-invalidation-set.v1"
        : "spaces.accounting-cap-preconsume-cutoff-set.v1",
      accountingSuspension === null
        ? invalidations.map(({ invalidation_sha256 }) =>
          Uint8Array.from(invalidation_sha256)
        )
        : [Uint8Array.from(accountingSuspension.suspension_sha256)],
    ),
  };
}

export function budgetUsageForAdmission(
  database: Database,
  budget: Budget,
  windowKey: Uint8Array,
  window: ConcreteBudgetWindow,
): BudgetAdmissionUsage {
  const windowRow = database.query(
    `SELECT kind, starts_at, ends_at, cost_currency_ref,
            spent_token_count, reserved_token_count,
            spent_cost_micros, reserved_cost_micros
     FROM budget_windows WHERE budget_uid = ? AND window_key = ?`,
  ).get(budget.budgetUid, windowKey) as {
    kind: number;
    starts_at: SQLiteBlob | null;
    ends_at: SQLiteBlob | null;
    cost_currency_ref: string | null;
    spent_token_count: SQLiteBlob;
    reserved_token_count: SQLiteBlob;
    spent_cost_micros: SQLiteBlob | null;
    reserved_cost_micros: SQLiteBlob | null;
  } | null;
  if (window.kind !== BudgetWindowKind.ROLLING) {
    if (windowRow === null) {
      return {
        spentTokens: 0n,
        reservedTokens: 0n,
        spentCostMicros: 0n,
        reservedCostMicros: 0n,
      };
    }
    const budgetCaps = requireMessage(budget.caps, "Budget.caps");
    const expectedStarts = window.startsAt === undefined
      ? null
      : canonicalProtoBytes(TimestampSchema, window.startsAt);
    const expectedEnds = window.endsAt === undefined
      ? null
      : canonicalProtoBytes(TimestampSchema, window.endsAt);
    if (
      windowRow.kind !== window.kind ||
      !nullableBytesEqual(windowRow.starts_at, expectedStarts) ||
      !nullableBytesEqual(windowRow.ends_at, expectedEnds) ||
      windowRow.cost_currency_ref !==
        (budgetCaps.maximumCost?.currencyRef ?? null)
    ) {
      throw new DurableLedgerInvariantError(
        "Budget concrete window mirror is invalid",
      );
    }
    const charges = database.query(
      `SELECT token_delta, token_delta_negative,
              cost_delta_micros, cost_delta_negative
       FROM budget_charge_entries
       WHERE budget_uid = ? AND window_key = ?`,
    ).all(budget.budgetUid, windowKey) as Array<{
      token_delta: SQLiteBlob;
      token_delta_negative: number;
      cost_delta_micros: SQLiteBlob | null;
      cost_delta_negative: number;
    }>;
    const reservations = database.query(
      `SELECT total_token_count, remaining_token_count,
              total_cost_micros, remaining_cost_micros
       FROM budget_reservations
       WHERE budget_uid = ? AND window_key = ? AND released_at IS NULL`,
    ).all(budget.budgetUid, windowKey) as Array<{
      total_token_count: SQLiteBlob | null;
      remaining_token_count: SQLiteBlob | null;
      total_cost_micros: SQLiteBlob | null;
      remaining_cost_micros: SQLiteBlob | null;
    }>;
    let reservedTokens = 0n;
    let reservedCostMicros = 0n;
    for (const reservation of reservations) {
      const totalTokens = reservation.total_token_count === null
        ? 0n
        : decodeSequence(reservation.total_token_count);
      const remainingTokens = reservation.remaining_token_count === null
        ? 0n
        : decodeSequence(reservation.remaining_token_count);
      const totalCost = reservation.total_cost_micros === null
        ? 0n
        : decodeSequence(reservation.total_cost_micros);
      const remainingCost = reservation.remaining_cost_micros === null
        ? 0n
        : decodeSequence(reservation.remaining_cost_micros);
      if (remainingTokens > totalTokens || remainingCost > totalCost) {
        throw new DurableLedgerInvariantError(
          "Budget reservation remaining amount exceeds its total",
        );
      }
      reservedTokens += remainingTokens;
      reservedCostMicros += remainingCost;
    }
    const spentTokens = charges.reduce(
      (sum, row) =>
        sum + signedEntryValue(
          row.token_delta,
          row.token_delta_negative,
        ),
      0n,
    );
    const spentCostMicros = charges.reduce(
      (sum, row) =>
        sum +
        (row.cost_delta_micros === null
          ? 0n
          : signedEntryValue(
            row.cost_delta_micros,
            row.cost_delta_negative,
          )),
      0n,
    );
    if (
      decodeSequence(windowRow.spent_token_count) !== spentTokens ||
      decodeSequence(windowRow.reserved_token_count) !== reservedTokens ||
      (windowRow.spent_cost_micros === null
        ? 0n
        : decodeSequence(windowRow.spent_cost_micros)) !== spentCostMicros ||
      (windowRow.reserved_cost_micros === null
        ? 0n
        : decodeSequence(windowRow.reserved_cost_micros)) !==
        reservedCostMicros
    ) {
      throw new DurableLedgerInvariantError(
        "Budget concrete window counters are inconsistent",
      );
    }
    return {
      spentTokens,
      reservedTokens,
      spentCostMicros,
      reservedCostMicros,
    };
  }
  const starts = requireMessage(window.startsAt, "rolling window starts_at");
  const ends = requireMessage(window.endsAt, "rolling window ends_at");
  const charges = database.query(
    `SELECT token_delta, token_delta_negative,
            cost_delta_micros, cost_delta_negative
     FROM budget_charge_entries
     WHERE budget_uid = ?
       AND (
         occurred_seconds > ? OR
         (occurred_seconds = ? AND occurred_nanos > ?)
       )
       AND (
         occurred_seconds < ? OR
         (occurred_seconds = ? AND occurred_nanos <= ?)
       )`,
  ).all(
    budget.budgetUid,
    Number(starts.seconds),
    Number(starts.seconds),
    starts.nanos,
    Number(ends.seconds),
    Number(ends.seconds),
    ends.nanos,
  ) as Array<{
    token_delta: SQLiteBlob;
    token_delta_negative: number;
    cost_delta_micros: SQLiteBlob | null;
    cost_delta_negative: number;
  }>;
  const live = database.query(
    `SELECT total_token_count, remaining_token_count,
            cost_currency_ref, total_cost_micros, remaining_cost_micros
     FROM budget_reservations
     WHERE budget_uid = ? AND released_at IS NULL`,
  ).all(budget.budgetUid) as Array<{
    total_token_count: SQLiteBlob | null;
    remaining_token_count: SQLiteBlob | null;
    cost_currency_ref: string | null;
    total_cost_micros: SQLiteBlob | null;
    remaining_cost_micros: SQLiteBlob | null;
  }>;
  const caps = requireMessage(budget.caps, "Budget.caps");
  const expectedCurrency = caps.maximumCost?.currencyRef ?? null;
  for (const charge of charges) {
    if (
      (charge.cost_delta_micros === null) !==
        (expectedCurrency === null)
    ) {
      throw new DurableLedgerInvariantError(
        "rolling Budget charge components are inconsistent",
      );
    }
  }
  for (const reservation of live) {
    const totalTokens = reservation.total_token_count === null
      ? undefined
      : decodeSequence(reservation.total_token_count);
    const remainingTokens = reservation.remaining_token_count === null
      ? undefined
      : decodeSequence(reservation.remaining_token_count);
    const totalCost = reservation.total_cost_micros === null
      ? undefined
      : decodeSequence(reservation.total_cost_micros);
    const remainingCost = reservation.remaining_cost_micros === null
      ? undefined
      : decodeSequence(reservation.remaining_cost_micros);
    if (
      (totalTokens === undefined) !==
        (caps.maximumTokenCount === undefined) ||
      (remainingTokens === undefined) !== (totalTokens === undefined) ||
      reservation.cost_currency_ref !== expectedCurrency ||
      (totalCost === undefined) !== (expectedCurrency === null) ||
      (remainingCost === undefined) !== (totalCost === undefined) ||
      (
        totalTokens !== undefined &&
        remainingTokens !== undefined &&
        remainingTokens > totalTokens
      ) ||
      (
        totalCost !== undefined &&
        remainingCost !== undefined &&
        remainingCost > totalCost
      )
    ) {
      throw new DurableLedgerInvariantError(
        "rolling Budget reservation components are inconsistent",
      );
    }
  }
  return {
    spentTokens: charges.reduce(
      (sum, row) =>
        sum + signedEntryValue(
          row.token_delta,
          row.token_delta_negative,
        ),
      0n,
    ),
    reservedTokens: live.reduce(
      (sum, row) =>
        sum +
        (row.remaining_token_count === null
          ? 0n
          : decodeSequence(row.remaining_token_count)),
      0n,
    ),
    spentCostMicros: charges.reduce(
      (sum, row) =>
        sum +
        (row.cost_delta_micros === null
          ? 0n
          : signedEntryValue(
            row.cost_delta_micros,
            row.cost_delta_negative,
          )),
      0n,
    ),
    reservedCostMicros: live.reduce(
      (sum, row) =>
        sum +
        (row.remaining_cost_micros === null
          ? 0n
          : decodeSequence(row.remaining_cost_micros)),
      0n,
    ),
  };
}

export function budgetUsageAtSnapshot(
  database: Database,
  budget: Budget,
  windowKey: Uint8Array,
  window: ConcreteBudgetWindow,
  snapshotSequence: bigint,
): BudgetAdmissionUsage {
  const snapshot = encodeSequence(snapshotSequence);
  const rolling = window.kind === BudgetWindowKind.ROLLING;
  const starts = rolling
    ? requireMessage(window.startsAt, "rolling window starts_at")
    : undefined;
  const ends = rolling
    ? requireMessage(window.endsAt, "rolling window ends_at")
    : undefined;
  const charges = (rolling
    ? database.query(
      `SELECT turn_uid, reservation_sha256, token_delta,
              token_delta_negative, cost_currency_ref, cost_delta_micros,
              cost_delta_negative
       FROM budget_charge_entries
       WHERE budget_uid = ? AND change_seq <= ?
         AND (
           occurred_seconds > ? OR
           (occurred_seconds = ? AND occurred_nanos > ?)
         )
         AND (
           occurred_seconds < ? OR
           (occurred_seconds = ? AND occurred_nanos <= ?)
         )`,
    ).iterate(
      budget.budgetUid,
      snapshot,
      Number(starts!.seconds),
      Number(starts!.seconds),
      starts!.nanos,
      Number(ends!.seconds),
      Number(ends!.seconds),
      ends!.nanos,
    )
    : database.query(
      `SELECT turn_uid, reservation_sha256, token_delta,
              token_delta_negative, cost_currency_ref, cost_delta_micros,
              cost_delta_negative
       FROM budget_charge_entries
       WHERE budget_uid = ? AND window_key = ? AND change_seq <= ?`,
    ).iterate(budget.budgetUid, windowKey, snapshot)) as Iterable<{
      turn_uid: string;
      reservation_sha256: SQLiteBlob;
      token_delta: SQLiteBlob;
      token_delta_negative: number;
      cost_currency_ref: string | null;
      cost_delta_micros: SQLiteBlob | null;
      cost_delta_negative: number;
    }>;
  const reservations = (rolling
    ? database.query(
      `SELECT turn_uid, budget_revision_count, window_key, reservation_sha256, total_token_count,
              cost_currency_ref, total_cost_micros
       FROM budget_reservations
       WHERE budget_uid = ? AND created_change_seq <= ?
         AND (
           released_change_seq IS NULL OR released_change_seq > ?
         )`,
    ).iterate(budget.budgetUid, snapshot, snapshot)
    : database.query(
      `SELECT turn_uid, budget_revision_count, window_key, reservation_sha256, total_token_count,
              cost_currency_ref, total_cost_micros
       FROM budget_reservations
       WHERE budget_uid = ? AND window_key = ?
         AND created_change_seq <= ?
         AND (
           released_change_seq IS NULL OR released_change_seq > ?
         )`,
    ).iterate(
      budget.budgetUid,
      windowKey,
      snapshot,
      snapshot,
    )) as Iterable<{
      turn_uid: string;
      budget_revision_count: number; window_key: SQLiteBlob;
      reservation_sha256: SQLiteBlob;
      total_token_count: SQLiteBlob | null;
      cost_currency_ref: string | null;
      total_cost_micros: SQLiteBlob | null;
    }>;
  const caps = requireMessage(budget.caps, "Budget.caps");
  const expectedCurrency = caps.maximumCost?.currencyRef ?? null;
  let spentTokens = 0n;
  let spentCostMicros = 0n;
  for (const charge of charges) {
    if (
      charge.cost_currency_ref !== expectedCurrency ||
      (charge.cost_delta_micros === null) !==
        (expectedCurrency === null)
    ) {
      throw new DurableLedgerInvariantError(
        "Budget snapshot charge currency is inconsistent",
      );
    }
    const tokens = signedEntryValue(
      charge.token_delta,
      charge.token_delta_negative,
    );
    const costMicros = charge.cost_delta_micros === null
      ? 0n
      : signedEntryValue(
        charge.cost_delta_micros,
        charge.cost_delta_negative,
      );
    spentTokens += tokens;
    spentCostMicros += costMicros;
  }
  let reservedTokens = 0n;
  let reservedCostMicros = 0n;
  for (const reservation of reservations) {
    if (
      reservation.cost_currency_ref !== expectedCurrency ||
      (reservation.total_cost_micros === null) !==
        (expectedCurrency === null)
    ) {
      throw new DurableLedgerInvariantError(
        "Budget snapshot reservation currency is inconsistent",
      );
    }
    const totalTokens = reservation.total_token_count === null
      ? 0n
      : decodeSequence(reservation.total_token_count);
    const totalCostMicros = reservation.total_cost_micros === null
      ? 0n
      : decodeSequence(reservation.total_cost_micros);
    let chargedTokens = 0n;
    let chargedCostMicros = 0n;
    const consumed = database.query(
      `SELECT token_delta, token_delta_negative,
              cost_currency_ref, cost_delta_micros, cost_delta_negative
       FROM budget_charge_entries
       WHERE budget_uid = ? AND turn_uid = ? AND budget_revision_count = ? AND window_key = ?
         AND reservation_sha256 = ? AND change_seq <= ?
       ORDER BY change_seq`,
    ).iterate(
      budget.budgetUid, reservation.turn_uid, reservation.budget_revision_count,
      reservation.window_key, reservation.reservation_sha256, snapshot,
    ) as Iterable<{
      token_delta: SQLiteBlob;
      token_delta_negative: number;
      cost_currency_ref: string | null;
      cost_delta_micros: SQLiteBlob | null;
      cost_delta_negative: number;
    }>;
    for (const charge of consumed) {
      if (
        charge.cost_currency_ref !== expectedCurrency ||
        (charge.cost_delta_micros === null) !==
          (expectedCurrency === null)
      ) {
        throw new DurableLedgerInvariantError(
          "Budget snapshot charge currency is inconsistent",
        );
      }
      chargedTokens += signedEntryValue(
        charge.token_delta,
        charge.token_delta_negative,
      );
      chargedCostMicros += charge.cost_delta_micros === null
        ? 0n
        : signedEntryValue(
          charge.cost_delta_micros,
          charge.cost_delta_negative,
        );
    }
    let adjustedTokens = 0n;
    let adjustedCostMicros = 0n;
    const adjustments = database.query(
      `SELECT cost_currency_ref, released_token_count,
              released_cost_micros
       FROM budget_reservation_adjustments
       WHERE budget_uid = ? AND turn_uid = ? AND budget_revision_count = ? AND window_key = ?
         AND reservation_sha256 = ? AND change_seq <= ?
       ORDER BY change_seq`,
    ).iterate(
      budget.budgetUid, reservation.turn_uid, reservation.budget_revision_count,
      reservation.window_key, reservation.reservation_sha256, snapshot,
    ) as Iterable<{
      cost_currency_ref: string | null;
      released_token_count: SQLiteBlob;
      released_cost_micros: SQLiteBlob;
    }>;
    for (const adjustment of adjustments) {
      if (adjustment.cost_currency_ref !== expectedCurrency) {
        throw new DurableLedgerInvariantError(
          "Budget snapshot adjustment currency is inconsistent",
        );
      }
      adjustedTokens += decodeSequence(
        adjustment.released_token_count,
      );
      adjustedCostMicros += decodeSequence(
        adjustment.released_cost_micros,
      );
    }
    const unavailableTokens = chargedTokens + adjustedTokens;
    const unavailableCostMicros = chargedCostMicros + adjustedCostMicros;
    reservedTokens += unavailableTokens >= totalTokens
      ? 0n
      : totalTokens - unavailableTokens;
    reservedCostMicros += unavailableCostMicros >= totalCostMicros
      ? 0n
      : totalCostMicros - unavailableCostMicros;
  }
  return {
    spentTokens,
    reservedTokens,
    spentCostMicros,
    reservedCostMicros,
  };
}

export function budgetRequestReplay<Desc extends DescMessage>(
  database: Database,
  principalUid: string,
  method: string,
  idempotencyKey: string,
  requestBytes: Uint8Array,
  responseSchema: Desc,
): MessageShape<Desc> | undefined {
  const row = database.query(
    `SELECT request_sha256, request, response_type, response_sha256, response,
            budget_uid, revision_count, change_seq
     FROM budget_request_journal
     WHERE principal_uid = ? AND method = ? AND idempotency_key = ?`,
  ).get(principalUid, method, idempotencyKey) as {
    request_sha256: SQLiteBlob;
    request: SQLiteBlob;
    response_type: string;
    response_sha256: SQLiteBlob;
    response: SQLiteBlob;
    budget_uid: string;
    revision_count: number;
    change_seq: SQLiteBlob;
  } | null;
  if (row === null) return undefined;
  const expectedRequestSha256 = createHash("sha256").update(requestBytes).digest();
  if (
    !bytesEqual(row.request, requestBytes) ||
    !bytesEqual(row.request_sha256, expectedRequestSha256) ||
    row.response_type !== responseSchema.typeName ||
    !bytesEqual(
      row.response_sha256,
      createHash("sha256").update(row.response).digest(),
    )
  ) {
    throw new DurableLedgerInvariantError(
      "Budget idempotency replay conflicts",
    );
  }
  const revision = database.query(
    `SELECT message, change_seq FROM budget_revisions
     WHERE budget_uid = ? AND revision_count = ?`,
  ).get(row.budget_uid, row.revision_count) as {
    message: SQLiteBlob;
    change_seq: SQLiteBlob;
  } | null;
  if (
    revision === null ||
    !bytesEqual(revision.change_seq, row.change_seq)
  ) {
    throw new DurableLedgerInvariantError(
      "Budget idempotency replay lost its revision",
    );
  }
  const response = decodeStoredCanonical(
    responseSchema,
    row.response,
    "stored Budget response is invalid",
  );
  const historical = decodeStoredCanonical(
    BudgetSchema,
    revision.message,
    "stored Budget revision is invalid",
  );
  const responseBudget = budgetFromResponse(response);
  if (
    responseBudget === undefined ||
    !equals(BudgetSchema, responseBudget, historical)
  ) {
    throw new DurableLedgerInvariantError(
      "stored Budget response conflicts with its revision",
    );
  }
  return response;
}

export function budgetHasLiveReservations(
  database: Database,
  budgetUid: string): boolean {
  return database.query(
    `SELECT 1 FROM budget_reservations
     WHERE budget_uid = ? AND released_at IS NULL LIMIT 1`,
  ).get(budgetUid) !== null;
}

export function budgetHasCharges(
  database: Database,
  budgetUid: string): boolean {
  return database.query(
    `SELECT 1 FROM budget_charge_entries
     WHERE budget_uid = ? LIMIT 1`,
  ).get(budgetUid) !== null;
}

export function budgetOverrideFundingStateBeforeInsideTransaction(
  database: Database,
  budgetUid: string, turnUid: string, budgetRevisionCount: number,
  windowKey: Uint8Array, reservationSha256: Uint8Array,
  beforeChangeSeq: Uint8Array,
): {
  baseTokens?: bigint;
  allowanceTokens?: bigint;
  baseCost?: bigint;
  allowanceCost?: bigint;
} | undefined {
  const initial = database.query(
    `SELECT base_token_count, allowance_token_count,
            base_cost_micros, allowance_cost_micros
     FROM budget_override_reservation_components
     WHERE budget_uid = ? AND turn_uid = ? AND budget_revision_count = ? AND window_key = ? AND reservation_sha256 = ?`,
  ).get(budgetUid, turnUid, budgetRevisionCount, windowKey, reservationSha256) as {
    base_token_count: SQLiteBlob | null;
    allowance_token_count: SQLiteBlob | null;
    base_cost_micros: SQLiteBlob | null;
    allowance_cost_micros: SQLiteBlob | null;
  } | null;
  if (initial === null) return undefined;
  const latest = database.query(
    `SELECT component_adjustment.change_seq, new_base_token_count,
            new_allowance_token_count, new_base_cost_micros,
            new_allowance_cost_micros
     FROM budget_override_component_adjustments AS component_adjustment
     JOIN budget_reservation_adjustments AS history
       ON history.budget_uid = component_adjustment.budget_uid
      AND history.turn_uid = component_adjustment.turn_uid
      AND history.revision_count = component_adjustment.revision_count
     WHERE history.budget_uid = ? AND history.turn_uid = ?
       AND history.budget_revision_count = ? AND history.window_key = ?
       AND history.reservation_sha256 = ? AND component_adjustment.change_seq < ?
     ORDER BY component_adjustment.change_seq DESC LIMIT 1`,
  ).get(budgetUid, turnUid, budgetRevisionCount, windowKey,
    reservationSha256, beforeChangeSeq) as {
    change_seq: SQLiteBlob;
    new_base_token_count: SQLiteBlob | null;
    new_allowance_token_count: SQLiteBlob | null;
    new_base_cost_micros: SQLiteBlob | null;
    new_allowance_cost_micros: SQLiteBlob | null;
  } | null;
  let baseTokens = (latest?.new_base_token_count ??
    initial.base_token_count) === null
    ? undefined
    : decodeSequence(
      (latest?.new_base_token_count ?? initial.base_token_count)!,
    );
  let allowanceTokens = (latest?.new_allowance_token_count ??
    initial.allowance_token_count) === null
    ? undefined
    : decodeSequence(
      (latest?.new_allowance_token_count ??
        initial.allowance_token_count)!,
    );
  let baseCost = (latest?.new_base_cost_micros ??
    initial.base_cost_micros) === null
    ? undefined
    : decodeSequence(
      (latest?.new_base_cost_micros ?? initial.base_cost_micros)!,
    );
  let allowanceCost = (latest?.new_allowance_cost_micros ??
    initial.allowance_cost_micros) === null
    ? undefined
    : decodeSequence(
      (latest?.new_allowance_cost_micros ??
        initial.allowance_cost_micros)!,
    );
  const baseTokenCapacity = baseTokens;
  const allowanceTokenCapacity = allowanceTokens;
  const baseCostCapacity = baseCost;
  const allowanceCostCapacity = allowanceCost;
  const clauses = ["budget_uid = ?", "turn_uid = ?", "budget_revision_count = ?",
    "window_key = ?", "reservation_sha256 = ?", "change_seq < ?"];
  const parameters: Array<string | number | Uint8Array> = [
    budgetUid, turnUid, budgetRevisionCount, windowKey, reservationSha256, beforeChangeSeq];
  if (latest !== null) {
    clauses.push("change_seq > ?");
    parameters.push(latest.change_seq);
  }
  const charges = database.query(
    `SELECT token_delta, token_delta_negative,
            cost_delta_micros, cost_delta_negative
     FROM budget_charge_entries
     WHERE ${clauses.join(" AND ")}
     ORDER BY change_seq, revision_count`,
  ).all(...parameters) as Array<{
    token_delta: SQLiteBlob;
    token_delta_negative: number;
    cost_delta_micros: SQLiteBlob | null;
    cost_delta_negative: number;
  }>;
  for (const charge of charges) {
    let tokens = signedEntryValue(
      charge.token_delta,
      charge.token_delta_negative,
    );
    if (baseTokens !== undefined && allowanceTokens !== undefined) {
      if (tokens >= 0n) {
        const fromBase = bigintMinimum(tokens, baseTokens);
        baseTokens -= fromBase;
        tokens -= fromBase;
        allowanceTokens -= bigintMinimum(tokens, allowanceTokens);
      } else {
        let restored = -tokens;
        const allowanceRestore = bigintMinimum(
          restored,
          allowanceTokenCapacity! - allowanceTokens,
        );
        allowanceTokens += allowanceRestore;
        restored -= allowanceRestore;
        baseTokens += bigintMinimum(
          restored,
          baseTokenCapacity! - baseTokens,
        );
      }
    }
    let cost = charge.cost_delta_micros === null
      ? 0n
      : signedEntryValue(
        charge.cost_delta_micros,
        charge.cost_delta_negative,
      );
    if (baseCost !== undefined && allowanceCost !== undefined) {
      if (cost >= 0n) {
        const fromBase = bigintMinimum(cost, baseCost);
        baseCost -= fromBase;
        cost -= fromBase;
        allowanceCost -= bigintMinimum(cost, allowanceCost);
      } else {
        let restored = -cost;
        const allowanceRestore = bigintMinimum(
          restored,
          allowanceCostCapacity! - allowanceCost,
        );
        allowanceCost += allowanceRestore;
        restored -= allowanceRestore;
        baseCost += bigintMinimum(
          restored,
          baseCostCapacity! - baseCost,
        );
      }
    }
  }
  return {
    ...(baseTokens === undefined ? {} : { baseTokens }),
    ...(allowanceTokens === undefined ? {} : { allowanceTokens }),
    ...(baseCost === undefined ? {} : { baseCost }),
    ...(allowanceCost === undefined ? {} : { allowanceCost }),
  };
}

export function budgetHasLiveReservationForTurn(
  database: Database,
  turnUid: string): boolean {
  return database.query(
    `SELECT 1 FROM budget_reservations
     WHERE turn_uid = ? AND released_at IS NULL LIMIT 1`,
  ).get(turnUid) !== null;
}

export function budgetViewWithUsage(
  budget: Budget,
  window: ConcreteBudgetWindow,
  usage: BudgetAdmissionUsage,
): BudgetView {
  const caps = requireMessage(budget.caps, "Budget.caps");
  const usedTokens = usage.spentTokens + usage.reservedTokens;
  const usedCost = usage.spentCostMicros + usage.reservedCostMicros;
  const remainingTokens = caps.maximumTokenCount === undefined
    ? undefined
    : usedTokens >= caps.maximumTokenCount
    ? 0n
    : caps.maximumTokenCount - usedTokens;
  const remainingCost = caps.maximumCost === undefined
    ? undefined
    : usedCost >= caps.maximumCost.amountMicros
    ? 0n
    : caps.maximumCost.amountMicros - usedCost;
  const tokenDeficit = caps.maximumTokenCount === undefined ||
      usedTokens <= caps.maximumTokenCount
    ? undefined
    : usedTokens - caps.maximumTokenCount;
  const costDeficit = caps.maximumCost === undefined ||
      usedCost <= caps.maximumCost.amountMicros
    ? undefined
    : usedCost - caps.maximumCost.amountMicros;
  return create(BudgetViewSchema, {
    budget: clone(BudgetSchema, budget),
    currentWindow: create(BudgetWindowStateSchema, {
      ...(window.startsAt === undefined
        ? {}
        : { startsAt: clone(TimestampSchema, window.startsAt) }),
      ...(window.endsAt === undefined
        ? {}
        : { endsAt: clone(TimestampSchema, window.endsAt) }),
      spent: create(UsageTotalsSchema, {
        promptTokenCount: usage.spentTokens,
        ...(caps.maximumCost === undefined
          ? {}
          : {
            costs: [create(CurrencyUsageTotalSchema, {
              currencyRef: caps.maximumCost.currencyRef,
              amountMicros: usage.spentCostMicros,
            })],
          }),
      }),
      reserved: create(UsageTotalsSchema, {
        estimatedCompletionTokenCount: usage.reservedTokens,
        ...(caps.maximumCost === undefined
          ? {}
          : {
            costs: [create(CurrencyUsageTotalSchema, {
              currencyRef: caps.maximumCost.currencyRef,
              estimatedAmountMicros: usage.reservedCostMicros,
            })],
          }),
      }),
      remainingCaps: create(UsageCapsSchema, {
        ...(remainingTokens === undefined
          ? {}
          : { maximumTokenCount: remainingTokens }),
        ...(caps.maximumCost === undefined || remainingCost === undefined
          ? {}
          : {
            maximumCost: create(MonetaryAmountSchema, {
              currencyRef: caps.maximumCost.currencyRef,
              amountMicros: remainingCost,
            }),
          }),
      }),
      deficit: create(UsageCapsSchema, {
        ...(tokenDeficit === undefined
          ? {}
          : { maximumTokenCount: tokenDeficit }),
        ...(caps.maximumCost === undefined || costDeficit === undefined
          ? {}
          : {
            maximumCost: create(MonetaryAmountSchema, {
              currencyRef: caps.maximumCost.currencyRef,
              amountMicros: costDeficit,
            }),
          }),
      }),
    }),
  });
}
