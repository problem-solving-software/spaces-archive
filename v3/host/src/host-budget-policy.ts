import type { MessageShape } from "@bufbuild/protobuf";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import type {
  MonetaryAmount,
  UsageCaps,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  MonetaryAmountSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  BudgetDraft,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import type {
  BudgetScope,
  BudgetWindow,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  BudgetWindowKind,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import { isCanonicalIso4217Currency } from "./host-usage-pricing.ts";

const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_INT64 = (1n << 63n) - 1n;
const MIN_TIMESTAMP_SECONDS = -62_135_596_800n;
const MAX_TIMESTAMP_SECONDS = 253_402_300_799n;

export class HostBudgetPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostBudgetPolicyError";
  }
}

export interface HostBudgetTargetContext {
  readonly spaceUid: string;
  readonly participantUid: string;
  readonly autonomySessionUid?: string;
  readonly providerRef?: string;
  readonly modelRef?: string;
}

export interface ConcreteBudgetWindow {
  readonly kind: BudgetWindowKind;
  readonly startsAt?: MessageShape<typeof TimestampSchema>;
  readonly endsAt?: MessageShape<typeof TimestampSchema>;
}

export function validateHostBudgetDraft(draft: BudgetDraft): void {
  if (
    draft.displayName.length === 0 ||
    unicodeScalarCount(draft.displayName) > 120 ||
    !hasValidUnicodeScalars(draft.displayName)
  ) {
    throw new HostBudgetPolicyError(
      "Budget display_name must contain 1..120 Unicode scalars",
    );
  }
  if (draft.scope === undefined) {
    throw new HostBudgetPolicyError("Budget scope is required");
  }
  validateHostBudgetScope(draft.scope);
  if (draft.window === undefined) {
    throw new HostBudgetPolicyError("Budget window is required");
  }
  concreteHostBudgetWindow(draft.window, new Date(0), true);
  if (draft.caps === undefined) {
    throw new HostBudgetPolicyError("Budget caps are required");
  }
  validateHostUsageCaps(draft.caps, "Budget caps");
  if (
    draft.warningThresholdPercents.length > 0 &&
    draft.caps.maximumCost === undefined
  ) {
    throw new HostBudgetPolicyError(
      "Budget warning thresholds require a cost cap",
    );
  }
  let previous = 0;
  for (const threshold of draft.warningThresholdPercents) {
    if (
      !Number.isSafeInteger(threshold) ||
      threshold < 1 ||
      threshold > 99 ||
      threshold <= previous
    ) {
      throw new HostBudgetPolicyError(
        "Budget warning thresholds must be sorted unique values from 1 through 99",
      );
    }
    previous = threshold;
  }
}

export function validateHostBudgetScope(scope: BudgetScope): void {
  if (
    scope.container.case === "hostWide"
      ? scope.container.value !== true
      : scope.container.case === "spaceUid"
      ? scope.container.value.length === 0
      : true
  ) {
    throw new HostBudgetPolicyError(
      "Budget scope requires exactly one valid container",
    );
  }
  for (const [label, value] of [
    ["participant_uid", scope.participantUid],
    ["autonomy_session_uid", scope.autonomySessionUid],
    ["provider_ref", scope.providerRef],
    ["model_ref", scope.modelRef],
  ] as const) {
    if (value !== undefined && value.length === 0) {
      throw new HostBudgetPolicyError(`Budget scope ${label} must not be empty`);
    }
  }
  if (scope.modelRef !== undefined && scope.providerRef === undefined) {
    throw new HostBudgetPolicyError(
      "Budget model_ref requires provider_ref",
    );
  }
}

export function hostBudgetMatches(
  scope: BudgetScope,
  context: HostBudgetTargetContext,
): boolean {
  validateHostBudgetScope(scope);
  if (context.spaceUid.length === 0 || context.participantUid.length === 0) {
    throw new HostBudgetPolicyError("Budget target context is incomplete");
  }
  return (
    (scope.container.case === "hostWide" ||
      (scope.container.case === "spaceUid" &&
        scope.container.value === context.spaceUid)) &&
    (scope.participantUid === undefined ||
      scope.participantUid === context.participantUid) &&
    (scope.autonomySessionUid === undefined ||
      scope.autonomySessionUid === context.autonomySessionUid) &&
    (scope.providerRef === undefined ||
      scope.providerRef === context.providerRef) &&
    (scope.modelRef === undefined || scope.modelRef === context.modelRef)
  );
}

export function concreteHostBudgetWindow(
  window: BudgetWindow,
  now: Date,
  validateOnly = false,
): ConcreteBudgetWindow | undefined {
  const nowMilliseconds = now.getTime();
  if (!Number.isFinite(nowMilliseconds)) {
    throw new HostBudgetPolicyError("Host budget clock is invalid");
  }
  const hasStarts = window.startsAt !== undefined;
  const hasEnds = window.endsAt !== undefined;
  const hasRolling = window.rollingWindowMs !== undefined;
  switch (window.kind) {
    case BudgetWindowKind.LIFETIME:
      requireNoVariantFields(hasStarts, hasEnds, hasRolling);
      return { kind: window.kind };
    case BudgetWindowKind.FIXED: {
      if (!hasStarts || !hasEnds || hasRolling) {
        throw new HostBudgetPolicyError(
          "FIXED Budget window requires only starts_at and ends_at",
        );
      }
      const starts = timestampNanoseconds(window.startsAt!, "Budget starts_at");
      const ends = timestampNanoseconds(window.endsAt!, "Budget ends_at");
      if (starts >= ends) {
        throw new HostBudgetPolicyError(
          "FIXED Budget window must have starts_at before ends_at",
        );
      }
      if (validateOnly) {
        return {
          kind: window.kind,
          startsAt: cloneTimestamp(window.startsAt!),
          endsAt: cloneTimestamp(window.endsAt!),
        };
      }
      const nowNanos = dateNanoseconds(now);
      return nowNanos >= starts && nowNanos < ends
        ? {
          kind: window.kind,
          startsAt: cloneTimestamp(window.startsAt!),
          endsAt: cloneTimestamp(window.endsAt!),
        }
        : undefined;
    }
    case BudgetWindowKind.ROLLING: {
      if (hasStarts || hasEnds || !hasRolling) {
        throw new HostBudgetPolicyError(
          "ROLLING Budget window requires only rolling_window_ms",
        );
      }
      const duration = window.rollingWindowMs!;
      if (
        duration <= 0n ||
        duration > MAX_UINT64 ||
        duration > BigInt(Number.MAX_SAFE_INTEGER)
      ) {
        throw new HostBudgetPolicyError(
          "ROLLING Budget window duration is invalid",
        );
      }
      const startsAt = new Date(nowMilliseconds - Number(duration));
      if (!Number.isFinite(startsAt.getTime())) {
        throw new HostBudgetPolicyError(
          "ROLLING Budget window is outside the timestamp range",
        );
      }
      return {
        kind: window.kind,
        startsAt: timestamp(startsAt),
        endsAt: timestamp(now),
      };
    }
    case BudgetWindowKind.UTC_DAY:
    case BudgetWindowKind.UTC_WEEK:
    case BudgetWindowKind.UTC_MONTH: {
      requireNoVariantFields(hasStarts, hasEnds, hasRolling);
      const startsAt = new Date(nowMilliseconds);
      startsAt.setUTCHours(0, 0, 0, 0);
      if (window.kind === BudgetWindowKind.UTC_WEEK) {
        startsAt.setUTCDate(
          startsAt.getUTCDate() - ((startsAt.getUTCDay() + 6) % 7),
        );
      } else if (window.kind === BudgetWindowKind.UTC_MONTH) {
        startsAt.setUTCDate(1);
      }
      const endsAt = new Date(startsAt);
      if (window.kind === BudgetWindowKind.UTC_DAY) {
        endsAt.setUTCDate(endsAt.getUTCDate() + 1);
      } else if (window.kind === BudgetWindowKind.UTC_WEEK) {
        endsAt.setUTCDate(endsAt.getUTCDate() + 7);
      } else {
        endsAt.setUTCMonth(endsAt.getUTCMonth() + 1);
      }
      return {
        kind: window.kind,
        startsAt: timestamp(startsAt),
        endsAt: timestamp(endsAt),
      };
    }
    default:
      throw new HostBudgetPolicyError("Budget window kind is unspecified");
  }
}

export function hostBudgetWindowContains(
  window: BudgetWindow,
  occurredAt: MessageShape<typeof TimestampSchema>,
  now: Date,
): boolean {
  const concrete = concreteHostBudgetWindow(window, now);
  if (concrete === undefined) return false;
  const occurred = timestampNanoseconds(occurredAt, "Budget occurrence");
  const starts = concrete.startsAt === undefined
    ? undefined
    : timestampNanoseconds(concrete.startsAt, "Budget window starts_at");
  const ends = concrete.endsAt === undefined
    ? undefined
    : timestampNanoseconds(concrete.endsAt, "Budget window ends_at");
  return (
    (starts === undefined ||
      (window.kind === BudgetWindowKind.ROLLING
        ? occurred > starts
        : occurred >= starts)) &&
    (ends === undefined ||
      (window.kind === BudgetWindowKind.ROLLING
        ? occurred <= ends
        : occurred < ends))
  );
}

export function validateHostUsageCaps(caps: UsageCaps, label: string): void {
  if (
    caps.maximumTokenCount === undefined &&
    caps.maximumCost === undefined
  ) {
    throw new HostBudgetPolicyError(`${label} must contain at least one cap`);
  }
  if (
    caps.maximumTokenCount !== undefined &&
    (caps.maximumTokenCount <= 0n || caps.maximumTokenCount > MAX_UINT64)
  ) {
    throw new HostBudgetPolicyError(`${label} token cap must be positive`);
  }
  if (caps.maximumCost !== undefined) {
    validatePositiveMoney(caps.maximumCost, `${label} cost cap`);
  }
}

export function intersectHostUsageCaps(
  layers: readonly UsageCaps[],
): UsageCaps {
  const tokenCaps: bigint[] = [];
  const costCaps: MonetaryAmount[] = [];
  for (const layer of layers) {
    validateHostUsageCaps(layer, "Usage cap layer");
    if (layer.maximumTokenCount !== undefined) {
      tokenCaps.push(layer.maximumTokenCount);
    }
    if (layer.maximumCost !== undefined) costCaps.push(layer.maximumCost);
  }
  const currencies = new Set(costCaps.map((cost) => cost.currencyRef));
  if (currencies.size > 1) {
    throw new HostBudgetPolicyError(
      "Cost cap layers use incompatible currencies",
    );
  }
  return create(UsageCapsSchema, {
    ...(tokenCaps.length > 0
      ? { maximumTokenCount: tokenCaps.reduce(minBigInt) }
      : {}),
    ...(costCaps.length > 0
      ? {
        maximumCost: create(MonetaryAmountSchema, {
          currencyRef: costCaps[0]!.currencyRef,
          amountMicros: costCaps.map((cost) => cost.amountMicros)
            .reduce(minBigInt),
        }),
      }
      : {}),
  });
}

export function concreteBudgetWindowKey(
  window: ConcreteBudgetWindow,
): string {
  return [
    String(window.kind),
    window.startsAt === undefined
      ? ""
      : timestampNanoseconds(window.startsAt, "Budget window starts_at").toString(),
    window.endsAt === undefined
      ? ""
      : timestampNanoseconds(window.endsAt, "Budget window ends_at").toString(),
  ].join(":");
}

function validatePositiveMoney(value: MonetaryAmount, label: string): void {
  if (
    !isCanonicalIso4217Currency(value.currencyRef) ||
    value.amountMicros <= 0n ||
    value.amountMicros > MAX_INT64
  ) {
    throw new HostBudgetPolicyError(
      `${label} must be positive int64 micros in an ISO-4217 currency`,
    );
  }
}

function requireNoVariantFields(
  hasStarts: boolean,
  hasEnds: boolean,
  hasRolling: boolean,
): void {
  if (hasStarts || hasEnds || hasRolling) {
    throw new HostBudgetPolicyError(
      "Budget window carries fields forbidden for its kind",
    );
  }
}

function timestampNanoseconds(
  value: MessageShape<typeof TimestampSchema>,
  label: string,
): bigint {
  if (
    value.seconds < MIN_TIMESTAMP_SECONDS ||
    value.seconds > MAX_TIMESTAMP_SECONDS ||
    value.nanos < 0 ||
    value.nanos > 999_999_999
  ) {
    throw new HostBudgetPolicyError(`${label} is invalid`);
  }
  return value.seconds * 1_000_000_000n + BigInt(value.nanos);
}

function dateNanoseconds(value: Date): bigint {
  const milliseconds = value.getTime();
  const seconds = Math.floor(milliseconds / 1_000);
  return BigInt(seconds) * 1_000_000_000n +
    BigInt(Math.trunc((milliseconds - seconds * 1_000) * 1_000_000));
}

function timestamp(value: Date): MessageShape<typeof TimestampSchema> {
  const milliseconds = value.getTime();
  if (!Number.isFinite(milliseconds)) {
    throw new HostBudgetPolicyError("Budget timestamp is invalid");
  }
  const seconds = Math.floor(milliseconds / 1_000);
  return create(TimestampSchema, {
    seconds: BigInt(seconds),
    nanos: Math.trunc((milliseconds - seconds * 1_000) * 1_000_000),
  });
}

function cloneTimestamp(
  value: MessageShape<typeof TimestampSchema>,
): MessageShape<typeof TimestampSchema> {
  timestampNanoseconds(value, "Budget timestamp");
  return create(TimestampSchema, {
    seconds: value.seconds,
    nanos: value.nanos,
  });
}

function minBigInt(left: bigint, right: bigint): bigint {
  return left < right ? left : right;
}

function unicodeScalarCount(value: string): number {
  return [...value].length;
}

function hasValidUnicodeScalars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false;
    }
  }
  return true;
}
