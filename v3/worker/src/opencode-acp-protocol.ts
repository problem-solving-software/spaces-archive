/**
 * Strict codec for the Agent Client Protocol (version 1) as OpenCode 1.18.20
 * speaks it over stdio: one JSON-RPC 2.0 object per line. Every line is
 * hostile input. This module admits the closed set of frames the restricted
 * adapter can legitimately receive and rejects everything else; it performs
 * no I/O and never decides policy.
 */

import { WorkerRuntimeError } from "./production-runtime.ts";

export const ACP_SESSION_UPDATE_METHOD = "session/update";
export const ACP_REQUEST_PERMISSION_METHOD = "session/request_permission";
export const ACP_STOP_REASONS = Object.freeze([
  "end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled",
] as const);
export const ACP_SESSION_UPDATE_KINDS = Object.freeze([
  "user_message_chunk", "agent_message_chunk", "agent_thought_chunk", "tool_call",
  "tool_call_update", "usage_update", "available_commands_update",
] as const);
const PERMISSION_OPTIONS = Object.freeze([
  ["once", "allow_once"], ["always", "allow_always"], ["reject", "reject_once"],
] as const);

export type AcpStopReason = (typeof ACP_STOP_REASONS)[number];
export type AcpSessionUpdateKind = (typeof ACP_SESSION_UPDATE_KINDS)[number];
export type JsonRpcId = string | number;

export interface AcpResponseFrame {
  readonly kind: "response";
  readonly id: JsonRpcId;
  readonly result: unknown;
}
export interface AcpErrorFrame {
  readonly kind: "error";
  readonly id: JsonRpcId | null;
  readonly error: AcpRpcError;
}
export interface AcpNotificationFrame {
  readonly kind: "notification";
  readonly method: string;
  readonly params: unknown;
}
export interface AcpClientRequestFrame {
  readonly kind: "client_request";
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params: unknown;
}
export type AcpFrame =
  | AcpResponseFrame
  | AcpErrorFrame
  | AcpNotificationFrame
  | AcpClientRequestFrame;

export interface AcpRpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: Record<string, unknown>;
}
export interface AcpInitializeResult {
  readonly protocolVersion: number;
  readonly agentName?: string;
  readonly agentVersion?: string;
}
export interface AcpConfigOption {
  readonly id: string;
  readonly currentValue: string | boolean;
}
export interface AcpSessionNewResult {
  readonly sessionId: string;
  readonly configOptions: readonly AcpConfigOption[];
}
export interface AcpUsage {
  readonly inputTokens: bigint;
  readonly outputTokens: bigint;
  readonly totalTokens: bigint;
  readonly cachedReadTokens: bigint;
  readonly cachedWriteTokens: bigint;
  readonly thoughtTokens: bigint;
}
export interface AcpPromptResult {
  readonly stopReason: AcpStopReason;
  readonly usage?: AcpUsage;
  readonly userMessageId?: string;
}
export interface AcpTextChunk {
  readonly kind: "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk";
  readonly messageId: string;
  readonly text: string;
}
export interface AcpToolCallUpdate {
  readonly kind: "tool_call" | "tool_call_update";
  readonly toolCallId: string;
}
export interface AcpOpaqueUpdate {
  readonly kind: "usage_update" | "available_commands_update";
}
export type AcpSessionUpdate = AcpTextChunk | AcpToolCallUpdate | AcpOpaqueUpdate;
export interface AcpSessionUpdateParams {
  readonly sessionId: string;
  readonly update: AcpSessionUpdate;
}
export interface AcpRequestPermissionParams {
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly optionIds: readonly string[];
}

/** Parses one raw stdout line. Malformed, non-2.0, or ambiguous frames throw. */
export function parseAcpFrame(line: string): AcpFrame {
  if (line.includes("\n") || line.includes("\r") || hasDuplicateObjectKeys(line)) throw malformed();
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw malformed();
  }
  const record = requiredRecord(value);
  if (record.jsonrpc !== "2.0") throw malformed();
  const hasId = Object.hasOwn(record, "id");
  const hasMethod = Object.hasOwn(record, "method");
  const hasResult = Object.hasOwn(record, "result");
  const hasError = Object.hasOwn(record, "error");
  if (hasMethod) {
    if (hasResult || hasError) throw malformed();
    requireOnlyKeys(record, ["jsonrpc", "id", "method", "params"]);
    const method = requiredString(record.method);
    if (Object.hasOwn(record, "params") && record.params !== undefined &&
      record.params !== null && typeof record.params !== "object") {
      throw malformed();
    }
    return hasId
      ? { kind: "client_request", id: requiredId(record.id), method, params: record.params }
      : { kind: "notification", method, params: record.params };
  }
  if (!hasId || hasResult === hasError) throw malformed();
  if (hasResult) {
    requireOnlyKeys(record, ["jsonrpc", "id", "result"]);
    return { kind: "response", id: requiredId(record.id), result: record.result };
  }
  requireOnlyKeys(record, ["jsonrpc", "id", "error"]);
  return {
    kind: "error",
    id: record.id === null ? null : requiredId(record.id),
    error: decodeRpcError(record.error),
  };
}

/** JSON.parse keeps the last duplicate key; reject that ambiguity before decoding. */
function hasDuplicateObjectKeys(line: string): boolean {
  const objects: Array<Set<string>> = [];
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (character === '"') {
      const start = index;
      index++;
      while (index < line.length) {
        if (line[index] === "\\") index += 2;
        else if (line[index] === '"') break;
        else index++;
      }
      let next = index + 1;
      while (/\s/.test(line[next] ?? "")) next++;
      if (line[next] === ":" && objects.length > 0) {
        let key: unknown;
        try { key = JSON.parse(line.slice(start, index + 1)); } catch { return false; }
        if (typeof key === "string") {
          const current = objects.at(-1)!;
          if (current.has(key)) return true;
          current.add(key);
        }
      }
    } else if (character === "{") objects.push(new Set());
    else if (character === "}") objects.pop();
  }
  return false;
}

export function decodeRpcError(value: unknown): AcpRpcError {
  const record = requiredRecord(value);
  if (!Number.isSafeInteger(record.code) || typeof record.message !== "string") throw malformed();
  const data = record.data;
  return {
    code: record.code as number,
    message: record.message,
    ...(typeof data === "object" && data !== null && !Array.isArray(data)
      ? { data: data as Record<string, unknown> }
      : {}),
  };
}

export function decodeInitializeResult(value: unknown): AcpInitializeResult {
  const record = requiredRecord(value);
  if (!Number.isSafeInteger(record.protocolVersion)) throw malformed();
  const agentInfo = record.agentInfo === undefined || record.agentInfo === null
    ? undefined
    : requiredRecord(record.agentInfo);
  return {
    protocolVersion: record.protocolVersion as number,
    ...(agentInfo === undefined ? {} : {
      agentName: requiredString(agentInfo.name),
      agentVersion: requiredString(agentInfo.version),
    }),
  };
}

export function decodeSessionNewResult(value: unknown): AcpSessionNewResult {
  const record = requiredRecord(value);
  return {
    sessionId: requiredString(record.sessionId),
    configOptions: decodeConfigOptions(record.configOptions),
  };
}

/** `session/set_config_option` answers with config options only. */
export function decodeConfigOptionsResult(value: unknown): readonly AcpConfigOption[] {
  return decodeConfigOptions(requiredRecord(value).configOptions);
}

export function decodeSessionUpdateParams(value: unknown): AcpSessionUpdateParams {
  const record = requiredRecord(value);
  const sessionId = requiredString(record.sessionId);
  const update = requiredRecord(record.update);
  const kind = sessionUpdateKind(requiredString(update.sessionUpdate));
  switch (kind) {
    case "user_message_chunk":
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const content = requiredRecord(update.content);
      if (content.type !== "text") throw malformed();
      return {
        sessionId,
        update: {
          kind, messageId: requiredString(update.messageId), text: requiredText(content.text),
        },
      };
    }
    case "tool_call":
    case "tool_call_update":
      return { sessionId, update: { kind, toolCallId: requiredString(update.toolCallId) } };
    case "usage_update":
    case "available_commands_update":
      return { sessionId, update: { kind } };
  }
}

export function decodeRequestPermissionParams(value: unknown): AcpRequestPermissionParams {
  const record = requiredRecord(value);
  const toolCall = requiredRecord(record.toolCall);
  const rawOptions = requiredArray(record.options);
  if (rawOptions.length > 16) throw malformed();
  const options = rawOptions.map((option) => {
    const optionRecord = requiredRecord(option);
    const optionId = requiredString(optionRecord.optionId);
    const kind = requiredString(optionRecord.kind);
    if (!PERMISSION_OPTIONS.some(([id, expected]) => id === optionId && expected === kind)) {
      throw new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
    }
    return optionId;
  });
  return {
    sessionId: requiredString(record.sessionId),
    toolCallId: requiredString(toolCall.toolCallId),
    optionIds: options,
  };
}

export function decodePromptResult(value: unknown): AcpPromptResult {
  const record = requiredRecord(value);
  const stopReason = requiredString(record.stopReason);
  if (!(ACP_STOP_REASONS as readonly string[]).includes(stopReason)) throw malformed();
  const userMessageId = record.userMessageId;
  return {
    stopReason: stopReason as AcpStopReason,
    ...(record.usage === undefined || record.usage === null ? {} : { usage: decodeUsage(record.usage) }),
    ...(typeof userMessageId === "string" && userMessageId.length > 0 ? { userMessageId } : {}),
  };
}

export function decodeUsage(value: unknown): AcpUsage {
  const record = requiredRecord(value);
  return {
    inputTokens: nonnegativeSafeInteger(record.inputTokens),
    outputTokens: nonnegativeSafeInteger(record.outputTokens),
    totalTokens: nonnegativeSafeInteger(record.totalTokens),
    cachedReadTokens: optionalCount(record.cachedReadTokens),
    cachedWriteTokens: optionalCount(record.cachedWriteTokens),
    thoughtTokens: optionalCount(record.thoughtTokens),
  };
}

export function encodeInitializeRequest(id: JsonRpcId, protocolVersion: number): string {
  return jsonRpcLine({
    jsonrpc: "2.0", id, method: "initialize",
    params: {
      protocolVersion,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    },
  });
}

export function encodeSessionNewRequest(id: JsonRpcId, cwd: string): string {
  return jsonRpcLine({ jsonrpc: "2.0", id, method: "session/new", params: { cwd, mcpServers: [] } });
}

export function encodeSetModelRequest(id: JsonRpcId, sessionId: string, modelRef: string): string {
  return jsonRpcLine({
    jsonrpc: "2.0", id, method: "session/set_config_option",
    params: { sessionId, configId: "model", value: modelRef },
  });
}

export function encodePromptRequest(id: JsonRpcId, sessionId: string, text: string): string {
  return jsonRpcLine({
    jsonrpc: "2.0", id, method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text }] },
  });
}

export function encodeSessionCloseRequest(id: JsonRpcId, sessionId: string): string {
  return jsonRpcLine({ jsonrpc: "2.0", id, method: "session/close", params: { sessionId } });
}

export function encodeSessionCancelNotification(sessionId: string): string {
  return jsonRpcLine({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
}

/** The only permission answer this adapter ever gives: neither `once` nor `always`. */
export function encodePermissionCancelledResponse(id: JsonRpcId): string {
  return jsonRpcLine({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } });
}

/** fs/*, terminal/*, and unknown client requests: the capability was never advertised. */
export function encodeMethodNotFoundResponse(id: JsonRpcId): string {
  return jsonRpcLine({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
}

function sessionUpdateKind(value: string): AcpSessionUpdateKind {
  const kind = ACP_SESSION_UPDATE_KINDS.find((candidate) => candidate === value);
  if (kind === undefined) throw new WorkerRuntimeError("HARNESS_PROTOCOL_UNKNOWN_EVENT");
  return kind;
}

function decodeConfigOptions(value: unknown): readonly AcpConfigOption[] {
  if (value === undefined || value === null) return [];
  return requiredArray(value).map((entry) => {
    const record = requiredRecord(entry);
    const currentValue = record.currentValue;
    if (typeof currentValue !== "string" && typeof currentValue !== "boolean") throw malformed();
    return { id: requiredString(record.id), currentValue };
  });
}

function jsonRpcLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function requireOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(record).some((key) => !allowed.includes(key))) throw malformed();
}

function requiredId(value: unknown): JsonRpcId {
  if ((typeof value === "string" && value.length > 0 && value.length <= 128) ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) {
    return value;
  }
  throw malformed();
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

function requiredArray(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw malformed();
  return value;
}

function requiredRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw malformed();
  return value as Record<string, unknown>;
}

function requiredString(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) throw malformed();
  return value;
}

/** Text deltas may legitimately be empty; only the type is enforced. */
function requiredText(value: unknown): string {
  if (typeof value !== "string") throw malformed();
  return value;
}

function malformed(): WorkerRuntimeError {
  return new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
}
