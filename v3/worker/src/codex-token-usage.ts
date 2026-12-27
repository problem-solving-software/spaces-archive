import { create, equals, type MessageShape } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import {
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  CODEX_APP_SERVER_SUPPORTED_SCHEMA,
  CodexAppServerError,
} from "./codex-app-server-adapter.ts";

const EVIDENCE_DOMAIN = new TextEncoder().encode(
  "spaces.openai.codex-app-server/token-usage-evidence/v2\0",
);
const IDEMPOTENCY_PREFIX = "codex-usage:";

export interface NormalizedCodexTokenUsage {
  readonly leaseCumulativeUsage: MessageShape<typeof TurnUsageSchema>;
  readonly providerCumulativeUsage: MessageShape<typeof TurnUsageSchema>;
  readonly sourceEvidenceSha256: Uint8Array;
  readonly idempotencyKey: string;
  readonly duplicate: boolean;
}

interface TokenBreakdown {
  readonly inputTokens: bigint;
  readonly cachedInputTokens: bigint;
  readonly outputTokens: bigint;
  readonly reasoningOutputTokens: bigint;
  readonly totalTokens: bigint;
  readonly cacheWriteInputTokens: bigint;
}

/**
 * Normalizes the pinned Codex fresh-thread usage notification.
 * `tokenUsage.total` is lease-local because this path starts one new provider
 * thread under the lease. Resumed threads use the explicit baseline path below.
 */
export function normalizeFreshCodexTokenUsage(
  params: unknown,
  expectedThreadId: string,
  expectedTurnId: string,
  previous?: MessageShape<typeof TurnUsageSchema>,
): NormalizedCodexTokenUsage {
  const observation = parseObservation(params, expectedThreadId, expectedTurnId);
  const providerCumulativeUsage = usageFromBreakdown(observation.total);
  if (previous !== undefined && !usageAtLeast(providerCumulativeUsage, previous)) {
    throw new CodexAppServerError("HARNESS_USAGE_REGRESSION");
  }
  return normalizedUsage(
    expectedThreadId,
    expectedTurnId,
    providerCumulativeUsage,
    providerCumulativeUsage,
    undefined,
    previous,
  );
}

/** Captures the provider's prior thread cumulative as a durable zero-charge report. */
export function captureResumedCodexTokenUsageBaseline(
  params: unknown,
  expectedThreadId: string,
  expectedPriorTurnId: string,
): NormalizedCodexTokenUsage {
  const observation = parseObservation(params, expectedThreadId, expectedPriorTurnId);
  const providerCumulativeUsage = usageFromBreakdown(observation.total);
  return normalizedUsage(
    expectedThreadId,
    expectedPriorTurnId,
    providerCumulativeUsage,
    create(TurnUsageSchema, {
      promptTokenCount: 0n,
      completionTokenCount: 0n,
      cachedPromptTokenCount: 0n,
    }),
    providerCumulativeUsage,
  );
}

/** Converts a resumed thread cumulative into the active lease's cumulative delta. */
export function normalizeResumedCodexTokenUsage(
  params: unknown,
  expectedThreadId: string,
  expectedTurnId: string,
  baseline: NormalizedCodexTokenUsage,
  previous?: NormalizedCodexTokenUsage,
): NormalizedCodexTokenUsage {
  const observation = parseObservation(params, expectedThreadId, expectedTurnId);
  const providerCumulativeUsage = usageFromBreakdown(observation.total);
  if (
    !usageAtLeast(providerCumulativeUsage, baseline.providerCumulativeUsage) ||
    (previous !== undefined &&
      !usageAtLeast(providerCumulativeUsage, previous.providerCumulativeUsage))
  ) {
    throw new CodexAppServerError("HARNESS_USAGE_REGRESSION");
  }
  const leaseCumulativeUsage = subtractUsage(
    providerCumulativeUsage,
    baseline.providerCumulativeUsage,
  );
  if (
    previous !== undefined &&
    !usageAtLeast(leaseCumulativeUsage, previous.leaseCumulativeUsage)
  ) {
    throw new CodexAppServerError("HARNESS_USAGE_REGRESSION");
  }
  return normalizedUsage(
    expectedThreadId,
    expectedTurnId,
    providerCumulativeUsage,
    leaseCumulativeUsage,
    baseline.providerCumulativeUsage,
    previous?.leaseCumulativeUsage,
  );
}

function parseObservation(
  params: unknown,
  expectedThreadId: string,
  expectedTurnId: string,
): { readonly total: TokenBreakdown } {
  const root = exactRecord(
    params,
    ["threadId", "tokenUsage", "turnId"],
    [],
  );
  if (
    root.threadId !== expectedThreadId ||
    root.turnId !== expectedTurnId
  ) {
    throw new CodexAppServerError("HARNESS_USAGE_CORRELATION_MISMATCH");
  }
  const tokenUsage = exactRecord(
    root.tokenUsage,
    ["last", "total"],
    ["modelContextWindow"],
  );
  if (Object.hasOwn(tokenUsage, "modelContextWindow")) {
    const value = tokenUsage.modelContextWindow;
    if (
      value !== null &&
      (!Number.isSafeInteger(value) || (value as number) < 0)
    ) {
      throw new CodexAppServerError("HARNESS_USAGE_INVALID");
    }
  }
  const last = breakdown(tokenUsage.last);
  const total = breakdown(tokenUsage.total);
  if (!breakdownAtLeast(total, last)) {
    throw new CodexAppServerError("HARNESS_USAGE_INVALID");
  }
  return { total };
}

function normalizedUsage(
  threadId: string,
  turnId: string,
  providerCumulativeUsage: MessageShape<typeof TurnUsageSchema>,
  leaseCumulativeUsage: MessageShape<typeof TurnUsageSchema>,
  providerBaselineUsage?: MessageShape<typeof TurnUsageSchema>,
  previousLeaseUsage?: MessageShape<typeof TurnUsageSchema>,
): NormalizedCodexTokenUsage {
  const sourceEvidenceSha256 = usageEvidenceDigest(
    threadId,
    turnId,
    providerCumulativeUsage,
    leaseCumulativeUsage,
    providerBaselineUsage,
  );
  return {
    leaseCumulativeUsage,
    providerCumulativeUsage,
    sourceEvidenceSha256,
    idempotencyKey:
      `${IDEMPOTENCY_PREFIX}${Buffer.from(sourceEvidenceSha256).toString("hex")}`,
    duplicate: previousLeaseUsage !== undefined &&
      equals(TurnUsageSchema, leaseCumulativeUsage, previousLeaseUsage),
  };
}

function usageFromBreakdown(
  value: TokenBreakdown,
): MessageShape<typeof TurnUsageSchema> {
  return create(TurnUsageSchema, {
    promptTokenCount: value.inputTokens,
    completionTokenCount: value.outputTokens,
    cachedPromptTokenCount: value.cachedInputTokens,
  });
}

function subtractUsage(
  current: MessageShape<typeof TurnUsageSchema>,
  baseline: MessageShape<typeof TurnUsageSchema>,
): MessageShape<typeof TurnUsageSchema> {
  return create(TurnUsageSchema, {
    promptTokenCount: current.promptTokenCount - baseline.promptTokenCount,
    completionTokenCount:
      current.completionTokenCount - baseline.completionTokenCount,
    cachedPromptTokenCount:
      (current.cachedPromptTokenCount ?? 0n) -
      (baseline.cachedPromptTokenCount ?? 0n),
  });
}

function breakdown(value: unknown): TokenBreakdown {
  const record = exactRecord(
    value,
    [
      "cachedInputTokens",
      "inputTokens",
      "outputTokens",
      "reasoningOutputTokens",
      "totalTokens",
    ],
    ["cacheWriteInputTokens"],
  );
  const result = {
    inputTokens: nonnegativeSafeInteger(record.inputTokens),
    cachedInputTokens: nonnegativeSafeInteger(record.cachedInputTokens),
    outputTokens: nonnegativeSafeInteger(record.outputTokens),
    reasoningOutputTokens: nonnegativeSafeInteger(record.reasoningOutputTokens),
    totalTokens: nonnegativeSafeInteger(record.totalTokens),
    cacheWriteInputTokens: Object.hasOwn(record, "cacheWriteInputTokens")
      ? nonnegativeSafeInteger(record.cacheWriteInputTokens)
      : 0n,
  };
  if (
    result.cachedInputTokens > result.inputTokens ||
    result.reasoningOutputTokens > result.outputTokens ||
    result.totalTokens !== result.inputTokens + result.outputTokens ||
    result.cacheWriteInputTokens !== 0n
  ) {
    throw new CodexAppServerError("HARNESS_USAGE_INVALID");
  }
  return result;
}

function exactRecord(
  value: unknown,
  required: readonly string[],
  optional: readonly string[],
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CodexAppServerError("HARNESS_USAGE_INVALID");
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const allowed = new Set([...required, ...optional]);
  if (
    required.some((key) => !Object.hasOwn(record, key)) ||
    keys.some((key) => !allowed.has(key))
  ) {
    throw new CodexAppServerError("HARNESS_USAGE_INVALID");
  }
  return record;
}

function nonnegativeSafeInteger(value: unknown): bigint {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new CodexAppServerError("HARNESS_USAGE_INVALID");
  }
  return BigInt(value as number);
}

function breakdownAtLeast(current: TokenBreakdown, previous: TokenBreakdown): boolean {
  return current.inputTokens >= previous.inputTokens &&
    current.cachedInputTokens >= previous.cachedInputTokens &&
    current.outputTokens >= previous.outputTokens &&
    current.reasoningOutputTokens >= previous.reasoningOutputTokens &&
    current.totalTokens >= previous.totalTokens &&
    current.cacheWriteInputTokens >= previous.cacheWriteInputTokens;
}

function usageAtLeast(
  current: MessageShape<typeof TurnUsageSchema>,
  previous: MessageShape<typeof TurnUsageSchema>,
): boolean {
  return current.cost === undefined &&
    previous.cost === undefined &&
    current.promptTokenCount >= previous.promptTokenCount &&
    current.completionTokenCount >= previous.completionTokenCount &&
    (current.cachedPromptTokenCount ?? 0n) >=
      (previous.cachedPromptTokenCount ?? 0n);
}

function usageEvidenceDigest(
  threadId: string,
  turnId: string,
  providerCumulativeUsage: MessageShape<typeof TurnUsageSchema>,
  usage: MessageShape<typeof TurnUsageSchema>,
  providerBaselineUsage?: MessageShape<typeof TurnUsageSchema>,
): Uint8Array {
  const hash = createHash("sha256");
  hash.update(EVIDENCE_DOMAIN);
  hash.update(framedUtf8(CODEX_APP_SERVER_SUPPORTED_SCHEMA.version));
  hash.update(framedUtf8(CODEX_APP_SERVER_SUPPORTED_SCHEMA.schemaSha256));
  hash.update(framedUtf8(CODEX_APP_SERVER_SUPPORTED_SCHEMA.v2SchemaSha256));
  hash.update(framedUtf8(threadId));
  hash.update(framedUtf8(turnId));
  const providerBytes = canonicalProtoBytes(
    TurnUsageSchema,
    providerCumulativeUsage,
  );
  hash.update(uint32be(providerBytes.byteLength));
  hash.update(providerBytes);
  const baselineBytes = providerBaselineUsage === undefined
    ? new Uint8Array()
    : canonicalProtoBytes(TurnUsageSchema, providerBaselineUsage);
  hash.update(uint32be(baselineBytes.byteLength));
  hash.update(baselineBytes);
  const usageBytes = canonicalProtoBytes(TurnUsageSchema, usage);
  hash.update(uint32be(usageBytes.byteLength));
  hash.update(usageBytes);
  return hash.digest();
}

function framedUtf8(value: string): Uint8Array {
  const bytes = new TextEncoder().encode(value);
  return concat(uint32be(bytes.byteLength), bytes);
}

function uint32be(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new CodexAppServerError("HARNESS_USAGE_INVALID");
  }
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}
