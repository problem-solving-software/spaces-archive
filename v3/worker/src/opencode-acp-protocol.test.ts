import { describe, expect, test } from "bun:test";
import {
  decodeConfigOptionsResult, decodeInitializeResult, decodePromptResult,
  decodeRequestPermissionParams, decodeSessionNewResult, decodeSessionUpdateParams,
  encodeInitializeRequest, encodeMethodNotFoundResponse, encodePermissionCancelledResponse,
  encodePromptRequest, encodeSessionCancelNotification, encodeSessionCloseRequest,
  encodeSessionNewRequest, encodeSetModelRequest, parseAcpFrame,
} from "./opencode-acp-protocol.ts";

const line = (value: unknown) => JSON.stringify(value);

describe("ACP frame parsing", () => {
  test("classifies the four frame shapes", () => {
    expect(parseAcpFrame(line({ jsonrpc: "2.0", id: 1, result: { a: 1 } })))
      .toEqual({ kind: "response", id: 1, result: { a: 1 } });
    expect(parseAcpFrame(line({ jsonrpc: "2.0", id: "x", error: { code: -32602, message: "bad", data: { sessionId: "s" } } })))
      .toEqual({ kind: "error", id: "x", error: { code: -32602, message: "bad", data: { sessionId: "s" } } });
    expect(parseAcpFrame(line({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse" } })))
      .toEqual({ kind: "error", id: null, error: { code: -32700, message: "parse" } });
    expect(parseAcpFrame(line({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s" } })))
      .toEqual({ kind: "notification", method: "session/update", params: { sessionId: "s" } });
    expect(parseAcpFrame(line({ jsonrpc: "2.0", id: 7, method: "fs/read_text_file", params: {} })))
      .toEqual({ kind: "client_request", id: 7, method: "fs/read_text_file", params: {} });
  });
  test.each([
    ["not json", "{"],
    ["array", "[]"],
    ["missing jsonrpc", line({ id: 1, result: {} })],
    ["wrong jsonrpc", line({ jsonrpc: "1.0", id: 1, result: {} })],
    ["result and error", line({ jsonrpc: "2.0", id: 1, result: {}, error: { code: 1, message: "m" } })],
    ["method with result", line({ jsonrpc: "2.0", method: "m", result: {} })],
    ["empty method", line({ jsonrpc: "2.0", method: "" })],
    ["scalar params", line({ jsonrpc: "2.0", method: "m", params: 3 })],
    ["extra key", line({ jsonrpc: "2.0", id: 1, result: {}, extra: true })],
    ["bad id", line({ jsonrpc: "2.0", id: 1.5, result: {} })],
    ["no id no method", line({ jsonrpc: "2.0", result: {} })],
    ["malformed error object", line({ jsonrpc: "2.0", id: 1, error: { code: "x", message: "m" } })],
    ["duplicate key", '{"jsonrpc":"2.0","id":1,"id":2,"result":{}}'],
  ])("rejects %s", (_name, raw) => {
    expect(() => parseAcpFrame(raw)).toThrow("HARNESS_PROTOCOL_MALFORMED");
  });
});

describe("ACP result decoders", () => {
  test("initialize keeps only the version facts", () => {
    expect(decodeInitializeResult({
      protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [],
      agentInfo: { name: "OpenCode", version: "1.18.20" },
    })).toEqual({ protocolVersion: 1, agentName: "OpenCode", agentVersion: "1.18.20" });
    expect(decodeInitializeResult({ protocolVersion: 1 })).toEqual({ protocolVersion: 1 });
    expect(() => decodeInitializeResult({ protocolVersion: "1" })).toThrow("HARNESS_PROTOCOL_MALFORMED");
    expect(() => decodeInitializeResult({ protocolVersion: 1, agentInfo: { name: "OpenCode" } }))
      .toThrow("HARNESS_PROTOCOL_MALFORMED");
  });
  test("session/new and config-option results", () => {
    expect(decodeSessionNewResult({
      sessionId: "ses_1",
      configOptions: [{ id: "model", type: "select", currentValue: "a/b", options: [] }],
    })).toEqual({ sessionId: "ses_1", configOptions: [{ id: "model", currentValue: "a/b" }] });
    expect(decodeSessionNewResult({ sessionId: "ses_1" })).toEqual({ sessionId: "ses_1", configOptions: [] });
    expect(decodeConfigOptionsResult({ configOptions: [{ id: "x", currentValue: true }] }))
      .toEqual([{ id: "x", currentValue: true }]);
    expect(() => decodeSessionNewResult({ sessionId: "" })).toThrow("HARNESS_PROTOCOL_MALFORMED");
    expect(() => decodeConfigOptionsResult({ configOptions: [{ id: "x", currentValue: 3 }] }))
      .toThrow("HARNESS_PROTOCOL_MALFORMED");
  });
  test("session updates form a closed set", () => {
    const chunk = { sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text: "hi" } };
    expect(decodeSessionUpdateParams({ sessionId: "s", update: chunk }))
      .toEqual({ sessionId: "s", update: { kind: "agent_message_chunk", messageId: "m", text: "hi" } });
    expect(decodeSessionUpdateParams({ sessionId: "s", update: { ...chunk, sessionUpdate: "agent_thought_chunk" } }))
      .toMatchObject({ update: { kind: "agent_thought_chunk" } });
    expect(decodeSessionUpdateParams({ sessionId: "s", update: { ...chunk, sessionUpdate: "user_message_chunk" } }))
      .toMatchObject({ update: { kind: "user_message_chunk" } });
    expect(decodeSessionUpdateParams({ sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "c", title: "t" } }))
      .toEqual({ sessionId: "s", update: { kind: "tool_call", toolCallId: "c" } });
    expect(decodeSessionUpdateParams({ sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "c" } }))
      .toEqual({ sessionId: "s", update: { kind: "tool_call_update", toolCallId: "c" } });
    expect(decodeSessionUpdateParams({ sessionId: "s", update: { sessionUpdate: "usage_update", used: 1, size: 2, cost: {} } }))
      .toEqual({ sessionId: "s", update: { kind: "usage_update" } });
    expect(decodeSessionUpdateParams({ sessionId: "s", update: { sessionUpdate: "available_commands_update" } }))
      .toEqual({ sessionId: "s", update: { kind: "available_commands_update" } });
    for (const unknown of ["plan", "current_mode_update", "config_option_update", "session_info_update", "x"]) {
      expect(() => decodeSessionUpdateParams({ sessionId: "s", update: { sessionUpdate: unknown } }))
        .toThrow("HARNESS_PROTOCOL_UNKNOWN_EVENT");
    }
    expect(() => decodeSessionUpdateParams({ sessionId: "s", update: { ...chunk, content: { type: "image" } } }))
      .toThrow("HARNESS_PROTOCOL_MALFORMED");
    expect(() => decodeSessionUpdateParams({ sessionId: "s", update: { ...chunk, messageId: "" } }))
      .toThrow("HARNESS_PROTOCOL_MALFORMED");
    expect(() => decodeSessionUpdateParams({ update: chunk })).toThrow("HARNESS_PROTOCOL_MALFORMED");
  });
  test("permission params and prompt results", () => {
    expect(decodeRequestPermissionParams({
      sessionId: "s", toolCall: { toolCallId: "c", title: "bash" },
      options: [{ optionId: "once", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
    })).toEqual({ sessionId: "s", toolCallId: "c", optionIds: ["once", "reject"] });
    expect(decodePromptResult({
      stopReason: "end_turn", userMessageId: "u",
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3, cachedReadTokens: null, thoughtTokens: 4 },
      _meta: {},
    })).toEqual({
      stopReason: "end_turn", userMessageId: "u",
      usage: { inputTokens: 1n, outputTokens: 2n, totalTokens: 3n, cachedReadTokens: 0n, cachedWriteTokens: 0n, thoughtTokens: 4n },
    });
    expect(decodePromptResult({ stopReason: "cancelled", usage: null })).toEqual({ stopReason: "cancelled" });
    expect(() => decodePromptResult({ stopReason: "done" })).toThrow("HARNESS_PROTOCOL_MALFORMED");
    expect(() => decodePromptResult({ stopReason: "end_turn", usage: { inputTokens: -1, outputTokens: 0, totalTokens: 0 } }))
      .toThrow("HARNESS_USAGE_INVALID");
    expect(() => decodePromptResult({ stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1.5, totalTokens: 0 } }))
      .toThrow("HARNESS_USAGE_INVALID");
    expect(() => decodeRequestPermissionParams({
      sessionId: "s", toolCall: { toolCallId: "c" },
      options: [{ optionId: "once", kind: "allow_always" }],
    })).toThrow("HARNESS_PROTOCOL_MALFORMED");
  });
});

describe("ACP encoders", () => {
  test("pin every request the adapter can send", () => {
    expect(JSON.parse(encodeInitializeRequest(1, 1))).toEqual({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } },
    });
    expect(JSON.parse(encodeSessionNewRequest(2, "/ws")))
      .toEqual({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/ws", mcpServers: [] } });
    expect(JSON.parse(encodeSetModelRequest(4, "ses_1", "anthropic/claude-x"))).toEqual({
      jsonrpc: "2.0", id: 4, method: "session/set_config_option",
      params: { sessionId: "ses_1", configId: "model", value: "anthropic/claude-x" },
    });
    expect(JSON.parse(encodePromptRequest(5, "ses_1", "hello"))).toEqual({
      jsonrpc: "2.0", id: 5, method: "session/prompt",
      params: { sessionId: "ses_1", prompt: [{ type: "text", text: "hello" }] },
    });
    expect(JSON.parse(encodeSessionCloseRequest(6, "ses_1")))
      .toEqual({ jsonrpc: "2.0", id: 6, method: "session/close", params: { sessionId: "ses_1" } });
    expect(JSON.parse(encodeSessionCancelNotification("ses_1")))
      .toEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "ses_1" } });
  });
  test("the only permission answer is cancelled; other client requests get method-not-found", () => {
    expect(JSON.parse(encodePermissionCancelledResponse(9)))
      .toEqual({ jsonrpc: "2.0", id: 9, result: { outcome: { outcome: "cancelled" } } });
    expect(encodePermissionCancelledResponse(9)).not.toContain("once");
    expect(encodePermissionCancelledResponse(9)).not.toContain("always");
    expect(JSON.parse(encodeMethodNotFoundResponse("r")))
      .toEqual({ jsonrpc: "2.0", id: "r", error: { code: -32601, message: "Method not found" } });
    for (const encoded of [encodeInitializeRequest(1, 1), encodeSessionCancelNotification("s")]) {
      expect(encoded.endsWith("\n")).toBe(true);
      expect(encoded.slice(0, -1)).not.toContain("\n");
    }
  });
});
