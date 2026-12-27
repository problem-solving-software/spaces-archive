import {
  clone,
  create,
  equals,
  fromBinary,
  type DescMessage,
  type MessageShape,
} from "@bufbuild/protobuf";
import {
  createHash,
} from "node:crypto";
import type {
  Timestamp,
} from "@bufbuild/protobuf/wkt";
import {
  ContentPartSchema,
  TextPartSchema,
  TurnPartAddedSchema,
  TurnPartDeltaSchema,
  TurnStatus,
  TurnUsageSchema,
  type TurnUsage,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentProviderSessionPersistence,
  AgentTurnCompletionSchema,
  ExecutionLeaseState,
  type AgentSession,
  type ExecutionLease,
  type MaterializedExecutionContext,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentTurnProgressSchema,
  ExecutionInterruptionCleanupDisposition,
  type AgentTurnAskIntent,
  type AgentTurnProgress,
  type AgentTurnProviderBinding,
  type ExecutionLeaseInterruption,
  type RequestAgentTurnAskResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  type ReportUsageResponse,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  type PreEffectHarnessFailure,
} from "./pre-effect-harness-failure.ts";
import {
  HarnessExecutionFailure,
} from "./harness-execution-failure.ts";
import {
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  WorkerRuntimeError,
} from "./x-production-runtime-work.ts";

export const SHA256_BYTES = 32;

export const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;

export const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;

export const ACCEPTANCE_CRASH_MEDIA_TYPE = "application/json";

export const ACCEPTANCE_CRASH_VALUE = new TextEncoder().encode("true");

export const ACCEPTANCE_CRASH_VALUE_SHA256 = sha256(ACCEPTANCE_CRASH_VALUE);

export const ACCEPTANCE_RESUME_OPTION_REF = "spaces.acceptance.bind-progress-crash.v1";

export const ACCEPTANCE_RESUME_PROVIDER_REF = "test-only-provider-session-v1";

export const ACCEPTANCE_FORCE_CLEANUP_OPTION_REF = "spaces.acceptance.block-until-force.v1";

export async function readHostExchangeResponse(
  read: () => Promise<Uint8Array>,
  close: () => void,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  signal?.throwIfAborted();
  if (signal === undefined) return read();

  let rejectAbort: (reason: unknown) => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const abort = () => {
    close();
    rejectAbort(signal.reason);
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([read(), aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export interface HarnessContext {
  readonly lease: ExecutionLease;
  readonly agentSession: AgentSession;
  readonly materializedContext: MaterializedExecutionContext;
  readonly environment: Readonly<Record<string, string>>;
  readonly maximumOutputBytes: number;
  readonly acknowledgedProgressSeq: bigint;
  readonly providerTurnBinding?: AgentTurnProviderBinding;
  readonly interruptionSignal: AbortSignal;
  readonly registerInterruptionCleanup: (handler: InterruptionCleanupHandler) => void;
  readonly requireLeaseLive: () => void;
  readonly requireProviderEffectAllowed?: () => void;
  readonly bindAgentSessionProvider: (
    providerSessionRef: string,
    idempotencyKey: string,
    providerSessionPersistence: AgentProviderSessionPersistence,
    signal?: AbortSignal,
  ) => Promise<AgentSession>;
  readonly bindAgentTurnProvider: (
    providerTurnRef: string,
    idempotencyKey: string,
    signal?: AbortSignal,
  ) => Promise<AgentTurnProviderBinding>;
  readonly reportProgress: (progress: AgentTurnProgress, signal?: AbortSignal) => Promise<bigint>;
  /**
   * Raises one Ask attributed to this execution's Participant and blocks until
   * the Host delivers its resolution. The Host owns Ask identity, deadlines,
   * and idempotency; the Worker only states intent.
   */
  readonly requestAsk?: (
    intent: AgentTurnAskIntent,
    idempotencyKey: string,
    signal?: AbortSignal,
  ) => Promise<RequestAgentTurnAskResponse>;
  readonly reportProviderUsage?: (
    leaseCumulativeUsage: TurnUsage,
    idempotencyKey: string,
    sourceEvidenceSha256: Uint8Array,
    signal?: AbortSignal,
  ) => Promise<ReportUsageResponse>;
}

export type InterruptionCleanupHandler = (
  interruption: ExecutionLeaseInterruption,
) => ExecutionInterruptionCleanupDisposition |
  Promise<ExecutionInterruptionCleanupDisposition>;

export interface HarnessResult {
  readonly text: string;
  /** Complete output-Turn snapshot. Required when progress has materialized more than `text`. */
  readonly finalParts?: readonly MessageShape<typeof ContentPartSchema>[];
  /** Exact lease-local cumulative provider usage. Worker-supplied cost is forbidden. */
  readonly finalLeaseCumulativeUsage?: TurnUsage;
}

export function successfulCompletion(
  result: HarnessResult,
  acknowledgedParts: readonly MessageShape<typeof ContentPartSchema>[],
  maximumOutputBytes: number,
) {
  const textBytes = new TextEncoder().encode(result.text);
  if (textBytes.byteLength > maximumOutputBytes) {
    throw new WorkerRuntimeError("EXECUTION_OUTPUT_LIMIT_EXCEEDED");
  }
  const textPart = create(ContentPartSchema, {
    part: {
      case: "text",
      value: create(TextPartSchema, { text: result.text }),
    },
  });
  const finalParts = result.finalParts === undefined
    ? [textPart]
    : result.finalParts.map((part) => clone(ContentPartSchema, part));
  if (
    finalParts.length < acknowledgedParts.length ||
    acknowledgedParts.some((part, index) =>
      !equals(ContentPartSchema, part, finalParts[index]!)
    )
  ) {
    throw new WorkerRuntimeError("FINAL_PROGRESS_SNAPSHOT_CONFLICT");
  }
  return create(AgentTurnCompletionSchema, {
    terminalStatus: TurnStatus.COMPLETED,
    finalParts,
  });
}

export function publicPreEffectError(
  failure: PreEffectHarnessFailure,
  harnessRef: string,
  agentSessionUid: string,
) {
  switch (failure.code) {
    case "HARNESS_NOT_INSTALLED":
      return new HarnessExecutionFailure(
        "harness_not_installed",
        "discovery",
      ).protocolError(harnessRef, agentSessionUid);
    case "HARNESS_VERSION_UNSUPPORTED":
      return new HarnessExecutionFailure(
        "harness_compatibility_mismatch",
        "discovery",
      ).protocolError(harnessRef, agentSessionUid);
    case "HARNESS_CAPABILITY_MISSING":
      return new HarnessExecutionFailure(
        "harness_capability_missing",
        "discovery",
      ).protocolError(harnessRef, agentSessionUid);
  }
}

export function sameOptionalError(
  left: MessageShape<typeof ErrorSchema> | undefined,
  right: MessageShape<typeof ErrorSchema> | undefined,
): boolean {
  return left === undefined
    ? right === undefined
    : right !== undefined && equals(ErrorSchema, left, right);
}

export function sameAgentSessionIdentity(left: AgentSession, right: AgentSession): boolean {
  return left.agentSessionUid === right.agentSessionUid &&
    left.agentUid === right.agentUid &&
    left.participantUid === right.participantUid &&
    left.spaceUid === right.spaceUid &&
    left.threadUid === right.threadUid &&
    left.harnessRef === right.harnessRef &&
    left.providerRef === right.providerRef &&
    left.modelRef === right.modelRef &&
    left.providerSessionRef === right.providerSessionRef &&
    left.providerSessionPersistence === right.providerSessionPersistence &&
    left.providerStateRef === right.providerStateRef &&
    left.terminalUid === right.terminalUid &&
    left.workspaceCheckoutUid === right.workspaceCheckoutUid;
}

export type HarnessRunner = (
  context: HarnessContext,
) => HarnessResult | Promise<HarnessResult>;

export function validateMaterializedSelection(
  lease: ExecutionLease,
  context: MaterializedExecutionContext,
): void {
  const manifest = lease.contextManifest!;
  const positions = new Map<string, number>();
  for (const [index, turn] of context.turns.entries()) {
    if (positions.has(turn.turnUid) || turn.turnUid === lease.turnUid) {
      throw new WorkerRuntimeError("EXECUTION_CONTEXT_BINDING_MISMATCH");
    }
    positions.set(turn.turnUid, index);
  }
  const fullUids = new Set<string>();
  let previous = -1;
  for (const uid of manifest.turnUids) {
    const position = positions.get(uid);
    if (fullUids.has(uid) || position === undefined || position <= previous) {
      throw new WorkerRuntimeError("EXECUTION_CONTEXT_BINDING_MISMATCH");
    }
    fullUids.add(uid);
    previous = position;
  }
  const ranged = new Map<string, readonly { startPartIndex: number; endPartIndexExclusive: number }[]>();
  previous = -1;
  for (const selection of manifest.selectedTurns) {
    const position = positions.get(selection.turnUid);
    if (ranged.has(selection.turnUid) || position === undefined || position <= previous) {
      throw new WorkerRuntimeError("EXECUTION_CONTEXT_BINDING_MISMATCH");
    }
    let previousEnd: number | undefined;
    for (const range of selection.contentRanges) {
      if (
        range.startPartIndex >= range.endPartIndexExclusive ||
        (previousEnd !== undefined && range.startPartIndex <= previousEnd)
      ) {
        throw new WorkerRuntimeError("EXECUTION_CONTEXT_BINDING_MISMATCH");
      }
      previousEnd = range.endPartIndexExclusive;
    }
    if (selection.contentRanges.length === 0) {
      throw new WorkerRuntimeError("EXECUTION_CONTEXT_BINDING_MISMATCH");
    }
    ranged.set(selection.turnUid, selection.contentRanges);
    previous = position;
  }
  if (
    context.inputTurnUid !== context.turns.at(-1)?.turnUid ||
    context.inputTurnUid !== manifest.turnUids.at(-1) ||
    ranged.has(context.inputTurnUid)
  ) {
    throw new WorkerRuntimeError("EXECUTION_CONTEXT_BINDING_MISMATCH");
  }
  for (const turn of context.turns) {
    const ranges = ranged.get(turn.turnUid);
    const expectedIndices = ranges === undefined
      ? turn.contentParts.map((_part, index) => index)
      : ranges.flatMap((range) =>
        Array.from(
          { length: range.endPartIndexExclusive - range.startPartIndex },
          (_value, offset) => range.startPartIndex + offset,
        )
      );
    if (
      turn.contentParts.length !== expectedIndices.length ||
      turn.contentParts.some((part, index) =>
        part.part === undefined || part.partIndex !== expectedIndices[index]
      )
    ) {
      throw new WorkerRuntimeError("EXECUTION_CONTEXT_BINDING_MISMATCH");
    }
  }
}

export function applyAcknowledgedProgress(
  turnUid: string,
  parts: MessageShape<typeof ContentPartSchema>[],
  progress: AgentTurnProgress,
): void {
  const arm = progress.progress;
  switch (arm.case) {
    case "heartbeat":
      return;
    case "partAdded":
      if (
        arm.value.turnUid !== turnUid ||
        arm.value.part === undefined ||
        arm.value.partIndex !== parts.length
      ) {
        throw new WorkerRuntimeError("INVALID_ACKNOWLEDGED_PROGRESS");
      }
      parts.push(clone(ContentPartSchema, arm.value.part));
      return;
    case "partUpdated":
      if (
        arm.value.turnUid !== turnUid ||
        arm.value.part === undefined ||
        parts[arm.value.partIndex] === undefined
      ) {
        throw new WorkerRuntimeError("INVALID_ACKNOWLEDGED_PROGRESS");
      }
      parts[arm.value.partIndex] = clone(ContentPartSchema, arm.value.part);
      return;
    case "partDelta": {
      if (arm.value.turnUid !== turnUid || parts[arm.value.partIndex] === undefined) {
        throw new WorkerRuntimeError("INVALID_ACKNOWLEDGED_PROGRESS");
      }
      const part = parts[arm.value.partIndex]!;
      switch (part.part.case) {
        case "text":
          part.part.value.text += arm.value.appendText;
          return;
        case "markdown":
          part.part.value.markdown += arm.value.appendText;
          return;
        case "code":
          part.part.value.code += arm.value.appendText;
          return;
        case "reasoning":
          part.part.value.text += arm.value.appendText;
          return;
        default:
          throw new WorkerRuntimeError("INVALID_ACKNOWLEDGED_PROGRESS");
      }
    }
    default:
      throw new WorkerRuntimeError("INVALID_ACKNOWLEDGED_PROGRESS");
  }
}

export async function deterministicHarness(context: HarnessContext): Promise<HarnessResult> {
  if (requestsAcceptanceForceCleanup(context.lease)) {
    // The signed packaged cancellation fixture intentionally withholds graceful cleanup so the
    // trusted native supervisor must prove complete process-group reaping at force_at.
    return await new Promise<HarnessResult>(() => {});
  }
  if (requestsAcceptanceResume(context.lease)) {
    if (context.agentSession.providerSessionRef === undefined) {
      await context.bindAgentSessionProvider(
        ACCEPTANCE_RESUME_PROVIDER_REF,
        `acceptance-bind:${context.lease.agentSessionUid}`,
        AgentProviderSessionPersistence.PERSISTENT,
      );
      await context.reportProgress(create(AgentTurnProgressSchema, {
        progress: {
          case: "partAdded",
          value: create(TurnPartAddedSchema, {
            turnUid: context.lease.turnUid!,
            partIndex: 0,
            part: create(ContentPartSchema, {
              part: { case: "text", value: create(TextPartSchema, { text: "res" }) },
            }),
          }),
        },
      }));
      throw new WorkerRuntimeError("ACCEPTANCE_CRASH_AFTER_BOUND_PROGRESS");
    }
    await context.reportProgress(create(AgentTurnProgressSchema, {
      progress: {
        case: "partDelta",
        value: create(TurnPartDeltaSchema, {
          turnUid: context.lease.turnUid!,
          partIndex: 0,
          appendText: "umed",
        }),
      },
    }));
    const final = create(ContentPartSchema, {
      part: { case: "text", value: create(TextPartSchema, { text: "resumed" }) },
    });
    return { text: "resumed", finalParts: [final] };
  }
  return {
    text: `completed:${context.lease.turnUid ?? ""}`,
    finalLeaseCumulativeUsage: create(TurnUsageSchema),
  };
}

export function allowedEnvironment(
  lease: ExecutionLease,
  source: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> {
  const requested = lease.contextManifest?.environmentKeyRefs ?? [];
  const authorized = new Set(lease.authority?.process?.environmentKeyRefs ?? []);
  const result: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const key of requested) {
    if (
      key.startsWith("SPACES_") ||
      !/^[A-Z_][A-Z0-9_]*$/.test(key) ||
      !authorized.has(key)
    ) {
      throw new WorkerRuntimeError("EXECUTION_ENVIRONMENT_SCOPE_DEVIATION");
    }
    const value = source[key];
    if (value !== undefined) result[key] = value;
  }
  return Object.freeze(result);
}

export function decodeCanonical<Desc extends DescMessage>(
  schema: Desc,
  bytes: Uint8Array,
  maximumBytes: number,
  code: string,
): MessageShape<Desc> {
  if (bytes.byteLength === 0 || bytes.byteLength > maximumBytes) {
    throw new WorkerRuntimeError("EXECUTION_FRAME_LIMIT_EXCEEDED");
  }
  try {
    const value = fromBinary(schema, bytes);
    if (!equalBytes(bytes, canonicalProtoBytes(schema, value))) {
      throw new WorkerRuntimeError(code);
    }
    return value;
  } catch (error) {
    if (error instanceof WorkerRuntimeError) throw error;
    throw new WorkerRuntimeError(code);
  }
}

export function requireOperationLive(signal: AbortSignal | undefined): AbortSignal | undefined {
  if (!signal?.aborted) return signal;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new WorkerRuntimeError("WORKER_OPERATION_ABORTED");
}

export interface ActiveExecution {
  readonly generation: bigint;
  readonly lease: ExecutionLease;
  readonly abortController: AbortController;
  readonly cleanupHandlerReady: Promise<InterruptionCleanupHandler>;
  readonly resolveCleanupHandler: (handler: InterruptionCleanupHandler) => void;
  cleanupHandler?: InterruptionCleanupHandler;
  usageSettlementOpen?: boolean;
  usageSettlementAttempted?: boolean;
  interruptionFrame?: Uint8Array;
  acknowledgement?: Promise<Uint8Array>;
}

export function activeExecution(generation: bigint, lease: ExecutionLease): ActiveExecution {
  let resolveCleanupHandler!: (handler: InterruptionCleanupHandler) => void;
  const cleanupHandlerReady = new Promise<InterruptionCleanupHandler>((resolve) => {
    resolveCleanupHandler = resolve;
  });
  return {
    generation,
    lease,
    abortController: new AbortController(),
    cleanupHandlerReady,
    resolveCleanupHandler,
  };
}

export function validInterruptionReason(state: ExecutionLeaseState, reason: string): boolean {
  const expiry = reason === "lease_expired" || reason === "wall_time_exceeded";
  if (state === ExecutionLeaseState.EXPIRED) return expiry;
  return state === ExecutionLeaseState.REVOKED && [
    "turn_cancelled",
    "dispatch_cancelled",
    "autonomy_stopped",
    "grant_revoked",
    "approval_client_revoked",
    "host_shutdown",
  ].includes(reason);
}

export function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function requestsAcceptanceResume(lease: ExecutionLease): boolean {
  return lease.contextManifest?.harnessOptions.some((option) =>
    option.optionRef === ACCEPTANCE_RESUME_OPTION_REF &&
    option.mediaTypeRef === ACCEPTANCE_CRASH_MEDIA_TYPE &&
    equalBytes(option.canonicalValue, ACCEPTANCE_CRASH_VALUE) &&
    equalBytes(option.valueSha256, ACCEPTANCE_CRASH_VALUE_SHA256)
  ) ?? false;
}

export function requestsAcceptanceForceCleanup(lease: ExecutionLease): boolean {
  return lease.contextManifest?.harnessOptions.some((option) =>
    option.optionRef === ACCEPTANCE_FORCE_CLEANUP_OPTION_REF &&
    option.mediaTypeRef === ACCEPTANCE_CRASH_MEDIA_TYPE &&
    equalBytes(option.canonicalValue, ACCEPTANCE_CRASH_VALUE) &&
    equalBytes(option.valueSha256, ACCEPTANCE_CRASH_VALUE_SHA256)
  ) ?? false;
}

export function unconfiguredHarness(): never {
  throw new WorkerRuntimeError("HARNESS_NOT_CONFIGURED");
}

export function isTypedUid(value: string, prefix: string): boolean {
  return value.startsWith(prefix) && value.length > prefix.length;
}

export function isValidInstant(value: Timestamp | undefined): value is Timestamp {
  return value !== undefined &&
    value.seconds >= 0n &&
    value.nanos >= 0 &&
    value.nanos < 1_000_000_000;
}

export function isOrderedInstant(
  earlier: Timestamp | undefined,
  later: Timestamp | undefined,
): boolean {
  if (!isValidInstant(earlier) || !isValidInstant(later)) return false;
  return later.seconds > earlier.seconds ||
    (later.seconds === earlier.seconds && later.nanos >= earlier.nanos);
}

export function timestampMilliseconds(seconds: bigint, nanos: number): number {
  if (nanos < 0 || nanos >= 1_000_000_000) {
    throw new WorkerRuntimeError("INVALID_EXECUTION_LEASE_TIME");
  }
  const milliseconds = seconds * 1000n + BigInt(Math.floor(nanos / 1_000_000));
  if (milliseconds < BigInt(Number.MIN_SAFE_INTEGER) || milliseconds > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new WorkerRuntimeError("INVALID_EXECUTION_LEASE_TIME");
  }
  return Number(milliseconds);
}

export function requireDigest(actual: Uint8Array, expected: Uint8Array, code: string): void {
  if (actual.byteLength !== SHA256_BYTES || !equalBytes(actual, expected)) {
    throw new WorkerRuntimeError(code);
  }
}

export function requirePrefixed(value: string, prefix: string, code: string): void {
  if (!value.startsWith(prefix) || value.length === prefix.length) {
    throw new WorkerRuntimeError(code);
  }
}

export function requireNonEmpty(value: string, code: string): void {
  if (value.length === 0) throw new WorkerRuntimeError(code);
}

export function positiveBound(value: number | undefined, fallback: number, code: string): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected <= 0) {
    throw new WorkerRuntimeError(code);
  }
  return selected;
}

export function validateProviderSessionShape(session: AgentSession): void {
  const persistent =
    session.providerSessionPersistence === AgentProviderSessionPersistence.PERSISTENT;
  if (
    session.providerSessionPersistence !== AgentProviderSessionPersistence.UNSPECIFIED &&
    session.providerSessionPersistence !== AgentProviderSessionPersistence.EPHEMERAL &&
    !persistent
  ) {
    throw new WorkerRuntimeError("PROVIDER_SESSION_BINDING_MISMATCH");
  }
  if (
    (persistent &&
      (session.providerStateRef === undefined || session.providerStateRef.length === 0)) ||
    (!persistent && session.providerStateRef !== undefined)
  ) {
    throw new WorkerRuntimeError("PROVIDER_SESSION_BINDING_MISMATCH");
  }
}

export function sha256(bytes: Uint8Array): Uint8Array {
  return createHash("sha256").update(bytes).digest();
}

export function concat(...values: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(values.reduce((sum, value) => sum + value.byteLength, 0));
  let offset = 0;
  for (const value of values) {
    result.set(value, offset);
    offset += value.byteLength;
  }
  return result;
}

export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((value, index) => value === right[index]);
}

export function optionalEqualBytes(
  left: Uint8Array | undefined,
  right: Uint8Array | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return equalBytes(left, right);
}

export function turnUsageComponentwiseAtLeast(
  current: TurnUsage,
  previous: TurnUsage,
): boolean {
  const currentCached = current.cachedPromptTokenCount ?? 0n;
  const previousCached = previous.cachedPromptTokenCount ?? 0n;
  return current.cost === undefined &&
    previous.cost === undefined &&
    current.promptTokenCount >= previous.promptTokenCount &&
    current.completionTokenCount >= previous.completionTokenCount &&
    currentCached >= previousCached &&
    currentCached <= current.promptTokenCount;
}

export function turnUsageAcknowledgesProviderTokens(
  current: TurnUsage,
  providerCumulative: TurnUsage,
): boolean {
  const currentCached = current.cachedPromptTokenCount ?? 0n;
  const providerCached = providerCumulative.cachedPromptTokenCount ?? 0n;
  return providerCumulative.cost === undefined &&
    current.promptTokenCount >= providerCumulative.promptTokenCount &&
    current.completionTokenCount >= providerCumulative.completionTokenCount &&
    currentCached >= providerCached &&
    currentCached <= current.promptTokenCount;
}

export function turnUsageHasNonzeroValue(usage: TurnUsage): boolean {
  return usage.promptTokenCount !== 0n ||
    usage.completionTokenCount !== 0n ||
    (usage.cachedPromptTokenCount ?? 0n) !== 0n ||
    (usage.cost?.amountMicros ?? 0n) !== 0n;
}
