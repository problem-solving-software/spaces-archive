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
  anyPack,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  createHash,
} from "node:crypto";
import type {
  Ask,
  UsageCaps,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AskResolutionSchema,
  AskResolvedEventSchema,
  AskState,
  BudgetExceededSchema,
  BudgetLimitKind,
  BudgetViolationSchema,
  DispatchStatus,
  DispatchStatusChangedSchema,
  DispatchTargetSchema,
  DispatchSchema,
  MonetaryAmountSchema,
  SpaceLedgerEventSchema,
  TurnSchema,
  TurnStatus,
  TurnRejectedSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type {
  Participant,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import {
  BudgetSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  Budget,
  UsageAttributionRevision,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  concreteHostBudgetWindow,
  intersectHostUsageCaps,
} from "./host-budget-policy.ts";
import {
  BudgetAdmissionUsage,
  BudgetReservationPlan,
  BudgetTargetAdmissionEvaluation,
  SignedTurnUsageDelta,
  abs,
  aggregateDispatchStatus,
  budgetWindowDigest,
  bytesEqual,
  canonicalBudgetPreconsumeGenerationTeardownReceipt,
  canonicalBudgetPreconsumeGenerationTeardownRequest,
  compareTimestamps,
  compareUtf8,
  costQuantity,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  encodeSignedMagnitude,
  errorMessage,
  providerBudgetAdjustmentDigest,
  requireMessage,
  requireText,
  terminalDispatch,
  timestamp,
  tokenQuantity,
  workerGenerationTeardownProof,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import {
  budgetPreconsumeGenerationTeardownIdentityInsideTransaction,
  budgetUsageForAdmission,
  nextBudgetChangeSequenceInsideTransaction,
  validateStoredBudgetMirrors,
} from "./durable-space-ledger-validators.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  AskStorageLimits,
  BudgetAdmissionRuntimePlan,
} from "./durable-space-ledger.ts";
import {
  MAX_INT64,
  BudgetPreconsumeGenerationTeardown,
} from "./durable-space-ledger.ts";
import {
  MAX_UINT64,
} from "./host-router.ts";

import {
  validateDispatchAggregates,
} from "./dlo-dispatch.ts";
import {
  appendInsideTransaction,
  appendProviderReconciliationThresholdsInsideTransaction,
} from "./dlo-misc.ts";

export function evaluateBudgetTargetAdmission(
  database: Database,
  dispatchUid: string,
  turnUid: string,
  participant: Participant,
  runtime: BudgetAdmissionRuntimePlan,
  budgets: readonly Budget[],
  admittedAt: MessageShape<typeof TimestampSchema>,
  admittedAtDate: Date,
  provisionalUsage: Map<string, BudgetAdmissionUsage>,
  overrideAllowances?: ReadonlyMap<string, UsageCaps>): BudgetTargetAdmissionEvaluation {
  const violations: MessageShape<typeof BudgetViolationSchema>[] = [];
  const reservations: BudgetReservationPlan[] = [];
  const compatibleBudgetCaps: UsageCaps[] = [];
  for (const budget of budgets) {
    const window = concreteHostBudgetWindow(
      requireMessage(budget.window, "Budget.window"),
      admittedAtDate);
    if (window === undefined) continue;
    const windowKey = budgetWindowDigest(window);
    const durableUsage = budgetUsageForAdmission(database, 
      budget,
      windowKey,
      window);
    const provisionalKey = `${budget.budgetUid}:${
      Buffer.from(windowKey).toString("hex")
    }`;
    const pending = provisionalUsage.get(provisionalKey);
    const usage = pending === undefined
      ? durableUsage
      : {
        spentTokens: durableUsage.spentTokens,
        reservedTokens:
          durableUsage.reservedTokens + pending.reservedTokens,
        spentCostMicros: durableUsage.spentCostMicros,
        reservedCostMicros:
          durableUsage.reservedCostMicros + pending.reservedCostMicros,
      };
    const caps = requireMessage(budget.caps, "Budget.caps");
    const allowance = overrideAllowances?.get(budget.budgetUid);
    let compatible = true;
    if (caps.maximumTokenCount !== undefined) {
      const requested = runtime.finiteReservationCaps.maximumTokenCount;
      if (requested === undefined) {
        throw new DurableLedgerInvariantError(
          "Budget runtime policy omitted a finite token reservation");
      }
      if (
        usage.spentTokens + usage.reservedTokens + requested >
          caps.maximumTokenCount +
            (allowance?.maximumTokenCount ?? 0n)
      ) {
        violations.push(create(BudgetViolationSchema, {
          budgetUid: budget.budgetUid,
          limitKind: BudgetLimitKind.TOKEN_COUNT,
          spent: tokenQuantity(usage.spentTokens),
          reserved: tokenQuantity(usage.reservedTokens),
          requested: tokenQuantity(requested),
          limit: tokenQuantity(caps.maximumTokenCount),
          ...(window.endsAt === undefined
            ? {}
            : { windowEndsAt: clone(TimestampSchema, window.endsAt) }),
        }));
      }
    }
    if (caps.maximumCost !== undefined) {
      const requested = runtime.finiteReservationCaps.maximumCost;
      if (
        requested === undefined ||
        requested.currencyRef !== caps.maximumCost.currencyRef ||
        runtime.pricingBasis === undefined ||
        runtime.pricingBasis.currencyRef !== caps.maximumCost.currencyRef
      ) {
        compatible = false;
        violations.push(create(BudgetViolationSchema, {
          budgetUid: budget.budgetUid,
          limitKind: BudgetLimitKind.UNPRICED_COST,
          spent: costQuantity(
            caps.maximumCost.currencyRef,
            usage.spentCostMicros),
          reserved: costQuantity(
            caps.maximumCost.currencyRef,
            usage.reservedCostMicros),
          limit: costQuantity(
            caps.maximumCost.currencyRef,
            caps.maximumCost.amountMicros),
          ...(window.endsAt === undefined
            ? {}
            : { windowEndsAt: clone(TimestampSchema, window.endsAt) }),
        }));
      } else if (
        usage.spentCostMicros + usage.reservedCostMicros +
            requested.amountMicros >
          caps.maximumCost.amountMicros +
            (allowance?.maximumCost?.amountMicros ?? 0n)
      ) {
        violations.push(create(BudgetViolationSchema, {
          budgetUid: budget.budgetUid,
          limitKind: BudgetLimitKind.COST,
          spent: costQuantity(
            caps.maximumCost.currencyRef,
            usage.spentCostMicros),
          reserved: costQuantity(
            caps.maximumCost.currencyRef,
            usage.reservedCostMicros),
          requested: costQuantity(
            caps.maximumCost.currencyRef,
            requested.amountMicros),
          limit: costQuantity(
            caps.maximumCost.currencyRef,
            caps.maximumCost.amountMicros),
          ...(window.endsAt === undefined
            ? {}
            : { windowEndsAt: clone(TimestampSchema, window.endsAt) }),
        }));
      }
    }
    if (compatible) {
      compatibleBudgetCaps.push(create(UsageCapsSchema, {
        ...(caps.maximumTokenCount === undefined
          ? {}
          : {
            maximumTokenCount: caps.maximumTokenCount +
              (allowance?.maximumTokenCount ?? 0n),
          }),
        ...(caps.maximumCost === undefined
          ? {}
          : {
            maximumCost: create(MonetaryAmountSchema, {
              currencyRef: caps.maximumCost.currencyRef,
              amountMicros: caps.maximumCost.amountMicros +
                (allowance?.maximumCost?.amountMicros ?? 0n),
            }),
          }),
      }));
    }
    reservations.push({
      budget,
      dispatchUid,
      turnUid,
      window,
      windowKey,
      caps: create(UsageCapsSchema, {
        ...(caps.maximumTokenCount === undefined
          ? {}
          : {
            maximumTokenCount:
              runtime.finiteReservationCaps.maximumTokenCount,
          }),
        ...(caps.maximumCost === undefined
          ? {}
          : {
            maximumCost: runtime.finiteReservationCaps.maximumCost ===
                undefined
              ? undefined
              : clone(
                MonetaryAmountSchema,
                runtime.finiteReservationCaps.maximumCost),
          }),
      }),
    });
    provisionalUsage.set(provisionalKey, {
      spentTokens: 0n,
      reservedTokens:
        (pending?.reservedTokens ?? 0n) +
        (caps.maximumTokenCount === undefined
          ? 0n
          : runtime.finiteReservationCaps.maximumTokenCount!),
      spentCostMicros: 0n,
      reservedCostMicros:
        (pending?.reservedCostMicros ?? 0n) +
        (caps.maximumCost === undefined ||
            runtime.finiteReservationCaps.maximumCost === undefined
          ? 0n
          : runtime.finiteReservationCaps.maximumCost.amountMicros),
    });
  }
  let effectiveCaps: UsageCaps;
  try {
    effectiveCaps = intersectHostUsageCaps([
      runtime.finiteReservationCaps,
      ...compatibleBudgetCaps,
    ]);
  } catch (error) {
    throw new DurableLedgerInvariantError(
      `Budget cap intersection failed: ${errorMessage(error)}`);
  }
  return {
    turnUid,
    participant,
    runtime,
    effectiveCaps,
    reservations,
    violations,
    admittedAt,
  };
}

export function resolveBlockedBudgetDenialInsideTransaction(
  database: Database,
  askStorageLimits: AskStorageLimits,
  boardEventMaxFrameBytes: number | undefined,
  clock: () => Date,
  ask: Ask,
  state: AskState.ANSWERED | AskState.EXPIRED,
  resolution: MessageShape<typeof AskResolutionSchema>,
  actorParticipantUid: string | undefined,
  at: Date): EventEnvelope[] {
  const dispatch = ask.dispatchUid === undefined
    ? undefined
    : readRequired(database, 
      "dispatches",
      "dispatch_uid",
      ask.dispatchUid,
      DispatchSchema);
  if (
    dispatch === undefined ||
    dispatch.status !== DispatchStatus.BLOCKED ||
    dispatch.askUid !== ask.askUid ||
    dispatch.completedAt !== undefined ||
    ask.state !== AskState.PENDING ||
    ask.detail.case !== "budget" ||
    ask.detail.value.dispatchUid !== dispatch.dispatchUid
  ) {
    throw new DurableLedgerInvariantError(
      "Budget Ask lost its blocked Dispatch binding");
  }
  const ordered = [...dispatch.targets].sort((left, right) =>
    compareUtf8(left.participantUid, right.participantUid)
  );
  if (ordered.length === 0) {
    throw new DurableLedgerInvariantError(
      "Budget Ask requires at least one blocked target");
  }
  for (const target of ordered) {
    const turn = readRequired(database, 
      "turns",
      "turn_uid",
      target.turnUid,
      TurnSchema);
    const execution = database.query(
      `SELECT 1 FROM agent_turn_executions WHERE turn_uid = ?`).get(target.turnUid);
    if (
      turn.spaceUid !== dispatch.spaceUid ||
      turn.threadUid !== dispatch.threadUid ||
      turn.dispatchUid !== dispatch.dispatchUid ||
      turn.participantUid !== target.participantUid ||
      turn.status !== TurnStatus.QUEUED ||
      target.turnStatus !== TurnStatus.QUEUED ||
      turn.parts.length !== 0 ||
      turn.providerRef !== undefined ||
      turn.modelRef !== undefined ||
      turn.usage !== undefined ||
      turn.error !== undefined ||
      turn.guardrail !== undefined ||
      turn.startedAt !== undefined ||
      turn.completedAt !== undefined ||
      turn.durationMs !== undefined ||
      execution !== null
    ) {
      throw new DurableLedgerInvariantError(
        "Budget Ask requires pristine unleased targets");
    }
  }
  const envelopes: EventEnvelope[] = [
    appendInsideTransaction(database, askStorageLimits, boardEventMaxFrameBytes, clock, dispatch.spaceUid, {
      ...(actorParticipantUid === undefined
        ? {}
        : { participantUid: actorParticipantUid }),
      emittedAt: at,
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "askResolved",
          value: create(AskResolvedEventSchema, {
            askUid: ask.askUid,
            state,
            resolution,
          }),
        },
      }),
    }),
  ];
  let targets = dispatch.targets.map((target) =>
    clone(DispatchTargetSchema, target)
  );
  for (const target of ordered) {
    targets = targets.map((candidate) =>
      create(DispatchTargetSchema, {
        ...candidate,
        turnStatus: candidate.turnUid === target.turnUid
          ? TurnStatus.REJECTED
          : candidate.turnStatus,
      })
    );
    const status = aggregateDispatchStatus(
      targets.map((candidate) => candidate.turnStatus));
    const exceeded = clone(
      BudgetExceededSchema,
      requireMessage(
        ask.detail.value.exceeded,
        "Budget Ask exceeded detail"));
    exceeded.askUid = ask.askUid;
    exceeded.dispatchUid = dispatch.dispatchUid;
    exceeded.turnUid = target.turnUid;
    envelopes.push(appendInsideTransaction(database, askStorageLimits, boardEventMaxFrameBytes, clock, dispatch.spaceUid, {
      ...(actorParticipantUid === undefined
        ? {}
        : { participantUid: actorParticipantUid }),
      emittedAt: at,
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "turnRejected",
          value: create(TurnRejectedSchema, {
            turnUid: target.turnUid,
            error: create(ErrorSchema, {
              code: ErrorCode.FAILED_PRECONDITION,
              message: "Dispatch rejected by Budget decision",
              retryable: false,
              details: [anyPack(BudgetExceededSchema, exceeded)],
            }),
            completedAt: timestamp(at),
            dispatchStatusChanged: create(DispatchStatusChangedSchema, {
              dispatchUid: dispatch.dispatchUid,
              status,
              targets,
              ...(terminalDispatch(status)
                ? { completedAt: timestamp(at) }
                : {}),
            }),
          }),
        },
      }),
    }));
  }
  validateDispatchAggregates(database, dispatch.spaceUid);
  return envelopes;
}

export function readBudget(
  database: Database,
  budgetUid: string): Budget {
  const row = database.query(
    "SELECT message FROM budgets WHERE budget_uid = ?").get(budgetUid) as { message: SQLiteBlob } | null;
  if (row === null) {
    throw new DurableLedgerInvariantError("Budget not found");
  }
  const budget = decodeStoredCanonical(
    BudgetSchema,
    row.message,
    "stored Budget is invalid");
  validateStoredBudgetMirrors(database, budget);
  return budget;
}

export function readBudgetPreconsumeGenerationTeardownInsideTransaction(
  database: Database,
  predecessorExecutionLeaseUid: string): BudgetPreconsumeGenerationTeardown | undefined {
  const row = database.query(
    `SELECT request.turn_uid, request.agent_session_uid,
            request.worker_generation, request.predecessor_lease_sha256,
            request.invalidation_set_sha256, request.idempotency_key,
            request.request_sha256, request.request, request.requested_at,
            receipt.worker_generation AS receipt_worker_generation,
            receipt.teardown_request_sha256, receipt.native_proof,
            receipt.native_proof_sha256, receipt.observed_at,
            receipt.recorded_at, receipt.receipt_sha256, receipt.receipt
     FROM budget_preconsume_generation_teardown_requests AS request
     LEFT JOIN budget_preconsume_generation_teardown_receipts AS receipt
       ON receipt.predecessor_execution_lease_uid =
          request.predecessor_execution_lease_uid
     WHERE request.predecessor_execution_lease_uid = ?`).get(predecessorExecutionLeaseUid) as {
    turn_uid: string;
    agent_session_uid: string;
    worker_generation: SQLiteBlob;
    predecessor_lease_sha256: SQLiteBlob;
    invalidation_set_sha256: SQLiteBlob;
    idempotency_key: string;
    request_sha256: SQLiteBlob;
    request: SQLiteBlob;
    requested_at: SQLiteBlob;
    receipt_worker_generation: SQLiteBlob | null;
    teardown_request_sha256: SQLiteBlob | null;
    native_proof: SQLiteBlob | null;
    native_proof_sha256: SQLiteBlob | null;
    observed_at: SQLiteBlob | null;
    recorded_at: SQLiteBlob | null;
    receipt_sha256: SQLiteBlob | null;
    receipt: SQLiteBlob | null;
  } | null;
  if (row === null) return undefined;
  const identity =
    budgetPreconsumeGenerationTeardownIdentityInsideTransaction(database, 
      predecessorExecutionLeaseUid,
      false);
  const requestedAt = decodeStoredCanonical(
    TimestampSchema,
    row.requested_at,
    "stored Budget pre-consume teardown request time is invalid");
  const request = {
    predecessorExecutionLeaseUid,
    turnUid: row.turn_uid,
    agentSessionUid: row.agent_session_uid,
    workerGeneration: decodeSequence(row.worker_generation),
    predecessorLeaseSha256: Uint8Array.from(
      row.predecessor_lease_sha256),
    invalidationSetSha256: Uint8Array.from(
      row.invalidation_set_sha256),
    idempotencyKey: row.idempotency_key,
    requestedAt,
    requestSha256: Uint8Array.from(row.request_sha256),
  };
  const expectedRequest =
    canonicalBudgetPreconsumeGenerationTeardownRequest(request);
  if (
    request.turnUid !== identity.predecessor.turnUid ||
    request.agentSessionUid !== identity.predecessor.agentSessionUid ||
    request.workerGeneration !== identity.workerGeneration ||
    compareTimestamps(request.requestedAt, identity.allocatedAt) < 0 ||
    !bytesEqual(
      request.predecessorLeaseSha256,
      identity.predecessorLeaseSha256) ||
    !bytesEqual(
      request.invalidationSetSha256,
      identity.invalidationSetSha256) ||
    !bytesEqual(expectedRequest, row.request) ||
    !bytesEqual(
      createHash("sha256").update(expectedRequest).digest(),
      request.requestSha256)
  ) {
    throw new DurableLedgerInvariantError(
      "stored Budget pre-consume generation teardown request is inconsistent");
  }
  const receiptColumns = [
    row.receipt_worker_generation,
    row.teardown_request_sha256,
    row.native_proof,
    row.native_proof_sha256,
    row.observed_at,
    row.recorded_at,
    row.receipt_sha256,
    row.receipt,
  ];
  if (receiptColumns.every((value) => value === null)) {
    return { request };
  }
  if (receiptColumns.some((value) => value === null)) {
    throw new DurableLedgerInvariantError(
      "stored Budget pre-consume generation teardown receipt is partial");
  }
  const observedAt = decodeStoredCanonical(
    TimestampSchema,
    row.observed_at!,
    "stored Budget pre-consume teardown observation time is invalid");
  const recordedAt = decodeStoredCanonical(
    TimestampSchema,
    row.recorded_at!,
    "stored Budget pre-consume teardown record time is invalid");
  const receipt = {
    predecessorExecutionLeaseUid,
    workerGeneration: decodeSequence(row.receipt_worker_generation!),
    teardownRequestSha256:
      Uint8Array.from(row.teardown_request_sha256!),
    nativeProof: Uint8Array.from(row.native_proof!),
    nativeProofSha256: Uint8Array.from(row.native_proof_sha256!),
    observedAt,
    recordedAt,
    receiptSha256: Uint8Array.from(row.receipt_sha256!),
  };
  const expectedProof = workerGenerationTeardownProof(
    request.workerGeneration,
    request.requestSha256);
  const expectedReceipt =
    canonicalBudgetPreconsumeGenerationTeardownReceipt(receipt);
  if (
    receipt.workerGeneration !== request.workerGeneration ||
    !bytesEqual(
      receipt.teardownRequestSha256,
      request.requestSha256) ||
    !bytesEqual(receipt.nativeProof, expectedProof) ||
    !bytesEqual(
      receipt.nativeProofSha256,
      createHash("sha256").update(expectedProof).digest()) ||
    compareTimestamps(observedAt, requestedAt) < 0 ||
    compareTimestamps(recordedAt, observedAt) < 0 ||
    !bytesEqual(expectedReceipt, row.receipt!) ||
    !bytesEqual(
      createHash("sha256").update(expectedReceipt).digest(),
      receipt.receiptSha256)
  ) {
    throw new DurableLedgerInvariantError(
      "stored Budget pre-consume generation teardown receipt is inconsistent");
  }
  return { request, receipt };
}

export function applyProviderBudgetReconciliationInsideTransaction(
  database: Database,
  askStorageLimits: AskStorageLimits,
  boardEventMaxFrameBytes: number | undefined,
  clock: () => Date,
  attribution: UsageAttributionRevision,
  sourceRevisionCount: number,
  delta: SignedTurnUsageDelta,
  thresholdEnvelopes: EventEnvelope[]): void {
  const executionLeaseUid = requireText(
    attribution.executionLeaseUid,
    "provider reconciliation execution lease uid");
  const rows = database.query(
    `SELECT binding.budget_uid, binding.budget_revision_count,
            binding.window_key, binding.reservation_sha256,
            window.spent_token_count, window.spent_cost_micros,
            window.kind AS window_kind, window.starts_at, window.ends_at,
            window.cost_currency_ref, revision.message AS budget_message
     FROM execution_lease_budget_bindings AS binding
     JOIN budget_windows AS window
       ON window.budget_uid = binding.budget_uid
      AND window.window_key = binding.window_key
     JOIN budget_revisions AS revision
       ON revision.budget_uid = binding.budget_uid
      AND revision.revision_count = binding.budget_revision_count
     WHERE binding.execution_lease_uid = ?
     ORDER BY binding.budget_uid`).all(executionLeaseUid) as Array<{
    budget_uid: string;
    budget_revision_count: number;
    window_key: SQLiteBlob;
    reservation_sha256: SQLiteBlob;
    spent_token_count: SQLiteBlob;
    spent_cost_micros: SQLiteBlob | null;
    window_kind: number;
    starts_at: SQLiteBlob | null;
    ends_at: SQLiteBlob | null;
    cost_currency_ref: string | null;
    budget_message: SQLiteBlob;
  }>;
  const tokenDelta =
    delta.promptTokenCount + delta.completionTokenCount;
  for (const row of rows) {
    const spentTokens = decodeSequence(row.spent_token_count);
    const nextSpentTokens = spentTokens + tokenDelta;
    const spentCost = row.spent_cost_micros === null
      ? 0n
      : decodeSequence(row.spent_cost_micros);
    const appliedCostDelta = row.spent_cost_micros === null
      ? 0n
      : delta.costAmountMicros;
    const nextSpentCost = spentCost + appliedCostDelta;
    if (
      nextSpentTokens < 0n ||
      nextSpentTokens > MAX_UINT64 ||
      nextSpentCost < 0n ||
      nextSpentCost > MAX_INT64 ||
      (
        row.cost_currency_ref !== null &&
        row.cost_currency_ref !== delta.costCurrencyRef
      )
    ) {
      throw new DurableLedgerInvariantError(
        "provider Budget reconciliation projection underflowed or changed currency");
    }
    const changeSeq = nextBudgetChangeSequenceInsideTransaction(database);
    const tokenMagnitude = abs(tokenDelta);
    const costMagnitude = abs(appliedCostDelta);
    database.query(
      `INSERT INTO budget_charge_entries(
         budget_uid, turn_uid, revision_count, execution_lease_uid,
         budget_revision_count, window_key, reservation_sha256,
         occurred_seconds, occurred_nanos, token_delta,
         cost_currency_ref, cost_delta_micros, change_seq,
         token_delta_negative, cost_delta_negative
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.budget_uid,
      attribution.turnUid,
      attribution.usageRevisionCount,
      executionLeaseUid,
      row.budget_revision_count,
      row.window_key,
      row.reservation_sha256,
      Number(attribution.occurredAt!.seconds),
      attribution.occurredAt!.nanos,
      encodeSequence(tokenMagnitude),
      row.cost_currency_ref,
      row.cost_currency_ref === null
        ? null
        : encodeSequence(costMagnitude),
      changeSeq,
      Number(tokenDelta < 0n),
      Number(appliedCostDelta < 0n));
    const adjustmentSha256 = providerBudgetAdjustmentDigest({
      attribution,
      budgetUid: row.budget_uid,
      sourceRevisionCount,
      budgetRevisionCount: row.budget_revision_count,
      windowKey: row.window_key,
      reservationSha256: row.reservation_sha256,
      tokenDelta,
      costDelta: appliedCostDelta,
    });
    database.query(
      `INSERT INTO budget_reconciliation_adjustments(
         budget_uid, turn_uid, revision_count, source_revision_count,
         execution_lease_uid, budget_revision_count, window_key,
         reservation_sha256, token_delta, cost_currency_ref,
         cost_delta_micros, change_seq, adjustment_sha256
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.budget_uid,
      attribution.turnUid,
      attribution.usageRevisionCount,
      sourceRevisionCount,
      executionLeaseUid,
      row.budget_revision_count,
      row.window_key,
      row.reservation_sha256,
      encodeSignedMagnitude(tokenDelta),
      delta.costCurrencyRef,
      encodeSignedMagnitude(appliedCostDelta),
      changeSeq,
      adjustmentSha256);
    database.query(
      `UPDATE budget_windows
       SET spent_token_count = ?,
           spent_cost_micros = CASE
             WHEN spent_cost_micros IS NULL THEN NULL ELSE ? END,
           updated_change_seq = ?
       WHERE budget_uid = ? AND window_key = ?`).run(
      encodeSequence(nextSpentTokens),
      encodeSequence(nextSpentCost),
      changeSeq,
      row.budget_uid,
      row.window_key);
    if (appliedCostDelta > 0n) {
      appendProviderReconciliationThresholdsInsideTransaction(database, askStorageLimits, boardEventMaxFrameBytes, clock, 
        attribution,
        decodeStoredCanonical(
          BudgetSchema,
          row.budget_message,
          "stored provider reconciliation Budget revision is invalid"),
        row.window_kind,
        row.starts_at,
        row.ends_at,
        spentCost,
        nextSpentCost,
        thresholdEnvelopes);
    }
  }
}
