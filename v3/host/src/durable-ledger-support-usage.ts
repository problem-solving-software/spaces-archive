/**
 * Support functions extracted from durable-space-ledger.ts (Task 1).
 *
 * Pure move: these were already free functions outside the repository class.
 * No behaviour change. Immutable split provenance: 60a32ef.
 */

import {
  create,
} from "@bufbuild/protobuf";

import type {
  Turn,
  TurnUsage,
  UsageCaps,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  AgentSession,
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";

import {
  UsageAccountingSource,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  UsageAttributionRevision,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  isCanonicalIso4217Currency,
} from "./host-usage-pricing.ts";
import {
  DurableLedgerInvariantError,
  MAX_INT64,
  MAX_UINT64,
  SQLiteBlob,
  UTF8_ENCODER,
  UsageAttributionOrderKey,
  UsageAttributionReadQuery,
} from "./durable-space-ledger.ts";
import {
  compareTimestamps,
  compareUtf8,
  encodeSignedMagnitude,
  framedDigest,
  requireUID,
  timestampScalar,
  uint32Bytes,
} from "./durable-ledger-support-misc.ts";

export interface UsageAccountingReadRow {
  readonly accounting_seq: SQLiteBlob;
  readonly turn_uid?: string;
  readonly revision_count?: number;
  readonly space_uid: string;
  readonly thread_uid: string;
  readonly participant_uid: string;
  readonly dispatch_uid: string | null;
  readonly autonomy_session_uid: string | null;
  readonly execution_lease_uid: string | null;
  readonly provider_ref: string | null;
  readonly model_ref: string | null;
  readonly occurred_seconds: number;
  readonly occurred_nanos: number;
  readonly terminal: number;
  readonly token_source: number;
  readonly prompt_token_delta: SQLiteBlob;
  readonly completion_token_delta: SQLiteBlob;
  readonly cached_prompt_token_delta: SQLiteBlob;
  readonly cost_currency_ref: string | null;
  readonly cost_delta_micros: SQLiteBlob | null;
  readonly cost_source: number | null;
  readonly prompt_token_delta_negative: number;
  readonly completion_token_delta_negative: number;
  readonly cached_prompt_token_delta_negative: number;
  readonly cost_delta_negative: number;
  readonly pricing_basis_sha256: SQLiteBlob | null;
  readonly message: SQLiteBlob;
}

export function validateUsageAttributionReadQuery(
  query: UsageAttributionReadQuery,
): void {
  const subject = query.scope.subject;
  switch (subject.case) {
    case "hostWide":
      if (!subject.value) {
        throw new DurableLedgerInvariantError(
          "usage query host_wide must be true",
        );
      }
      break;
    case "spaceUid":
    case "participantUid":
    case "turnUid":
    case "dispatchUid":
    case "autonomySessionUid":
      requireUID(subject.value, `usage query ${subject.case}`);
      break;
    default:
      throw new DurableLedgerInvariantError(
        "usage query scope must select one subject",
      );
  }
  if (query.scope.providerRef !== undefined) {
    requireUID(query.scope.providerRef, "usage query provider_ref");
  }
  if (query.scope.modelRef !== undefined) {
    requireUID(query.scope.modelRef, "usage query model_ref");
  }
  if (query.occurredFromAt !== undefined) {
    timestampScalar(query.occurredFromAt, "usage query occurred_from_at");
  }
  if (query.occurredBeforeAt !== undefined) {
    timestampScalar(query.occurredBeforeAt, "usage query occurred_before_at");
  }
  if (
    query.occurredFromAt !== undefined &&
    query.occurredBeforeAt !== undefined &&
    compareTimestamps(query.occurredFromAt, query.occurredBeforeAt) >= 0
  ) {
    throw new DurableLedgerInvariantError(
      "usage query time interval is empty or reversed",
    );
  }
  if (query.allowedSpaceUids !== undefined) {
    for (const spaceUid of query.allowedSpaceUids) {
      requireUID(spaceUid, "usage query allowed Space uid");
    }
  }
}

export function validateUsageAttributionForAccounting(
  attribution: UsageAttributionRevision,
): void {
  requireUID(attribution.turnUid, "usage attribution turn_uid");
  requireUID(attribution.spaceUid, "usage attribution space_uid");
  requireUID(attribution.threadUid, "usage attribution thread_uid");
  requireUID(attribution.participantUid, "usage attribution participant_uid");
  if (
    attribution.usageRevisionCount <= 0 ||
    attribution.usageRevisionCount > 0xffff_ffff ||
    attribution.cumulativeUsage === undefined ||
    attribution.occurredAt === undefined ||
    attribution.accountedAt === undefined ||
    ![
      UsageAccountingSource.PROVIDER_REPORTED,
      UsageAccountingSource.HOST_ESTIMATED,
      UsageAccountingSource.PROVIDER_RECONCILED,
    ].includes(attribution.tokenSource)
  ) {
    throw new DurableLedgerInvariantError(
      "usage attribution accounting shape is invalid",
    );
  }
  validateCumulativeTurnUsage(
    attribution.cumulativeUsage,
    "usage attribution cumulative usage",
  );
  timestampScalar(attribution.occurredAt, "usage attribution occurred_at");
  timestampScalar(attribution.accountedAt, "usage attribution accounted_at");
  if (
    (attribution.cumulativeUsage.cost === undefined) !==
      (attribution.costSource === undefined) ||
    (
      attribution.costSource !== undefined &&
      attribution.costSource !==
        (
          attribution.tokenSource ===
              UsageAccountingSource.PROVIDER_RECONCILED
            ? UsageAccountingSource.PROVIDER_RECONCILED
            : UsageAccountingSource.HOST_ESTIMATED
        )
    )
  ) {
    throw new DurableLedgerInvariantError(
      "usage attribution cost provenance is invalid",
    );
  }
  if (
    attribution.sourceEvidenceSha256 !== undefined &&
    attribution.sourceEvidenceSha256.byteLength !== 32
  ) {
    throw new DurableLedgerInvariantError(
      "usage attribution evidence digest must be 32 bytes",
    );
  }
}

export function usageAttributionMatchesExecution(
  attribution: UsageAttributionRevision,
  lease: ExecutionLease,
  session: AgentSession,
  turn: Turn,
): boolean {
  return attribution.turnUid === turn.turnUid &&
    attribution.spaceUid === turn.spaceUid &&
    attribution.threadUid === turn.threadUid &&
    attribution.participantUid === turn.participantUid &&
    attribution.dispatchUid === turn.dispatchUid &&
    attribution.autonomySessionUid === lease.autonomySessionUid &&
    attribution.executionLeaseUid === lease.executionLeaseUid &&
    attribution.providerRef === session.providerRef &&
    attribution.modelRef === session.modelRef &&
    attribution.tokenSource === UsageAccountingSource.PROVIDER_REPORTED &&
    (
      attribution.cumulativeUsage?.cost === undefined
        ? attribution.costSource === undefined
        : attribution.costSource === UsageAccountingSource.HOST_ESTIMATED
    );
}

export function usageAttributionMatchesQuery(
  attribution: UsageAttributionRevision,
  query: UsageAttributionReadQuery,
): boolean {
  if (
    query.allowedSpaceUids !== undefined &&
    !query.allowedSpaceUids.has(attribution.spaceUid)
  ) {
    return false;
  }
  const subject = query.scope.subject;
  const subjectMatches = subject.case === "hostWide"
    ? subject.value
    : subject.case === "spaceUid"
    ? attribution.spaceUid === subject.value
    : subject.case === "participantUid"
    ? attribution.participantUid === subject.value
    : subject.case === "turnUid"
    ? attribution.turnUid === subject.value
    : subject.case === "dispatchUid"
    ? attribution.dispatchUid === subject.value
    : subject.case === "autonomySessionUid"
    ? attribution.autonomySessionUid === subject.value
    : false;
  if (
    !subjectMatches ||
    (query.scope.providerRef !== undefined &&
      attribution.providerRef !== query.scope.providerRef) ||
    (query.scope.modelRef !== undefined &&
      attribution.modelRef !== query.scope.modelRef)
  ) {
    return false;
  }
  if (
    query.occurredFromAt !== undefined &&
    compareTimestamps(attribution.occurredAt!, query.occurredFromAt) < 0
  ) {
    return false;
  }
  return query.occurredBeforeAt === undefined ||
    compareTimestamps(attribution.occurredAt!, query.occurredBeforeAt) < 0;
}

export function usageAttributionOrderKey(
  attribution: UsageAttributionRevision,
): UsageAttributionOrderKey {
  return {
    occurredSeconds: attribution.occurredAt!.seconds,
    occurredNanos: attribution.occurredAt!.nanos,
    turnUid: attribution.turnUid,
    revisionCount: attribution.usageRevisionCount,
  };
}

export function compareUsageAttributionOrder(
  left: UsageAttributionOrderKey,
  right: UsageAttributionOrderKey,
): number {
  return left.occurredSeconds < right.occurredSeconds
    ? -1
    : left.occurredSeconds > right.occurredSeconds
    ? 1
    : left.occurredNanos - right.occurredNanos ||
      compareUtf8(left.turnUid, right.turnUid) ||
      left.revisionCount - right.revisionCount;
}

export function checkedUsageTotalAdd(left: bigint, right: bigint): bigint {
  const result = left + right;
  if (result < 0n || result > MAX_UINT64) {
    throw new DurableLedgerInvariantError("usage total overflowed uint64");
  }
  return result;
}

export function validateCumulativeTurnUsage(usage: TurnUsage, label: string): void {
  if (
    usage.promptTokenCount < 0n ||
    usage.completionTokenCount < 0n ||
    (usage.cachedPromptTokenCount !== undefined &&
      (usage.cachedPromptTokenCount < 0n ||
        usage.cachedPromptTokenCount > usage.promptTokenCount))
  ) {
    throw new DurableLedgerInvariantError(
      `${label} must be nonnegative with cached prompt no greater than prompt`,
    );
  }
  if (
    usage.cost !== undefined &&
    (
      !isCanonicalIso4217Currency(usage.cost.currencyRef) ||
      usage.cost.amountMicros < 0n ||
      usage.cost.amountMicros > MAX_INT64
    )
  ) {
    throw new DurableLedgerInvariantError(
      `${label} cost must have a canonical currency and nonnegative int64 amount`,
    );
  }
}

export function subtractCumulativeTurnUsage(
  current: TurnUsage,
  previous: TurnUsage,
): TurnUsage {
  validateCumulativeTurnUsage(previous, "stored lease cumulative usage");
  const currentCached = current.cachedPromptTokenCount ?? 0n;
  const previousCached = previous.cachedPromptTokenCount ?? 0n;
  if (
    current.promptTokenCount < previous.promptTokenCount ||
    current.completionTokenCount < previous.completionTokenCount ||
    currentCached < previousCached ||
    (previous.cost !== undefined && current.cost === undefined) ||
    (
      previous.cost !== undefined &&
      current.cost !== undefined &&
      (
        previous.cost.currencyRef !== current.cost.currencyRef ||
        current.cost.amountMicros < previous.cost.amountMicros
      )
    )
  ) {
    throw new DurableLedgerInvariantError(
      "ReportUsage lease cumulative usage regressed",
    );
  }
  return create(TurnUsageSchema, {
    promptTokenCount: current.promptTokenCount - previous.promptTokenCount,
    completionTokenCount:
      current.completionTokenCount - previous.completionTokenCount,
    ...(
      current.cachedPromptTokenCount === undefined &&
        previous.cachedPromptTokenCount === undefined
        ? {}
        : { cachedPromptTokenCount: currentCached - previousCached }
    ),
    ...(current.cost === undefined
      ? {}
      : {
        cost: {
          currencyRef: current.cost.currencyRef,
          amountMicros:
            current.cost.amountMicros - (previous.cost?.amountMicros ?? 0n),
        },
      }),
  });
}

export interface SignedTurnUsageDelta {
  readonly promptTokenCount: bigint;
  readonly completionTokenCount: bigint;
  readonly cachedPromptTokenCount: bigint;
  readonly costCurrencyRef: string;
  readonly costAmountMicros: bigint;
}

export function subtractReconciledTurnUsage(
  current: TurnUsage,
  previous: TurnUsage,
): SignedTurnUsageDelta {
  validateCumulativeTurnUsage(current, "reconciled cumulative usage");
  validateCumulativeTurnUsage(previous, "base cumulative usage");
  if (
    current.cost === undefined ||
    previous.cost === undefined ||
    current.cost.currencyRef !== previous.cost.currencyRef
  ) {
    throw new DurableLedgerInvariantError(
      "provider reconciliation requires complete same-currency cost",
    );
  }
  return {
    promptTokenCount:
      current.promptTokenCount - previous.promptTokenCount,
    completionTokenCount:
      current.completionTokenCount - previous.completionTokenCount,
    cachedPromptTokenCount:
      (current.cachedPromptTokenCount ?? 0n) -
      (previous.cachedPromptTokenCount ?? 0n),
    costCurrencyRef: current.cost.currencyRef,
    costAmountMicros:
      current.cost.amountMicros - previous.cost.amountMicros,
  };
}

export function addTurnUsage(left: TurnUsage, right: TurnUsage): TurnUsage {
  validateCumulativeTurnUsage(left, "stored Turn cumulative usage");
  validateCumulativeTurnUsage(right, "ReportUsage delta");
  const promptTokenCount = left.promptTokenCount + right.promptTokenCount;
  const completionTokenCount =
    left.completionTokenCount + right.completionTokenCount;
  const cachedPromptTokenCount =
    (left.cachedPromptTokenCount ?? 0n) +
    (right.cachedPromptTokenCount ?? 0n);
  if (
    promptTokenCount > MAX_UINT64 ||
    completionTokenCount > MAX_UINT64 ||
    cachedPromptTokenCount > MAX_UINT64
  ) {
    throw new DurableLedgerInvariantError("ReportUsage Turn cumulative usage overflowed");
  }
  if (
    left.cost !== undefined &&
    right.cost !== undefined &&
    left.cost.currencyRef !== right.cost.currencyRef
  ) {
    throw new DurableLedgerInvariantError(
      "ReportUsage cannot aggregate different cost currencies for one Turn",
    );
  }
  const currencyRef = left.cost?.currencyRef ?? right.cost?.currencyRef;
  const amountMicros =
    (left.cost?.amountMicros ?? 0n) + (right.cost?.amountMicros ?? 0n);
  if (amountMicros > MAX_INT64) {
    throw new DurableLedgerInvariantError("ReportUsage Turn cost overflowed");
  }
  return create(TurnUsageSchema, {
    promptTokenCount,
    completionTokenCount,
    ...(left.cachedPromptTokenCount === undefined &&
        right.cachedPromptTokenCount === undefined
      ? {}
      : { cachedPromptTokenCount }),
    ...(currencyRef === undefined
      ? {}
      : { cost: { currencyRef, amountMicros } }),
  });
}

export function turnUsageHasNonzeroValue(usage: TurnUsage): boolean {
  return usage.promptTokenCount !== 0n ||
    usage.completionTokenCount !== 0n ||
    (usage.cachedPromptTokenCount ?? 0n) !== 0n ||
    (usage.cost?.amountMicros ?? 0n) !== 0n;
}

export function requireNoWiderUsageCaps(
  actual: {
    readonly maximumTokenCount?: bigint | undefined;
    readonly maximumCost?: {
      readonly currencyRef: string;
      readonly amountMicros: bigint;
    } | undefined;
  },
  ceiling: UsageCaps,
  label: string,
): void {
  if (
    ceiling.maximumTokenCount !== undefined &&
    (
      actual.maximumTokenCount === undefined ||
      actual.maximumTokenCount <= 0n ||
      actual.maximumTokenCount > ceiling.maximumTokenCount
    )
  ) {
    throw new DurableLedgerInvariantError(
      `ExecutionLease exceeds ${label} token cap`,
    );
  }
  if (
    ceiling.maximumCost !== undefined &&
    (
      actual.maximumCost === undefined ||
      actual.maximumCost.currencyRef !== ceiling.maximumCost.currencyRef ||
      actual.maximumCost.amountMicros <= 0n ||
      actual.maximumCost.amountMicros > ceiling.maximumCost.amountMicros
    )
  ) {
    throw new DurableLedgerInvariantError(
      `ExecutionLease exceeds ${label} cost cap`,
    );
  }
}

export function usageCapsStrictlyDecrease(
  previous: UsageCaps,
  next: UsageCaps,
): boolean {
  if (
    (previous.maximumTokenCount === undefined) !==
      (next.maximumTokenCount === undefined) ||
    (previous.maximumCost === undefined) !==
      (next.maximumCost === undefined) ||
    (
      previous.maximumCost !== undefined &&
      next.maximumCost !== undefined &&
      previous.maximumCost.currencyRef !== next.maximumCost.currencyRef
    )
  ) {
    return false;
  }
  const tokenDecreased =
    previous.maximumTokenCount !== undefined &&
    next.maximumTokenCount! < previous.maximumTokenCount;
  const costDecreased =
    previous.maximumCost !== undefined &&
    next.maximumCost!.amountMicros < previous.maximumCost.amountMicros;
  const tokenNotIncreased =
    previous.maximumTokenCount === undefined ||
    next.maximumTokenCount! <= previous.maximumTokenCount;
  const costNotIncreased =
    previous.maximumCost === undefined ||
    next.maximumCost!.amountMicros <= previous.maximumCost.amountMicros;
  return tokenNotIncreased && costNotIncreased &&
    (tokenDecreased || costDecreased);
}

export function providerUsageReconciliationDigest(input: {
  readonly normalizedRequestSha256: Uint8Array;
  readonly responseSha256: Uint8Array;
  readonly occurredAt: Uint8Array;
  readonly accountedAt: Uint8Array;
}): Uint8Array {
  return framedDigest("spaces.provider-usage-reconciliation.v1", [
    input.normalizedRequestSha256,
    input.responseSha256,
    input.occurredAt,
    input.accountedAt,
  ]);
}

export function providerUsageAdjustmentDigest(input: {
  readonly turnUid: string;
  readonly revisionCount: number;
  readonly delta: SignedTurnUsageDelta;
}): Uint8Array {
  return framedDigest("spaces.provider-usage-adjustment.v1", [
    UTF8_ENCODER.encode(input.turnUid),
    uint32Bytes(input.revisionCount),
    encodeSignedMagnitude(input.delta.promptTokenCount),
    encodeSignedMagnitude(input.delta.completionTokenCount),
    encodeSignedMagnitude(input.delta.cachedPromptTokenCount),
    UTF8_ENCODER.encode(input.delta.costCurrencyRef),
    encodeSignedMagnitude(input.delta.costAmountMicros),
  ]);
}
