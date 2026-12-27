/**
 * Support functions extracted from durable-space-ledger.ts (Task 1).
 *
 * Pure move: these were already free functions outside the repository class.
 * No behaviour change. Immutable split provenance: 60a32ef.
 */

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
import {
  createHash,
} from "node:crypto";
import type {
  UsageCaps,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  BudgetViolationSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";

import type {
  Participant,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import type {
  BudgetDraft,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BudgetDraftSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BudgetScopeSchema,
  BudgetState,
  BudgetWindowSchema,
  UsageAttributionRevisionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  Budget,
  UsageAttributionRevision,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  validateHostBudgetDraft,
  validateHostUsageCaps,
  HostBudgetPolicyError,
  type ConcreteBudgetWindow,
} from "./host-budget-policy.ts";
import {
  canonicalHostUsagePricingBasis,
} from "./host-usage-pricing.ts";
import {
  BudgetAdmissionRuntimePlan,
  BudgetConsumedLeaseSupersessionControl,
  BudgetOrderKey,
  BudgetStorageLimits,
  DurableLedgerInvariantError,
  MAXIMUM_BUDGET_PAGE_SIZE,
  MAX_UINT64,
  SQLiteBlob,
  UTF8_ENCODER,
} from "./durable-space-ledger.ts";
import {
  ExecutionLeaseAggregateBinding,
} from "./durable-ledger-support-lease.ts";
import {
  bytesEqual,
  canonicalLengthFramed,
  compareTimestamps,
  compareUtf8,
  digestLengthFramed,
  encodeSequence,
  encodeSignedMagnitude,
  errorMessage,
  framedDigest,
  requireTypedUID,
  requireUID,
  timestampScalar,
  uint32Bytes,
} from "./durable-ledger-support-misc.ts";

export interface BudgetMirrorRow {
  readonly container_kind: number;
  readonly host_wide: number | null;
  readonly space_uid: string | null;
  readonly participant_uid: string | null;
  readonly autonomy_session_uid: string | null;
  readonly provider_ref: string | null;
  readonly model_ref: string | null;
  readonly window_kind: number;
  readonly fixed_starts_at: SQLiteBlob | null;
  readonly fixed_ends_at: SQLiteBlob | null;
  readonly rolling_window_ms: SQLiteBlob | null;
  readonly maximum_token_count: SQLiteBlob | null;
  readonly cost_currency_ref: string | null;
  readonly maximum_cost_micros: SQLiteBlob | null;
  readonly state: number;
  readonly revision_count: number;
  readonly created_seconds: number;
  readonly created_nanos: number;
  readonly updated_seconds: number;
  readonly updated_nanos: number;
  readonly archived_seconds: number | null;
  readonly archived_nanos: number | null;
  readonly created_by_principal_uid: string;
  readonly updated_by_principal_uid: string;
}

export interface BudgetReservationPlan {
  readonly budget: Budget;
  readonly dispatchUid: string;
  readonly turnUid: string;
  readonly window: ConcreteBudgetWindow;
  readonly windowKey: Uint8Array;
  readonly caps: UsageCaps;
}

export interface BudgetTargetAdmissionEvaluation {
  readonly turnUid: string;
  readonly participant: Participant;
  readonly runtime: BudgetAdmissionRuntimePlan;
  readonly effectiveCaps: UsageCaps;
  readonly reservations: readonly BudgetReservationPlan[];
  readonly violations: readonly MessageShape<typeof BudgetViolationSchema>[];
  readonly admittedAt: MessageShape<typeof TimestampSchema>;
}

export interface BudgetAdmissionUsage {
  readonly spentTokens: bigint;
  readonly reservedTokens: bigint;
  readonly spentCostMicros: bigint;
  readonly reservedCostMicros: bigint;
}

export interface ExecutionLeaseBudgetReservationRow {
  readonly budget_uid: string;
  readonly budget_revision_count: number;
  readonly window_key: SQLiteBlob;
  readonly admitted_at: SQLiteBlob;
  readonly total_token_count: SQLiteBlob | null;
  readonly remaining_token_count: SQLiteBlob | null;
  readonly cost_currency_ref: string | null;
  readonly total_cost_micros: SQLiteBlob | null;
  readonly remaining_cost_micros: SQLiteBlob | null;
  readonly reservation_sha256: SQLiteBlob;
  readonly budget_message: SQLiteBlob;
  readonly current_budget_message: SQLiteBlob;
  readonly kind: number;
  readonly starts_at: SQLiteBlob | null;
  readonly ends_at: SQLiteBlob | null;
}

export interface ExecutionLeaseBudgetBinding {
  readonly budgetUid: string;
  readonly budgetRevisionCount: number;
  readonly windowKey: Uint8Array;
  readonly reservationSha256: Uint8Array;
}

export interface ExecutionLeaseBudgetAdmission {
  readonly bindings: readonly ExecutionLeaseBudgetBinding[];
  readonly aggregateBindings: readonly ExecutionLeaseAggregateBinding[];
  readonly pricingBasisSha256?: Uint8Array;
}

export interface BudgetChargeBindingRow {
  readonly budget_uid: string;
  readonly budget_revision_count: number;
  readonly window_key: SQLiteBlob;
  readonly reservation_sha256: SQLiteBlob;
  readonly remaining_token_count: SQLiteBlob | null;
  readonly remaining_cost_micros: SQLiteBlob | null;
  readonly cost_currency_ref: string | null;
  readonly spent_token_count: SQLiteBlob;
  readonly reserved_token_count: SQLiteBlob;
  readonly spent_cost_micros: SQLiteBlob | null;
  readonly reserved_cost_micros: SQLiteBlob | null;
  readonly window_kind: number;
  readonly window_starts_at: SQLiteBlob | null;
  readonly window_ends_at: SQLiteBlob | null;
  readonly budget_message: SQLiteBlob;
  readonly current_budget_message: SQLiteBlob;
}

export function validateBudgetConsumedLeaseSupersessionControl(
  control: BudgetConsumedLeaseSupersessionControl,
): void {
  requireUID(
    control.executionLeaseUid,
    "Budget supersession execution_lease_uid",
  );
  if (
    control.workerGeneration <= 0n ||
    control.workerGeneration > MAX_UINT64
  ) {
    throw new DurableLedgerInvariantError(
      "Budget supersession Worker generation is invalid",
    );
  }
  timestampScalar(control.forceAt, "Budget supersession force_at");
}

export function validateBudgetRuntimePlan(
  plan: BudgetAdmissionRuntimePlan,
  policyRevisionSha256: Uint8Array,
  admittedAt: MessageShape<typeof TimestampSchema>,
): void {
  if (
    policyRevisionSha256.byteLength !== 32 ||
    plan.harnessRef.length === 0 ||
    plan.providerRef.length === 0 ||
    plan.modelRef.length === 0
  ) {
    throw new DurableLedgerInvariantError(
      "Budget runtime plan identity is invalid",
    );
  }
  try {
    validateHostUsageCaps(
      plan.finiteReservationCaps,
      "Budget runtime reservation",
    );
  } catch (error) {
    throw new DurableLedgerInvariantError(errorMessage(error));
  }
  if (
    (plan.pricingBasis === undefined) !== (plan.validBefore === undefined)
  ) {
    throw new DurableLedgerInvariantError(
      "Budget runtime pricing disposition is incomplete",
    );
  }
  if (plan.pricingBasis === undefined) {
    if (plan.finiteReservationCaps.maximumCost !== undefined) {
      throw new DurableLedgerInvariantError(
        "Budget runtime cost reservation lacks trusted pricing",
      );
    }
    return;
  }
  const basis = plan.pricingBasis;
  const validBefore = plan.validBefore!;
  const canonical = canonicalHostUsagePricingBasis({
    harnessRef: basis.harnessRef,
    providerRef: basis.providerRef,
    modelRef: basis.modelRef,
    currencyRef: basis.currencyRef,
    validFrom: basis.validFrom,
    validBefore: basis.validBefore,
    uncachedPromptMicrosPerMillionTokens:
      basis.uncachedPromptMicrosPerMillionTokens,
    cachedPromptMicrosPerMillionTokens:
      basis.cachedPromptMicrosPerMillionTokens,
    completionMicrosPerMillionTokens:
      basis.completionMicrosPerMillionTokens,
    policyRef: basis.policyRef,
    policyRevisionSha256: basis.policyRevisionSha256,
  });
  const digest = createHash("sha256").update(canonical).digest();
  const maximumCost = plan.finiteReservationCaps.maximumCost;
  if (
    basis.harnessRef !== plan.harnessRef ||
    basis.providerRef !== plan.providerRef ||
    basis.modelRef !== plan.modelRef ||
    maximumCost === undefined ||
    maximumCost.currencyRef !== basis.currencyRef ||
    !bytesEqual(canonical, basis.canonicalBytes) ||
    !bytesEqual(digest, basis.sha256) ||
    compareTimestamps(validBefore, basis.validBefore) !== 0 ||
    compareTimestamps(validBefore, admittedAt) <= 0
  ) {
    throw new DurableLedgerInvariantError(
      "Budget runtime pricing binding is invalid",
    );
  }
}

export function compareBudgetOrderKey(
  left: BudgetOrderKey,
  right: BudgetOrderKey,
): number {
  if (left.createdSeconds !== right.createdSeconds) {
    return left.createdSeconds < right.createdSeconds ? -1 : 1;
  }
  if (left.createdNanos !== right.createdNanos) {
    return left.createdNanos - right.createdNanos;
  }
  return left.budgetUid.localeCompare(right.budgetUid);
}

export function compareBudgetViolations(
  left: MessageShape<typeof BudgetViolationSchema>,
  right: MessageShape<typeof BudgetViolationSchema>,
): number {
  return compareUtf8(left.budgetUid, right.budgetUid) ||
    left.limitKind - right.limitKind;
}

export function executionLeaseBudgetInvalidationDigest(input: {
  readonly executionLeaseUid: string;
  readonly budgetUid: string;
  readonly revisionCount: number;
  readonly changeSeq: Uint8Array;
  readonly turnUid: string;
  readonly budgetRevisionCount: number;
  readonly windowKey: Uint8Array;
  readonly reservationSha256: Uint8Array;
  readonly priorLeaseState: ExecutionLeaseState;
  readonly maximumAdditionalTokens?: bigint;
  readonly currencyRef?: string;
  readonly maximumAdditionalCost?: bigint;
  readonly invalidatedAt: MessageShape<typeof TimestampSchema>;
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.execution-lease-budget-invalidation.v1"),
    UTF8_ENCODER.encode(input.executionLeaseUid),
    UTF8_ENCODER.encode(input.budgetUid),
    encodeSequence(BigInt(input.revisionCount)),
    input.changeSeq,
    UTF8_ENCODER.encode(input.turnUid),
    encodeSequence(BigInt(input.budgetRevisionCount)),
    input.windowKey,
    input.reservationSha256,
    encodeSequence(BigInt(input.priorLeaseState)),
    input.maximumAdditionalTokens === undefined
      ? new Uint8Array()
      : encodeSequence(input.maximumAdditionalTokens),
    UTF8_ENCODER.encode(input.currencyRef ?? ""),
    input.maximumAdditionalCost === undefined
      ? new Uint8Array()
      : encodeSequence(input.maximumAdditionalCost),
    canonicalProtoBytes(TimestampSchema, input.invalidatedAt),
  ]);
}

export function canonicalBudgetPreconsumeGenerationTeardownRequest(input: {
  readonly predecessorExecutionLeaseUid: string;
  readonly turnUid: string;
  readonly agentSessionUid: string;
  readonly workerGeneration: bigint;
  readonly predecessorLeaseSha256: Uint8Array;
  readonly invalidationSetSha256: Uint8Array;
  readonly idempotencyKey: string;
  readonly requestedAt: MessageShape<typeof TimestampSchema>;
}): Uint8Array {
  return canonicalLengthFramed([
    UTF8_ENCODER.encode(
      "spaces.budget-preconsume-generation-teardown-request.v1",
    ),
    UTF8_ENCODER.encode(input.predecessorExecutionLeaseUid),
    UTF8_ENCODER.encode(input.turnUid),
    UTF8_ENCODER.encode(input.agentSessionUid),
    encodeSequence(input.workerGeneration),
    input.predecessorLeaseSha256,
    input.invalidationSetSha256,
    UTF8_ENCODER.encode(input.idempotencyKey),
    canonicalProtoBytes(TimestampSchema, input.requestedAt),
  ]);
}

export function canonicalBudgetPreconsumeGenerationTeardownReceipt(input: {
  readonly predecessorExecutionLeaseUid: string;
  readonly workerGeneration: bigint;
  readonly teardownRequestSha256: Uint8Array;
  readonly nativeProof: Uint8Array;
  readonly nativeProofSha256: Uint8Array;
  readonly observedAt: MessageShape<typeof TimestampSchema>;
  readonly recordedAt: MessageShape<typeof TimestampSchema>;
}): Uint8Array {
  return canonicalLengthFramed([
    UTF8_ENCODER.encode(
      "spaces.budget-preconsume-generation-teardown-receipt.v1",
    ),
    UTF8_ENCODER.encode(input.predecessorExecutionLeaseUid),
    encodeSequence(input.workerGeneration),
    input.teardownRequestSha256,
    input.nativeProof,
    input.nativeProofSha256,
    canonicalProtoBytes(TimestampSchema, input.observedAt),
    canonicalProtoBytes(TimestampSchema, input.recordedAt),
  ]);
}

export function validateBudgetReservationCaps(caps: UsageCaps): void {
  try {
    validateHostUsageCaps(caps, "Budget reservation");
  } catch (error) {
    throw new DurableLedgerInvariantError(errorMessage(error));
  }
}

export function validateDurableBudgetDraft(draft: BudgetDraft): void {
  try {
    validateHostBudgetDraft(draft);
  } catch (error) {
    if (error instanceof HostBudgetPolicyError) {
      throw new DurableLedgerInvariantError(error.message);
    }
    throw error;
  }
}

export function validateBudgetStorageLimits(
  limits: BudgetStorageLimits,
): BudgetStorageLimits {
  const values = [
    limits.maxBudgetsPerHost,
    limits.maxBudgetsPerSpace,
    limits.maxWarningThresholdCount,
    limits.maxBudgetPageSize,
  ];
  if (
    values.some((value) => !Number.isSafeInteger(value) || value <= 0) ||
    limits.maxBudgetsPerSpace > limits.maxBudgetsPerHost ||
    limits.maxWarningThresholdCount > 99 ||
    limits.maxBudgetPageSize > MAXIMUM_BUDGET_PAGE_SIZE
  ) {
    throw new DurableLedgerInvariantError(
      "Budget storage limits are invalid",
    );
  }
  return Object.freeze({ ...limits });
}

export function cloneBudgetDraft(draft: BudgetDraft): BudgetDraft {
  return clone(BudgetDraftSchema, draft);
}

export function validateStoredBudgetShape(budget: Budget): void {
  requireTypedUID(budget.budgetUid, "bgt", "Budget.budget_uid");
  requireUID(
    budget.createdByPrincipalUid,
    "Budget.created_by_principal_uid",
  );
  requireUID(
    budget.updatedByPrincipalUid,
    "Budget.updated_by_principal_uid",
  );
  if (
    budget.revisionCount === 0 ||
    budget.scope === undefined ||
    budget.window === undefined ||
    budget.caps === undefined ||
    budget.createdAt === undefined ||
    budget.updatedAt === undefined ||
    (budget.state !== BudgetState.ACTIVE &&
      budget.state !== BudgetState.ARCHIVED) ||
    (budget.state === BudgetState.ACTIVE && budget.archivedAt !== undefined) ||
    (budget.state === BudgetState.ARCHIVED && budget.archivedAt === undefined)
  ) {
    throw new DurableLedgerInvariantError("stored Budget shape is invalid");
  }
  validateDurableBudgetDraft(create(BudgetDraftSchema, {
    displayName: budget.displayName,
    scope: clone(BudgetScopeSchema, budget.scope),
    window: clone(BudgetWindowSchema, budget.window),
    caps: clone(UsageCapsSchema, budget.caps),
    warningThresholdPercents: [...budget.warningThresholdPercents],
  }));
  timestampScalar(budget.createdAt, "Budget.created_at");
  timestampScalar(budget.updatedAt, "Budget.updated_at");
  if (compareTimestamps(budget.updatedAt, budget.createdAt) < 0) {
    throw new DurableLedgerInvariantError(
      "Budget.updated_at precedes created_at",
    );
  }
  if (budget.archivedAt !== undefined) {
    timestampScalar(budget.archivedAt, "Budget.archived_at");
    if (compareTimestamps(budget.archivedAt, budget.updatedAt) !== 0) {
      throw new DurableLedgerInvariantError(
        "Budget archive timestamp differs from update timestamp",
      );
    }
  }
}

export function providerBudgetAdjustmentDigest(input: {
  readonly attribution: UsageAttributionRevision;
  readonly budgetUid: string;
  readonly sourceRevisionCount: number;
  readonly budgetRevisionCount: number;
  readonly windowKey: Uint8Array;
  readonly reservationSha256: Uint8Array;
  readonly tokenDelta: bigint;
  readonly costDelta: bigint;
}): Uint8Array {
  return framedDigest("spaces.provider-budget-adjustment.v1", [
    createHash("sha256")
      .update(canonicalProtoBytes(UsageAttributionRevisionSchema, input.attribution))
      .digest(),
    UTF8_ENCODER.encode(input.budgetUid),
    uint32Bytes(input.sourceRevisionCount),
    uint32Bytes(input.budgetRevisionCount),
    input.windowKey,
    input.reservationSha256,
    encodeSignedMagnitude(input.tokenDelta),
    encodeSignedMagnitude(input.costDelta),
  ]);
}
