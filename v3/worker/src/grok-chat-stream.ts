/**
 * Pure parsing for the xAI (OpenAI-compatible) streaming `chat/completions` wire.
 *
 * Reference: https://docs.x.ai/docs/api-reference#chat-completions and
 * https://docs.x.ai/docs/guides/streaming-response. The stream is data-only SSE: every event is
 * one `data:` line carrying a `chat.completion.chunk` JSON object, terminated by `data: [DONE]`.
 *
 * Everything here fails closed. A field this adapter does not consume is ignored only when it
 * cannot change the meaning of what is consumed; `tool_calls`, extra choices, or an unknown SSE
 * field name end the run with a typed `WorkerRuntimeError`.
 */
import { WorkerRuntimeError } from "./production-runtime.ts";

export const SSE_DONE_SENTINEL = "[DONE]";
const CHUNK_OBJECT_REF = "chat.completion.chunk";
const ASSISTANT_ROLE_REF = "assistant";

export interface SseEventSplit {
  /** Complete event blocks, each a `\n`-joined list of non-empty lines with `\r` stripped. */
  readonly events: readonly string[];
  /** The raw tail that has not yet been terminated by a blank line. */
  readonly rest: string;
}

export interface ChatCompletionUsage {
  readonly promptTokenCount: bigint;
  readonly completionTokenCount: bigint;
  readonly totalTokenCount: bigint;
  readonly cachedPromptTokenCount?: bigint;
}

export interface ChatCompletionChunk {
  /** The provider's completion `id`; a foreign identifier, hence `_ref`. */
  readonly completionRef: string;
  /** The provider's echoed `model`. */
  readonly modelRef: string;
  /** `choices[0].delta.content`, or the empty string when absent or null. */
  readonly contentDelta: string;
  /** `choices[0].finish_reason` when non-null. */
  readonly finishReason?: string;
  /** The `usage` object when present and non-null. */
  readonly usage?: ChatCompletionUsage;
}

/**
 * Splits complete SSE event blocks off an accumulating text buffer. Blocks are delimited by a
 * blank line; `\r\n` line endings are accepted. The incomplete tail is returned raw so a `\r`
 * or a partial line split across network reads is never misread as a delimiter.
 */
export function splitSseEvents(buffer: string): SseEventSplit {
  const events: string[] = [];
  let eventStart = 0;
  let lineStart = 0;
  let lines: string[] = [];
  while (true) {
    const newline = buffer.indexOf("\n", lineStart);
    if (newline === -1) break;
    let line = buffer.slice(lineStart, newline);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    lineStart = newline + 1;
    if (line.length === 0) {
      if (lines.length > 0) events.push(lines.join("\n"));
      lines = [];
      eventStart = lineStart;
      continue;
    }
    lines.push(line);
  }
  return { events, rest: buffer.slice(eventStart) };
}

/**
 * Returns the joined `data:` payload of one event block, or `undefined` for a comment-only
 * block. Any field other than `data` (`event:`, `id:`, `retry:`, or a line without a colon)
 * is not part of the documented xAI stream and fails closed.
 */
export function sseEventData(event: string): string | undefined {
  const data: string[] = [];
  for (const line of event.split("\n")) {
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    if (colon === -1 || line.slice(0, colon) !== "data") {
      throw new WorkerRuntimeError("HARNESS_STREAM_MALFORMED");
    }
    const value = line.slice(colon + 1);
    data.push(value.startsWith(" ") ? value.slice(1) : value);
  }
  return data.length === 0 ? undefined : data.join("\n");
}

/**
 * Parses one `chat.completion.chunk` payload.
 *
 * Consumed: `object`, `id`, `model`, `choices[0].index`, `choices[0].delta.role`,
 * `choices[0].delta.content`, `choices[0].finish_reason`, `usage.prompt_tokens`,
 * `usage.completion_tokens`, `usage.total_tokens`, `usage.prompt_tokens_details.cached_tokens`.
 * Rejected: more than one choice, a non-zero choice index, any non-empty
 * `choices[0].delta.tool_calls`, any type mismatch. Other fields (`created`,
 * `system_fingerprint`, `reasoning_content`, `completion_tokens_details`, ...) are ignored.
 */
export function parseChatCompletionChunk(data: string): ChatCompletionChunk {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new WorkerRuntimeError("HARNESS_CHUNK_MALFORMED");
  }
  const root = record(parsed);
  if (root.object !== CHUNK_OBJECT_REF) {
    throw new WorkerRuntimeError("HARNESS_CHUNK_MALFORMED");
  }
  const completionRef = nonEmptyString(root.id);
  const modelRef = nonEmptyString(root.model);
  if (!Array.isArray(root.choices)) {
    throw new WorkerRuntimeError("HARNESS_CHUNK_MALFORMED");
  }
  if (root.choices.length > 1) {
    throw new WorkerRuntimeError("HARNESS_MULTIPLE_CHOICES");
  }
  const choice = root.choices.length === 1 ? parseChoice(root.choices[0]) : undefined;
  const usage = root.usage === undefined || root.usage === null
    ? undefined
    : parseUsage(root.usage);
  return {
    completionRef,
    modelRef,
    contentDelta: choice?.contentDelta ?? "",
    ...(choice?.finishReason === undefined ? {} : { finishReason: choice.finishReason }),
    ...(usage === undefined ? {} : { usage }),
  };
}

function parseChoice(
  value: unknown,
): { readonly contentDelta: string; readonly finishReason?: string } {
  const choice = record(value);
  if (choice.index !== 0) {
    throw new WorkerRuntimeError("HARNESS_CHUNK_MALFORMED");
  }
  const delta = record(choice.delta);
  if (
    delta.role !== undefined && delta.role !== null && delta.role !== ASSISTANT_ROLE_REF
  ) {
    throw new WorkerRuntimeError("HARNESS_CHUNK_MALFORMED");
  }
  const toolCalls = delta.tool_calls;
  if (
    toolCalls !== undefined && toolCalls !== null &&
    (!Array.isArray(toolCalls) || toolCalls.length !== 0)
  ) {
    throw new WorkerRuntimeError("HARNESS_TOOL_CALLS_UNSUPPORTED");
  }
  const content = delta.content;
  if (content !== undefined && content !== null && typeof content !== "string") {
    throw new WorkerRuntimeError("HARNESS_CHUNK_MALFORMED");
  }
  const finishReason = choice.finish_reason;
  if (finishReason !== undefined && finishReason !== null) {
    if (typeof finishReason !== "string" || finishReason.length === 0) {
      throw new WorkerRuntimeError("HARNESS_CHUNK_MALFORMED");
    }
    return { contentDelta: content ?? "", finishReason };
  }
  return { contentDelta: content ?? "" };
}

function parseUsage(value: unknown): ChatCompletionUsage {
  const usage = record(value, "HARNESS_USAGE_INVALID");
  const promptTokenCount = nonNegativeCount(usage.prompt_tokens);
  const completionTokenCount = nonNegativeCount(usage.completion_tokens);
  const totalTokenCount = nonNegativeCount(usage.total_tokens);
  if (totalTokenCount < promptTokenCount + completionTokenCount) {
    throw new WorkerRuntimeError("HARNESS_USAGE_INVALID");
  }
  const details = usage.prompt_tokens_details;
  if (details === undefined || details === null) {
    return { promptTokenCount, completionTokenCount, totalTokenCount };
  }
  const cached = record(details, "HARNESS_USAGE_INVALID").cached_tokens;
  if (cached === undefined || cached === null) {
    return { promptTokenCount, completionTokenCount, totalTokenCount };
  }
  const cachedPromptTokenCount = nonNegativeCount(cached);
  if (cachedPromptTokenCount > promptTokenCount) {
    throw new WorkerRuntimeError("HARNESS_USAGE_INVALID");
  }
  return { promptTokenCount, completionTokenCount, totalTokenCount, cachedPromptTokenCount };
}

function record(
  value: unknown,
  code = "HARNESS_CHUNK_MALFORMED",
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new WorkerRuntimeError(code);
  }
  return value as Record<string, unknown>;
}

function nonEmptyString(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new WorkerRuntimeError("HARNESS_CHUNK_MALFORMED");
  }
  return value;
}

function nonNegativeCount(value: unknown): bigint {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new WorkerRuntimeError("HARNESS_USAGE_INVALID");
  }
  return BigInt(value);
}
