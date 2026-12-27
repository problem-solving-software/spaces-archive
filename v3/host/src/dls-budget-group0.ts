/**
 * Support functions extracted from durable-space-ledger.ts (Task 1).
 *
 * Pure move: these were already free functions outside the repository class.
 * No behaviour change. Immutable split provenance: 60a32ef.
 */

import {
  create,
  equals,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  createHash,
} from "node:crypto";

import {
  BudgetLimitKind,
  BudgetOverrideAllowanceSchema,
  BudgetOverrideVariantSchema,
  BudgetViolationSchema,
  MonetaryAmountSchema,
  UsageQuantitySchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  ExecutionInterruptionCleanupDisposition,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";

import type {
  BudgetDraft,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";

import {
  BudgetScopeSchema,
  BudgetWindowSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  Budget,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  concreteBudgetWindowKey,
  type ConcreteBudgetWindow,
} from "./host-budget-policy.ts";

import {
  BudgetOrderKey,
  DurableLedgerInvariantError,
  UTF8_ENCODER,
} from "./durable-space-ledger.ts";

import {
  compareUtf8,
  digestLengthFramed,
  encodeSequence,
  nullableBytesEqual,
  nullableSequenceEquals,
  requireMessage,
  timestampScalar,
} from "./durable-ledger-support-misc.ts";
import {
  usageCapsStrictlyDecrease,
} from "./durable-ledger-support-usage.ts";
import {
  BudgetMirrorRow,
  BudgetReservationPlan,
} from "./dls-budget-group1.ts";

export function budgetWindowDigest(window: ConcreteBudgetWindow): Uint8Array {
  return createHash("sha256")
    .update("spaces.host-budget-window.v1\0")
    .update(concreteBudgetWindowKey(window))
    .digest();
}

export function budgetThresholdMarkerDigest(input: {
  readonly budgetUid: string;
  readonly policyRevisionCount: number;
  readonly window: ConcreteBudgetWindow;
  readonly windowKey: Uint8Array;
  readonly thresholdPercent: number;
  readonly firstTurnUid: string;
  readonly firstRevisionCount: number;
  readonly spaceUid: string;
  readonly ledgerSeq: Uint8Array;
  readonly priorSpentCostMicros: bigint;
  readonly crossingSpentCostMicros: bigint;
  readonly limitCostMicros: bigint;
  readonly valuesRedacted: boolean;
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.budget-threshold-marker.v34"),
    UTF8_ENCODER.encode(input.budgetUid),
    encodeSequence(BigInt(input.policyRevisionCount)),
    encodeSequence(BigInt(input.window.kind)),
    input.window.startsAt === undefined
      ? new Uint8Array()
      : canonicalProtoBytes(TimestampSchema, input.window.startsAt),
    input.window.endsAt === undefined
      ? new Uint8Array()
      : canonicalProtoBytes(TimestampSchema, input.window.endsAt),
    input.windowKey,
    encodeSequence(BigInt(input.thresholdPercent)),
    UTF8_ENCODER.encode(input.firstTurnUid),
    encodeSequence(BigInt(input.firstRevisionCount)),
    UTF8_ENCODER.encode(input.spaceUid),
    input.ledgerSeq,
    encodeSequence(input.priorSpentCostMicros),
    encodeSequence(input.crossingSpentCostMicros),
    encodeSequence(input.limitCostMicros),
    Uint8Array.of(input.valuesRedacted ? 1 : 0),
  ]);
}

export function budgetOrderKey(budget: Budget): BudgetOrderKey {
  const createdAt = requireMessage(budget.createdAt, "Budget.created_at");
  timestampScalar(createdAt, "Budget.created_at");
  return {
    createdSeconds: createdAt.seconds,
    createdNanos: createdAt.nanos,
    budgetUid: budget.budgetUid,
  };
}

export function budgetOverrideVariant(
  violations: readonly MessageShape<typeof BudgetViolationSchema>[],
): MessageShape<typeof BudgetOverrideVariantSchema> | undefined {
  if (
    violations.length === 0 ||
    violations.some((violation) =>
      violation.limitKind === BudgetLimitKind.UNPRICED_COST
    )
  ) {
    return undefined;
  }
  const byBudget = new Map<string, {
    tokenCount?: bigint;
    cost?: { currencyRef: string; amountMicros: bigint };
  }>();
  for (const violation of violations) {
    const current = byBudget.get(violation.budgetUid) ?? {};
    if (violation.limitKind === BudgetLimitKind.TOKEN_COUNT) {
      const spent = budgetViolationTokenValue(violation.spent, "spent");
      const reserved = budgetViolationTokenValue(
        violation.reserved,
        "reserved",
      );
      const requested = budgetViolationTokenValue(
        violation.requested,
        "requested",
      );
      const limit = budgetViolationTokenValue(violation.limit, "limit");
      const deficit = spent + reserved + requested - limit;
      if (deficit <= 0n) {
        throw new DurableLedgerInvariantError(
          "token Budget violation has no positive override deficit",
        );
      }
      current.tokenCount = current.tokenCount === undefined ||
          deficit > current.tokenCount
        ? deficit
        : current.tokenCount;
    } else if (violation.limitKind === BudgetLimitKind.COST) {
      const spent = budgetViolationCostValue(violation.spent, "spent");
      const reserved = budgetViolationCostValue(
        violation.reserved,
        "reserved",
      );
      const requested = budgetViolationCostValue(
        violation.requested,
        "requested",
      );
      const limit = budgetViolationCostValue(violation.limit, "limit");
      if (
        spent.currencyRef !== reserved.currencyRef ||
        spent.currencyRef !== requested.currencyRef ||
        spent.currencyRef !== limit.currencyRef
      ) {
        throw new DurableLedgerInvariantError(
          "cost Budget violation currencies conflict",
        );
      }
      const deficit = spent.amountMicros + reserved.amountMicros +
        requested.amountMicros - limit.amountMicros;
      if (deficit <= 0n) {
        throw new DurableLedgerInvariantError(
          "cost Budget violation has no positive override deficit",
        );
      }
      if (
        current.cost !== undefined &&
        current.cost.currencyRef !== spent.currencyRef
      ) {
        throw new DurableLedgerInvariantError(
          "one Budget override cannot mix currencies",
        );
      }
      current.cost = {
        currencyRef: spent.currencyRef,
        amountMicros: current.cost === undefined ||
            deficit > current.cost.amountMicros
          ? deficit
          : current.cost.amountMicros,
      };
    } else {
      throw new DurableLedgerInvariantError(
        "Budget violation cannot form an override",
      );
    }
    byBudget.set(violation.budgetUid, current);
  }
  const allowances = [...byBudget]
    .sort(([left], [right]) => compareUtf8(left, right))
    .map(([budgetUid, allowance]) =>
      create(BudgetOverrideAllowanceSchema, {
        budgetUid,
        additionalCaps: create(UsageCapsSchema, {
          ...(allowance.tokenCount === undefined
            ? {}
            : { maximumTokenCount: allowance.tokenCount }),
          ...(allowance.cost === undefined
            ? {}
            : {
              maximumCost: create(MonetaryAmountSchema, allowance.cost),
            }),
        }),
      })
    );
  return create(BudgetOverrideVariantSchema, {
    optionKey: "approve_once",
    allowances,
  });
}

export function budgetViolationTokenValue(
  quantity: MessageShape<typeof UsageQuantitySchema> | undefined,
  label: string,
): bigint {
  if (quantity?.quantity.case !== "tokenCount") {
    throw new DurableLedgerInvariantError(
      `token Budget violation ${label} is invalid`,
    );
  }
  return quantity.quantity.value;
}

export function budgetViolationCostValue(
  quantity: MessageShape<typeof UsageQuantitySchema> | undefined,
  label: string,
): { currencyRef: string; amountMicros: bigint } {
  if (quantity?.quantity.case !== "cost") {
    throw new DurableLedgerInvariantError(
      `cost Budget violation ${label} is invalid`,
    );
  }
  return {
    currencyRef: quantity.quantity.value.currencyRef,
    amountMicros: quantity.quantity.value.amountMicros,
  };
}

export function budgetAdmissionPlanDigest(input: {
  readonly dispatchUid: string;
  readonly turnUid: string;
  readonly participantUid: string;
  readonly policyRevisionSha256: Uint8Array;
  readonly harnessRef: string;
  readonly providerRef: string;
  readonly modelRef: string;
  readonly capsBytes: Uint8Array;
  readonly reservationSetSha256: Uint8Array;
  readonly pricingBasisSha256?: Uint8Array;
  readonly validBefore?: MessageShape<typeof TimestampSchema>;
  readonly admittedAt: MessageShape<typeof TimestampSchema>;
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.dispatch-budget-admission-plan.v1"),
    UTF8_ENCODER.encode(input.dispatchUid),
    UTF8_ENCODER.encode(input.turnUid),
    UTF8_ENCODER.encode(input.participantUid),
    input.policyRevisionSha256,
    UTF8_ENCODER.encode(input.harnessRef),
    UTF8_ENCODER.encode(input.providerRef),
    UTF8_ENCODER.encode(input.modelRef),
    input.capsBytes,
    input.reservationSetSha256,
    input.pricingBasisSha256 ?? new Uint8Array(),
    input.validBefore === undefined
      ? new Uint8Array()
      : canonicalProtoBytes(TimestampSchema, input.validBefore),
    canonicalProtoBytes(TimestampSchema, input.admittedAt),
  ]);
}

export function budgetReservationDigest(
  reservation: BudgetReservationPlan,
  admittedAt: MessageShape<typeof TimestampSchema>,
): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.budget-reservation.v1"),
    UTF8_ENCODER.encode(reservation.budget.budgetUid),
    UTF8_ENCODER.encode(reservation.dispatchUid),
    UTF8_ENCODER.encode(reservation.turnUid),
    encodeSequence(BigInt(reservation.budget.revisionCount)),
    reservation.windowKey,
    canonicalProtoBytes(UsageCapsSchema, reservation.caps),
    canonicalProtoBytes(TimestampSchema, admittedAt),
  ]);
}

export function budgetOverrideAllowanceSetDigest(
  askUid: string,
  dispatchUid: string,
  selectedOptionKey: string,
  resolutionSha256: Uint8Array,
  allowances: readonly MessageShape<typeof BudgetOverrideAllowanceSchema>[],
): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.budget-override-allowance-set.v36"),
    UTF8_ENCODER.encode(askUid),
    UTF8_ENCODER.encode(dispatchUid),
    UTF8_ENCODER.encode(selectedOptionKey),
    resolutionSha256,
    ...allowances.map((allowance) =>
      canonicalProtoBytes(BudgetOverrideAllowanceSchema, allowance)
    ),
  ]);
}

export function budgetDispatchOverrideDigest(input: {
  readonly askUid: string;
  readonly budgetUid: string;
  readonly dispatchUid: string;
  readonly spaceUid: string;
  readonly selectedOptionKey: string;
  readonly budgetRevisionCount: number;
  readonly windowKey: Uint8Array;
  readonly allowanceBytes: Uint8Array;
  readonly resolvedSeq: bigint;
  readonly decisionChangeSeq: Uint8Array;
  readonly resolutionSha256: Uint8Array;
  readonly allowanceSetSha256: Uint8Array;
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.budget-dispatch-override.v36"),
    UTF8_ENCODER.encode(input.askUid),
    UTF8_ENCODER.encode(input.budgetUid),
    UTF8_ENCODER.encode(input.dispatchUid),
    UTF8_ENCODER.encode(input.spaceUid),
    UTF8_ENCODER.encode(input.selectedOptionKey),
    encodeSequence(BigInt(input.budgetRevisionCount)),
    input.windowKey,
    input.allowanceBytes,
    encodeSequence(input.resolvedSeq),
    input.decisionChangeSeq,
    input.resolutionSha256,
    input.allowanceSetSha256,
  ]);
}

export function budgetOverrideComponentDigest(input: {
  readonly askUid: string;
  readonly budgetUid: string;
  readonly dispatchUid: string;
  readonly turnUid: string;
  readonly budgetRevisionCount: number;
  readonly windowKey: Uint8Array;
  readonly reservationSha256: Uint8Array;
  readonly overrideSha256: Uint8Array;
  readonly baseTokenCount?: bigint;
  readonly allowanceTokenCount?: bigint;
  readonly currencyRef?: string;
  readonly baseCostMicros?: bigint;
  readonly allowanceCostMicros?: bigint;
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.budget-override-reservation-component.v36"),
    UTF8_ENCODER.encode(input.askUid),
    UTF8_ENCODER.encode(input.budgetUid),
    UTF8_ENCODER.encode(input.dispatchUid),
    UTF8_ENCODER.encode(input.turnUid),
    encodeSequence(BigInt(input.budgetRevisionCount)),
    input.windowKey,
    input.reservationSha256,
    input.overrideSha256,
    input.baseTokenCount === undefined
      ? new Uint8Array()
      : encodeSequence(input.baseTokenCount),
    input.allowanceTokenCount === undefined
      ? new Uint8Array()
      : encodeSequence(input.allowanceTokenCount),
    UTF8_ENCODER.encode(input.currencyRef ?? ""),
    input.baseCostMicros === undefined
      ? new Uint8Array()
      : encodeSequence(input.baseCostMicros),
    input.allowanceCostMicros === undefined
      ? new Uint8Array()
      : encodeSequence(input.allowanceCostMicros),
  ]);
}

export function budgetOverrideComponentAdjustmentDigest(input: {
  readonly budgetUid: string;
  readonly turnUid: string;
  readonly revisionCount: number;
  readonly changeSeq: Uint8Array;
  readonly oldBaseTokens?: bigint;
  readonly newBaseTokens?: bigint;
  readonly oldAllowanceTokens?: bigint;
  readonly newAllowanceTokens?: bigint;
  readonly currencyRef?: string;
  readonly oldBaseCost?: bigint;
  readonly newBaseCost?: bigint;
  readonly oldAllowanceCost?: bigint;
  readonly newAllowanceCost?: bigint;
}): Uint8Array {
  const amount = (value: bigint | undefined) =>
    value === undefined ? new Uint8Array() : encodeSequence(value);
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.budget-override-component-adjustment.v36"),
    UTF8_ENCODER.encode(input.budgetUid),
    UTF8_ENCODER.encode(input.turnUid),
    encodeSequence(BigInt(input.revisionCount)),
    input.changeSeq,
    amount(input.oldBaseTokens),
    amount(input.newBaseTokens),
    amount(input.oldAllowanceTokens),
    amount(input.newAllowanceTokens),
    UTF8_ENCODER.encode(input.currencyRef ?? ""),
    amount(input.oldBaseCost),
    amount(input.newBaseCost),
    amount(input.oldAllowanceCost),
    amount(input.newAllowanceCost),
  ]);
}

export function budgetReservationSetDigest(
  reservations: readonly BudgetReservationPlan[],
  admittedAt: MessageShape<typeof TimestampSchema>,
): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.budget-reservation-set.v1"),
    ...reservations.map((reservation) =>
      budgetReservationDigest(reservation, admittedAt)
    ),
  ]);
}

export function budgetReservationAdjustmentDigest(input: {
  readonly budgetUid: string;
  readonly turnUid: string;
  readonly revisionCount: number;
  readonly changeSeq: Uint8Array;
  readonly budgetRevisionCount: number;
  readonly windowKey: Uint8Array;
  readonly reservationSha256: Uint8Array;
  readonly oldRemainingTokens?: bigint;
  readonly newRemainingTokens?: bigint;
  readonly releasedTokens?: bigint;
  readonly currencyRef?: string;
  readonly oldRemainingCost?: bigint;
  readonly newRemainingCost?: bigint;
  readonly releasedCost?: bigint;
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.budget-reservation-adjustment.v1"),
    UTF8_ENCODER.encode(input.budgetUid),
    UTF8_ENCODER.encode(input.turnUid),
    encodeSequence(BigInt(input.revisionCount)),
    input.changeSeq,
    encodeSequence(BigInt(input.budgetRevisionCount)),
    input.windowKey,
    input.reservationSha256,
    input.oldRemainingTokens === undefined
      ? new Uint8Array()
      : encodeSequence(input.oldRemainingTokens),
    input.newRemainingTokens === undefined
      ? new Uint8Array()
      : encodeSequence(input.newRemainingTokens),
    input.releasedTokens === undefined
      ? new Uint8Array()
      : encodeSequence(input.releasedTokens),
    UTF8_ENCODER.encode(input.currencyRef ?? ""),
    input.oldRemainingCost === undefined
      ? new Uint8Array()
      : encodeSequence(input.oldRemainingCost),
    input.newRemainingCost === undefined
      ? new Uint8Array()
      : encodeSequence(input.newRemainingCost),
    input.releasedCost === undefined
      ? new Uint8Array()
      : encodeSequence(input.releasedCost),
  ]);
}

export function budgetReplanChildSetDigest(
  domain: string,
  childDigests: readonly Uint8Array[],
): Uint8Array {
  const ordered = [...childDigests].sort((left, right) =>
    Buffer.compare(Buffer.from(left), Buffer.from(right))
  );
  return digestLengthFramed([
    UTF8_ENCODER.encode(domain),
    ...ordered,
  ]);
}

export function budgetConsumedLeaseSupersessionDigest(input: {
  readonly executionLeaseUid: string;
  readonly budgetUid: string;
  readonly revisionCount: number;
  readonly invalidationSha256: Uint8Array;
  readonly workerGeneration: bigint;
  readonly interruptionSha256: Uint8Array;
  readonly requestedAt: MessageShape<typeof TimestampSchema>;
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.budget-consumed-lease-supersession.v1"),
    UTF8_ENCODER.encode(input.executionLeaseUid),
    UTF8_ENCODER.encode(input.budgetUid),
    encodeSequence(BigInt(input.revisionCount)),
    input.invalidationSha256,
    encodeSequence(input.workerGeneration),
    input.interruptionSha256,
    canonicalProtoBytes(TimestampSchema, input.requestedAt),
  ]);
}

export function budgetConsumedLeaseSupersessionFinalizationDigest(input: {
  readonly executionLeaseUid: string;
  readonly cleanupDisposition: ExecutionInterruptionCleanupDisposition;
  readonly requestSha256: Uint8Array;
  readonly responseSha256: Uint8Array;
  readonly workerGeneration: bigint;
  readonly interruptionSha256: Uint8Array;
  readonly finalizedAt: MessageShape<typeof TimestampSchema>;
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode(
      "spaces.budget-consumed-lease-supersession-finalization.v1",
    ),
    UTF8_ENCODER.encode(input.executionLeaseUid),
    encodeSequence(BigInt(input.cleanupDisposition)),
    input.requestSha256,
    input.responseSha256,
    encodeSequence(input.workerGeneration),
    input.interruptionSha256,
    canonicalProtoBytes(TimestampSchema, input.finalizedAt),
  ]);
}

export function budgetCapReplanDigest(input: {
  readonly budgetUid: string;
  readonly previousRevisionCount: number;
  readonly revisionCount: number;
  readonly changeSeq: Uint8Array;
  readonly policyRevisionSha256: Uint8Array;
  readonly adjustmentSetSha256: Uint8Array;
  readonly invalidationSetSha256: Uint8Array;
  readonly replannedAt: MessageShape<typeof TimestampSchema>;
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.budget-cap-replan.v1"),
    UTF8_ENCODER.encode(input.budgetUid),
    encodeSequence(BigInt(input.previousRevisionCount)),
    encodeSequence(BigInt(input.revisionCount)),
    input.changeSeq,
    input.policyRevisionSha256,
    input.adjustmentSetSha256,
    input.invalidationSetSha256,
    canonicalProtoBytes(TimestampSchema, input.replannedAt),
  ]);
}

export function budgetReservationCompatible(
  current: Budget,
  draft: BudgetDraft,
): boolean {
  return (
    current.scope !== undefined &&
    draft.scope !== undefined &&
    equals(BudgetScopeSchema, current.scope, draft.scope) &&
    current.window !== undefined &&
    draft.window !== undefined &&
    equals(BudgetWindowSchema, current.window, draft.window) &&
    current.caps?.maximumCost?.currencyRef ===
      draft.caps?.maximumCost?.currencyRef
  );
}

export function budgetCapsEqual(current: Budget, draft: BudgetDraft): boolean {
  return current.caps !== undefined && draft.caps !== undefined &&
    equals(UsageCapsSchema, current.caps, draft.caps);
}

export function budgetCapsStrictlyDecrease(
  current: Budget,
  draft: BudgetDraft,
): boolean {
  const previous = current.caps;
  const next = draft.caps;
  return previous !== undefined &&
    next !== undefined &&
    usageCapsStrictlyDecrease(previous, next);
}

export function budgetFromResponse(value: unknown): Budget | undefined {
  const response = value as {
    readonly budget?: {
      readonly budget?: Budget;
    };
  };
  return response.budget?.budget;
}

export function budgetMirrorMatches(
  budget: Budget,
  row: BudgetMirrorRow,
): boolean {
  const scope = budget.scope!;
  const window = budget.window!;
  const caps = budget.caps!;
  const createdAt = budget.createdAt!;
  const updatedAt = budget.updatedAt!;
  const archivedAt = budget.archivedAt;
  return (
    row.container_kind ===
      (scope.container.case === "hostWide" ? 1 : 2) &&
    row.host_wide ===
      (scope.container.case === "hostWide" ? 1 : null) &&
    row.space_uid ===
      (scope.container.case === "spaceUid" ? scope.container.value : null) &&
    row.participant_uid === (scope.participantUid ?? null) &&
    row.autonomy_session_uid === (scope.autonomySessionUid ?? null) &&
    row.provider_ref === (scope.providerRef ?? null) &&
    row.model_ref === (scope.modelRef ?? null) &&
    row.window_kind === window.kind &&
    nullableBytesEqual(
      row.fixed_starts_at,
      window.startsAt === undefined
        ? null
        : canonicalProtoBytes(TimestampSchema, window.startsAt),
    ) &&
    nullableBytesEqual(
      row.fixed_ends_at,
      window.endsAt === undefined
        ? null
        : canonicalProtoBytes(TimestampSchema, window.endsAt),
    ) &&
    nullableSequenceEquals(row.rolling_window_ms, window.rollingWindowMs) &&
    nullableSequenceEquals(
      row.maximum_token_count,
      caps.maximumTokenCount,
    ) &&
    row.cost_currency_ref === (caps.maximumCost?.currencyRef ?? null) &&
    nullableSequenceEquals(
      row.maximum_cost_micros,
      caps.maximumCost?.amountMicros,
    ) &&
    row.state === budget.state &&
    row.revision_count === budget.revisionCount &&
    BigInt(row.created_seconds) === createdAt.seconds &&
    row.created_nanos === createdAt.nanos &&
    BigInt(row.updated_seconds) === updatedAt.seconds &&
    row.updated_nanos === updatedAt.nanos &&
    (row.archived_seconds === null
      ? archivedAt === undefined
      : archivedAt !== undefined &&
        BigInt(row.archived_seconds) === archivedAt.seconds) &&
    row.archived_nanos === (archivedAt?.nanos ?? null) &&
    row.created_by_principal_uid === budget.createdByPrincipalUid &&
    row.updated_by_principal_uid === budget.updatedByPrincipalUid
  );
}
