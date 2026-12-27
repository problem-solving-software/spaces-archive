/**
 * Grok (xAI) as a thin chat-only provider adapter: one streaming OpenAI-compatible
 * `chat/completions` request per lease (spec 05 §1.2). No tools, no resumable provider sessions,
 * no approvals. Deltas stream into `reportProgress` in order; the final `usage` chunk is reported
 * once with the SHA-256 of its exact bytes as evidence. Custody of the API key stays with the
 * caller (`readApiKey`); the key reaches exactly one place, the `Authorization` header.
 * Reference: https://docs.x.ai/docs/api-reference#chat-completions
 */
import { create } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import {
  ContentPartSchema,
  ExecutionProfile,
  TextPartSchema,
  TurnPartAddedSchema,
  TurnPartDeltaSchema,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentProviderSessionPersistence,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentTurnProgressSchema,
  ExecutionInterruptionCleanupDisposition,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  HarnessExecutionFailure,
  type HarnessExecutionPhaseRef,
} from "./harness-execution-failure.ts";
import {
  type HarnessContext,
  type HarnessResult,
  type HarnessRunner,
  WorkerRuntimeError,
} from "./production-runtime.ts";
import {
  type ChatCompletionChunk,
  type ChatCompletionUsage,
  parseChatCompletionChunk,
  SSE_DONE_SENTINEL,
  splitSseEvents,
  sseEventData,
} from "./grok-chat-stream.ts";
import { providerNetworkDestinationRef } from "../../shared/ts/provider-network-destinations.ts";

export const GROK_CHAT_HARNESS_REF = "xai.grok-chat";
export const GROK_CHAT_PROVIDER_NETWORK_DESTINATION_REF =
  providerNetworkDestinationRef(GROK_CHAT_HARNESS_REF);
export const DEFAULT_GROK_TIMEOUT_MS = 120_000;
export const DEFAULT_GROK_MAXIMUM_RESPONSE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_GROK_MAXIMUM_PROGRESS_EVENTS = 4_096;

const USER_ROLE_REF = "user";
const STOP_FINISH_REASON_REF = "stop";
const KNOWN_FINISH_REASON_REFS = new Set(["length", "tool_calls", "content_filter"]);
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);
const USAGE_IDEMPOTENCY_PREFIX = "grok-usage:";

export interface GrokChatHarnessOptions {
  /** Absolute `https:` URL of the `chat/completions` endpoint. `http:` only on loopback. */
  readonly endpointUrl: string;
  /** Caller-owned custody. Called once per turn; the value is never retained or logged. */
  readonly readApiKey: () => Promise<string>;
  readonly timeoutMs?: number;
  readonly maximumResponseBytes?: number;
  readonly maximumProgressEvents?: number;
  readonly fetch?: typeof fetch;
}

export function createGrokChatHarness(options: GrokChatHarnessOptions): HarnessRunner {
  const endpointUrl = validEndpointUrl(options.endpointUrl);
  const timeoutMs = positiveBound(options.timeoutMs, DEFAULT_GROK_TIMEOUT_MS);
  const maximumResponseBytes = positiveBound(
    options.maximumResponseBytes,
    DEFAULT_GROK_MAXIMUM_RESPONSE_BYTES,
  );
  const maximumProgressEvents = positiveBound(
    options.maximumProgressEvents,
    DEFAULT_GROK_MAXIMUM_PROGRESS_EVENTS,
  );
  const fetchImplementation = options.fetch ?? fetch;

  return async (context) => {
    const phase: { ref: HarnessExecutionPhaseRef } = { ref: "session" };
    const controller = new AbortController();
    let settle: () => void = () => undefined;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    const interrupt = () => controller.abort(new WorkerRuntimeError("HARNESS_INTERRUPTED"));
    context.registerInterruptionCleanup(async () => {
      interrupt();
      await settled;
      return ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED;
    });
    if (context.interruptionSignal.aborted) interrupt();
    context.interruptionSignal.addEventListener("abort", interrupt, { once: true });
    const timer = setTimeout(
      () => controller.abort(new WorkerRuntimeError("HARNESS_REQUEST_TIMEOUT")),
      boundedTimeoutMs(context, timeoutMs),
    );
    try {
      return await runChatTurn(context, {
        endpointUrl,
        readApiKey: options.readApiKey,
        fetchImplementation,
        maximumResponseBytes,
        maximumProgressEvents,
        signal: controller.signal,
        phase,
      });
    } catch (error) {
      throw classifyFailure(error, phase.ref, controller.signal);
    } finally {
      clearTimeout(timer);
      context.interruptionSignal.removeEventListener("abort", interrupt);
      settle();
    }
  };
}

interface TurnRequest {
  readonly endpointUrl: URL;
  readonly readApiKey: () => Promise<string>;
  readonly fetchImplementation: typeof fetch;
  readonly maximumResponseBytes: number;
  readonly maximumProgressEvents: number;
  readonly signal: AbortSignal;
  readonly phase: { ref: HarnessExecutionPhaseRef };
}

async function runChatTurn(context: HarnessContext, request: TurnRequest): Promise<HarnessResult> {
  requireChatOnlyProfile(context);
  const input = exactTextInput(context);
  const apiKey = await request.readApiKey();
  if (typeof apiKey !== "string" || apiKey.length === 0) {
    throw new WorkerRuntimeError("HARNESS_CREDENTIAL_MISSING");
  }
  const body = JSON.stringify({
    model: context.agentSession.modelRef,
    messages: [{ role: USER_ROLE_REF, content: input }],
    stream: true,
    stream_options: { include_usage: true },
  });
  let response: Response;
  try {
    response = await request.fetchImplementation(request.endpointUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body,
      signal: request.signal,
    });
  } catch (error) {
    throw abortAware(request.signal, error, "HARNESS_ENDPOINT_UNREACHABLE");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new WorkerRuntimeError(httpStatusCode(response.status));
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("text/event-stream") || response.body === null) {
    await response.body?.cancel().catch(() => undefined);
    throw new WorkerRuntimeError("HARNESS_STREAM_MALFORMED");
  }
  request.phase.ref = "turn";
  const stream = new ChatStreamState(context, request);
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await readWithAbort(reader, request.signal);
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > request.maximumResponseBytes) {
        throw new WorkerRuntimeError("HARNESS_RESPONSE_LIMIT_EXCEEDED");
      }
      buffer += decodeText(decoder, value);
      const split = splitSseEvents(buffer);
      buffer = split.rest;
      for (const event of split.events) await stream.consume(event);
    }
    buffer += decodeText(decoder, undefined);
    for (const event of splitSseEvents(`${buffer}\n\n`).events) await stream.consume(event);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return stream.complete();
}

/** Per-turn stream state: correlation, bounds, progress, and the usage observation. */
class ChatStreamState {
  #completionRef: string | undefined;
  #text = "";
  #textBytes = 0;
  #progressEvents = 0;
  #finishReason: string | undefined;
  #done = false;
  #usage: { readonly value: ChatCompletionUsage; readonly evidenceSha256: Uint8Array } | undefined;

  constructor(
    private readonly context: HarnessContext,
    private readonly request: TurnRequest,
  ) {}

  async consume(event: string): Promise<void> {
    const data = sseEventData(event);
    if (data === undefined) return;
    if (this.#done) throw new WorkerRuntimeError("HARNESS_STREAM_MALFORMED");
    if (data === SSE_DONE_SENTINEL) {
      this.#done = true;
      return;
    }
    const chunk = parseChatCompletionChunk(data);
    await this.#correlate(chunk);
    if (chunk.usage !== undefined) {
      this.#usage = {
        value: chunk.usage,
        evidenceSha256: new Uint8Array(createHash("sha256").update(data).digest()),
      };
    }
    if (chunk.contentDelta.length > 0) await this.#appendText(chunk.contentDelta);
    if (chunk.finishReason !== undefined) {
      if (this.#finishReason !== undefined) {
        throw new WorkerRuntimeError("HARNESS_STREAM_MALFORMED");
      }
      if (chunk.finishReason !== STOP_FINISH_REASON_REF) {
        throw new WorkerRuntimeError(finishReasonCode(chunk.finishReason));
      }
      this.#finishReason = chunk.finishReason;
    }
  }

  async complete(): Promise<HarnessResult> {
    if (!this.#done || this.#finishReason !== STOP_FINISH_REASON_REF) {
      throw new WorkerRuntimeError("HARNESS_STREAM_TRUNCATED");
    }
    const finalPart = textPart(this.#text);
    const reportUsage = this.context.lease.authority?.obligations?.reportUsage === true;
    if (this.#usage === undefined) {
      if (reportUsage) throw new WorkerRuntimeError("HARNESS_USAGE_MISSING");
      return { text: this.#text, finalParts: [finalPart], finalLeaseCumulativeUsage: create(TurnUsageSchema) };
    }
    if (!reportUsage || this.context.reportProviderUsage === undefined) {
      throw new WorkerRuntimeError("HARNESS_USAGE_AUTHORITY_MISSING");
    }
    this.request.phase.ref = "completion";
    const usage = turnUsage(this.#usage.value);
    const evidenceSha256 = this.#usage.evidenceSha256;
    await this.context.reportProviderUsage(
      usage,
      `${USAGE_IDEMPOTENCY_PREFIX}${Buffer.from(evidenceSha256).toString("hex")}`,
      evidenceSha256,
      this.request.signal,
    );
    return {
      text: this.#text,
      finalParts: [finalPart],
      finalLeaseCumulativeUsage: create(TurnUsageSchema, usage),
    };
  }

  async #correlate(chunk: ChatCompletionChunk): Promise<void> {
    if (chunk.modelRef !== this.context.agentSession.modelRef) {
      throw new WorkerRuntimeError("HARNESS_MODEL_MISMATCH");
    }
    if (this.#completionRef !== undefined) {
      if (chunk.completionRef !== this.#completionRef) {
        throw new WorkerRuntimeError("HARNESS_STREAM_MALFORMED");
      }
      return;
    }
    this.#completionRef = chunk.completionRef;
    const leaseUid = this.context.lease.executionLeaseUid;
    this.context.requireLeaseLive();
    await this.context.bindAgentSessionProvider(
      chunk.completionRef,
      `grok-session:${leaseUid}`,
      AgentProviderSessionPersistence.EPHEMERAL,
      this.request.signal,
    );
    await this.context.bindAgentTurnProvider(
      chunk.completionRef,
      `grok-turn:${leaseUid}`,
      this.request.signal,
    );
  }

  async #appendText(delta: string): Promise<void> {
    if (this.#finishReason !== undefined) {
      throw new WorkerRuntimeError("HARNESS_STREAM_MALFORMED");
    }
    this.#textBytes += new TextEncoder().encode(delta).byteLength;
    if (this.#textBytes > this.context.maximumOutputBytes) {
      throw new WorkerRuntimeError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
    }
    if (this.#progressEvents >= this.request.maximumProgressEvents) {
      throw new WorkerRuntimeError("HARNESS_PROGRESS_LIMIT_EXCEEDED");
    }
    const turnUid = this.context.lease.turnUid!;
    const progress = create(AgentTurnProgressSchema, {
      progress: this.#progressEvents === 0
        ? {
          case: "partAdded",
          value: create(TurnPartAddedSchema, { turnUid, partIndex: 0, part: textPart(delta) }),
        }
        : {
          case: "partDelta",
          value: create(TurnPartDeltaSchema, { turnUid, partIndex: 0, appendText: delta }),
        },
      providerEventRef: `${this.#completionRef}#${this.#progressEvents}`,
    });
    this.#progressEvents += 1;
    this.context.requireLeaseLive();
    await this.context.reportProgress(progress, this.request.signal);
    this.#text += delta;
  }
}

function requireChatOnlyProfile(context: HarnessContext): void {
  if (
    context.lease.executionProfile !== ExecutionProfile.RESTRICTED ||
    context.agentSession.harnessRef !== GROK_CHAT_HARNESS_REF ||
    context.agentSession.providerRef.length === 0 ||
    context.agentSession.modelRef.length === 0 ||
    context.agentSession.providerSessionRef !== undefined ||
    context.providerTurnBinding !== undefined ||
    context.acknowledgedProgressSeq !== 0n ||
    context.lease.contextManifest?.harnessOptions.length !== 0 ||
    context.maximumOutputBytes < 1
  ) {
    throw new WorkerRuntimeError("HARNESS_EXECUTION_PROFILE_UNSUPPORTED");
  }
}

/** Mirrors the Codex harness: exactly one materialized input Turn with one text part. */
function exactTextInput(context: HarnessContext): string {
  const materialized = context.materializedContext;
  const turn = materialized.turns.length === 1 ? materialized.turns[0] : undefined;
  const part = turn?.contentParts.length === 1 ? turn.contentParts[0] : undefined;
  if (
    turn === undefined || part === undefined ||
    turn.turnUid !== materialized.inputTurnUid ||
    turn.threadUid !== context.agentSession.threadUid ||
    turn.spaceUid !== context.agentSession.spaceUid ||
    part.partIndex !== 0 ||
    part.part?.part.case !== "text" ||
    part.part.part.value.text.length === 0
  ) {
    throw new WorkerRuntimeError("HARNESS_CONTEXT_UNSUPPORTED");
  }
  const text = part.part.part.value.text;
  const maximumContextBytes = context.lease.authority?.resources?.maximumContextBytes;
  if (
    maximumContextBytes !== undefined &&
    BigInt(new TextEncoder().encode(text).byteLength) > maximumContextBytes
  ) {
    throw new WorkerRuntimeError("HARNESS_CONTEXT_UNSUPPORTED");
  }
  return text;
}

function textPart(text: string) {
  return create(ContentPartSchema, {
    part: { case: "text", value: create(TextPartSchema, { text }) },
  });
}

function turnUsage(usage: ChatCompletionUsage) {
  return create(TurnUsageSchema, {
    promptTokenCount: usage.promptTokenCount,
    completionTokenCount: usage.completionTokenCount,
    ...(usage.cachedPromptTokenCount === undefined
      ? {}
      : { cachedPromptTokenCount: usage.cachedPromptTokenCount }),
  });
}

function boundedTimeoutMs(context: HarnessContext, timeoutMs: number): number {
  const maximumWallTimeMs = context.lease.authority?.resources?.maximumWallTimeMs;
  if (maximumWallTimeMs === undefined || maximumWallTimeMs <= 0n) return timeoutMs;
  return Math.min(timeoutMs, Number(maximumWallTimeMs));
}

function validEndpointUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new WorkerRuntimeError("HARNESS_ENDPOINT_INVALID");
  }
  const loopback = url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(url.hostname);
  if ((url.protocol !== "https:" && !loopback) || url.username !== "" || url.password !== "") {
    throw new WorkerRuntimeError("HARNESS_ENDPOINT_INVALID");
  }
  return url;
}

function positiveBound(value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new WorkerRuntimeError("HARNESS_LIMIT_INVALID");
  }
  return resolved;
}

function httpStatusCode(status: number): string {
  if (status === 401 || status === 403) return "HARNESS_HTTP_UNAUTHORIZED";
  if (status === 429) return "HARNESS_HTTP_RATE_LIMITED";
  if (status >= 500) return "HARNESS_HTTP_SERVER_ERROR";
  return "HARNESS_HTTP_REJECTED";
}

function finishReasonCode(finishReason: string): string {
  return KNOWN_FINISH_REASON_REFS.has(finishReason)
    ? `HARNESS_FINISH_REASON_${finishReason.toUpperCase()}`
    : "HARNESS_FINISH_REASON_UNKNOWN";
}

function decodeText(decoder: TextDecoder, value: Uint8Array | undefined): string {
  try {
    return value === undefined ? decoder.decode() : decoder.decode(value, { stream: true });
  } catch {
    throw new WorkerRuntimeError("HARNESS_STREAM_MALFORMED");
  }
}

function readWithAbort<T>(
  reader: ReadableStreamDefaultReader<T>,
  signal: AbortSignal,
): ReturnType<ReadableStreamDefaultReader<T>["read"]> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      void reader.cancel(signal.reason).catch(() => undefined);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(resolve, (error) => reject(abortAware(signal, error, "HARNESS_STREAM_TRUNCATED")))
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function abortAware(signal: AbortSignal, error: unknown, fallbackCode: string): unknown {
  if (signal.aborted) return signal.reason;
  if (error instanceof WorkerRuntimeError) return error;
  return new WorkerRuntimeError(fallbackCode);
}

/**
 * Every failure leaves as a `HarnessExecutionFailure` whose `cause` is the typed
 * `WorkerRuntimeError`, so the runtime records a durable failed Turn instead of a Worker fault.
 */
function classifyFailure(
  error: unknown,
  phaseRef: HarnessExecutionPhaseRef,
  signal: AbortSignal,
): HarnessExecutionFailure {
  if (error instanceof HarnessExecutionFailure) return error;
  const cause = error instanceof WorkerRuntimeError
    ? error
    : signal.aborted && signal.reason instanceof WorkerRuntimeError
      ? signal.reason
      : new WorkerRuntimeError("HARNESS_UNAVAILABLE");
  const failure = (
    reasonRef: ConstructorParameters<typeof HarnessExecutionFailure>[0],
    resourceLimitRef?: ConstructorParameters<typeof HarnessExecutionFailure>[2],
  ) => new HarnessExecutionFailure(reasonRef, phaseRef, resourceLimitRef, undefined, { cause });
  switch (cause.code) {
    case "HARNESS_INTERRUPTED":
      return failure("execution_cancelled");
    case "HARNESS_REQUEST_TIMEOUT":
    case "HARNESS_ENDPOINT_UNREACHABLE":
    case "HARNESS_HTTP_RATE_LIMITED":
    case "HARNESS_HTTP_SERVER_ERROR":
      return failure("provider_unresponsive");
    case "HARNESS_CREDENTIAL_MISSING":
    case "HARNESS_HTTP_UNAUTHORIZED":
      return failure("harness_capability_missing");
    case "HARNESS_EXECUTION_PROFILE_UNSUPPORTED":
      return failure("harness_compatibility_mismatch");
    case "HARNESS_OUTPUT_LIMIT_EXCEEDED":
    case "HARNESS_RESPONSE_LIMIT_EXCEEDED":
    case "HARNESS_PROGRESS_LIMIT_EXCEEDED":
      return failure("output_limit_exceeded", "maximum_output_bytes");
    case "HARNESS_CONTEXT_UNSUPPORTED":
      return failure("context_limit_exceeded", "maximum_context_bytes");
    case "HARNESS_FINISH_REASON_LENGTH":
      return failure("token_limit_exceeded", "maximum_token_count");
    default:
      return failure("provider_protocol_violation");
  }
}
