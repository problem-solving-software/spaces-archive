/**
 * Pure normalization of Claude Code `--output-format stream-json` lines.
 *
 * One line is one JSON object with a top-level `type`. This module admits the
 * closed set the restricted print-mode profile can legitimately produce and
 * rejects everything else, so the harness never has to guess what an
 * unfamiliar line meant. Nothing here spawns, reads, or reports; the harness
 * owns those effects.
 *
 * Handled kinds: lifecycle/output plus the pinned stdio control channel.
 * Rejected kinds: every other `type`, every other `system` subtype, and any
 * assistant block that is not text or thinking (a tool block is an effect the
 * restricted profile forbids).
 */

import { create, type MessageShape } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import { TurnUsageSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { WorkerRuntimeError } from "./production-runtime.ts";

export const CLAUDE_CODE_HANDLED_EVENT_KINDS = Object.freeze([
  "system",
  "user",
  "assistant",
  "result",
  "control_request",
  "control_cancel_request",
  "keep_alive",
] as const);

const USAGE_EVIDENCE_DOMAIN = new TextEncoder().encode(
  "spaces.anthropic.claude-code/token-usage-evidence/v1\0",
);
const USAGE_IDEMPOTENCY_PREFIX = "claude-code-usage:";

export interface ClaudeCodeInitEvent {
  readonly kind: "init";
  readonly sessionId: string;
  readonly toolRefs: readonly string[];
  readonly mcpServerCount: number;
  readonly modelRef?: string;
}

export interface ClaudeCodeAssistantEvent {
  readonly kind: "assistant";
  /** Concatenated text blocks; empty when the message carried only thinking. */
  readonly text: string;
  readonly providerEventRef: string;
  readonly sessionId?: string;
}

export interface ClaudeCodeControlRequestEvent {
  readonly kind: "controlRequest";
  readonly requestId: string;
  readonly value: Readonly<Record<string, unknown>>;
}

export interface ClaudeCodeControlCancelEvent {
  readonly kind: "controlCancel";
  readonly requestId: string;
}

export interface ClaudeCodeStatusEvent {
  readonly kind: "status";
  readonly subtypeRef: "permission_denied";
  readonly sessionId: string;
}

export interface ClaudeCodeUserEvent { readonly kind: "user"; readonly sessionId: string; }
export interface ClaudeCodeKeepAliveEvent { readonly kind: "keepAlive"; }

export interface ClaudeCodeUsage {
  readonly inputTokens: bigint;
  readonly cacheCreationInputTokens: bigint;
  readonly cacheReadInputTokens: bigint;
  readonly outputTokens: bigint;
}

export interface ClaudeCodeResultEvent {
  readonly kind: "result";
  readonly succeeded: boolean;
  readonly subtypeRef: string;
  readonly text: string;
  readonly sessionId: string;
  readonly usage?: ClaudeCodeUsage;
}

export type ClaudeCodeEvent =
  | ClaudeCodeInitEvent
  | ClaudeCodeStatusEvent
  | ClaudeCodeUserEvent
  | ClaudeCodeAssistantEvent
  | ClaudeCodeResultEvent
  | ClaudeCodeControlRequestEvent
  | ClaudeCodeControlCancelEvent
  | ClaudeCodeKeepAliveEvent;

export interface NormalizedClaudeCodeUsage {
  readonly leaseCumulativeUsage: MessageShape<typeof TurnUsageSchema>;
  readonly sourceEvidenceSha256: Uint8Array;
  readonly idempotencyKey: string;
}

/** Parses one raw stdout line. Malformed or unknown input throws; nothing is inferred. */
export function parseClaudeCodeEvent(line: string): ClaudeCodeEvent {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
  }
  const record = requiredRecord(value);
  const type = requiredString(record.type);
  switch (type) {
    case "system":
      return parseSystemEvent(record);
    case "user":
      return parseUserEvent(record);
    case "assistant":
      return parseAssistantEvent(record);
    case "result":
      return parseResultEvent(record);
    case "control_request":
      requiredRecord(record.request);
      requiredString(requiredRecord(record.request).subtype);
      return { kind: "controlRequest", requestId: requiredString(record.request_id), value: record };
    case "control_cancel_request":
      return { kind: "controlCancel", requestId: requiredString(record.request_id) };
    case "keep_alive":
      return { kind: "keepAlive" };
    default:
      throw new WorkerRuntimeError("HARNESS_PROTOCOL_UNKNOWN_EVENT");
  }
}

function parseSystemEvent(record: Record<string, unknown>): ClaudeCodeInitEvent | ClaudeCodeStatusEvent {
  if (record.subtype === "permission_denied") {
    requiredString(record.tool_name); requiredString(record.tool_use_id);
    return { kind: "status", subtypeRef: "permission_denied", sessionId: requiredString(record.session_id) };
  }
  if (record.subtype !== "init") {
    throw new WorkerRuntimeError("HARNESS_PROTOCOL_UNKNOWN_EVENT");
  }
  const toolRefs = record.tools === undefined ? [] : stringArray(record.tools);
  const mcpServers = record.mcp_servers === undefined ? [] : requiredArray(record.mcp_servers);
  return {
    kind: "init",
    sessionId: requiredString(record.session_id),
    toolRefs,
    mcpServerCount: mcpServers.length,
    ...(record.model === undefined ? {} : { modelRef: requiredString(record.model) }),
  };
}

function parseUserEvent(record: Record<string, unknown>): ClaudeCodeUserEvent {
  const message = requiredRecord(record.message);
  if (message.role !== "user") throw new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
  if (typeof message.content !== "string") requiredArray(message.content).forEach(requiredRecord);
  return { kind: "user", sessionId: requiredString(record.session_id) };
}

function parseAssistantEvent(record: Record<string, unknown>): ClaudeCodeAssistantEvent {
  const message = requiredRecord(record.message);
  if (message.role !== undefined && message.role !== "assistant") {
    throw new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
  }
  const blocks = requiredArray(message.content);
  const texts: string[] = [];
  for (const block of blocks) {
    const part = requiredRecord(block);
    switch (part.type) {
      case "text":
        texts.push(typeof part.text === "string" ? part.text : requiredString(part.text));
        break;
      case "thinking":
      case "redacted_thinking":
        break;
      case "tool_use":
      case "server_tool_use":
      case "mcp_tool_use":
        requiredString(part.id); requiredString(part.name); requiredRecord(part.input);
        break;
      default:
        throw new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
    }
  }
  const providerEventRef = typeof message.id === "string" && message.id.length > 0
    ? message.id
    : requiredString(record.uuid);
  return {
    kind: "assistant",
    text: texts.join(""),
    providerEventRef,
    ...(record.session_id === undefined ? {} : { sessionId: requiredString(record.session_id) }),
  };
}

function parseResultEvent(record: Record<string, unknown>): ClaudeCodeResultEvent {
  const subtypeRef = requiredString(record.subtype);
  if (typeof record.is_error !== "boolean") {
    throw new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
  }
  const succeeded = subtypeRef === "success" && record.is_error === false;
  const text = record.result === undefined
    ? ""
    : typeof record.result === "string"
    ? record.result
    : requiredString(record.result);
  return {
    kind: "result",
    succeeded,
    subtypeRef,
    text,
    sessionId: requiredString(record.session_id),
    ...(record.usage === undefined ? {} : { usage: parseUsage(record.usage) }),
  };
}

function parseUsage(value: unknown): ClaudeCodeUsage {
  const record = requiredRecord(value);
  return {
    inputTokens: nonnegativeSafeInteger(record.input_tokens),
    cacheCreationInputTokens: optionalCount(record.cache_creation_input_tokens),
    cacheReadInputTokens: optionalCount(record.cache_read_input_tokens),
    outputTokens: nonnegativeSafeInteger(record.output_tokens),
  };
}

/**
 * Maps one result-line usage block onto the neutral TurnUsage.
 *
 * A print-mode run reports the tokens of that run only, so the observation is
 * already lease-local: no provider baseline is subtracted, on fresh or resumed
 * sessions alike. Prompt tokens are the full prompt the provider processed —
 * uncached input plus cache writes plus cache reads — and the cached count is
 * the cache-read share of that. Cost is never derived here.
 */
export function normalizeClaudeCodeUsage(
  usage: ClaudeCodeUsage,
  rawResultLine: string,
): NormalizedClaudeCodeUsage {
  const leaseCumulativeUsage = create(TurnUsageSchema, {
    promptTokenCount: usage.inputTokens + usage.cacheCreationInputTokens +
      usage.cacheReadInputTokens,
    completionTokenCount: usage.outputTokens,
    cachedPromptTokenCount: usage.cacheReadInputTokens,
  });
  const sourceEvidenceSha256 = new Uint8Array(
    createHash("sha256")
      .update(USAGE_EVIDENCE_DOMAIN)
      .update(new TextEncoder().encode(rawResultLine))
      .digest(),
  );
  return {
    leaseCumulativeUsage,
    sourceEvidenceSha256,
    idempotencyKey:
      `${USAGE_IDEMPOTENCY_PREFIX}${Buffer.from(sourceEvidenceSha256).toString("hex")}`,
  };
}

function optionalCount(value: unknown): bigint {
  return value === undefined || value === null ? 0n : nonnegativeSafeInteger(value);
}

function nonnegativeSafeInteger(value: unknown): bigint {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new WorkerRuntimeError("HARNESS_USAGE_INVALID");
  }
  return BigInt(value as number);
}

function stringArray(value: unknown): readonly string[] {
  return requiredArray(value).map((entry) => {
    if (typeof entry !== "string") {
      throw new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
    }
    return entry;
  });
}

function requiredArray(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
  return value;
}

function requiredRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
  }
  return value;
}
