import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  CLAUDE_CODE_HANDLED_EVENT_KINDS,
  normalizeClaudeCodeUsage,
  parseClaudeCodeEvent,
} from "./claude-code-events.ts";

const line = (value: unknown) => JSON.stringify(value);

describe("Claude Code stream-json normalization", () => {
  test("handles the bidirectional stream-json event set", () => {
    expect([...CLAUDE_CODE_HANDLED_EVENT_KINDS]).toEqual([
      "system", "user", "assistant", "result", "control_request", "control_cancel_request", "keep_alive",
    ]);
    expect(parseClaudeCodeEvent(line({
      type: "system",
      subtype: "init",
      session_id: "ses_1",
      tools: [],
      mcp_servers: [],
      model: "claude-x",
    }))).toEqual({ kind: "init", sessionId: "ses_1", toolRefs: [], mcpServerCount: 0, modelRef: "claude-x" });
    expect(parseClaudeCodeEvent(line({
      type: "system",
      subtype: "init",
      session_id: "ses_1",
      tools: ["Bash"],
      mcp_servers: [{ name: "x", status: "connected" }],
    }))).toMatchObject({ kind: "init", toolRefs: ["Bash"], mcpServerCount: 1 });
    expect(parseClaudeCodeEvent(line({
      type: "assistant",
      session_id: "ses_1",
      uuid: "u-1",
      message: {
        id: "msg_1",
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hmm", signature: "s" },
          { type: "text", text: "hello " },
          { type: "redacted_thinking", data: "x" },
          { type: "text", text: "world" },
        ],
      },
    }))).toEqual({
      kind: "assistant",
      text: "hello world",
      providerEventRef: "msg_1",
      sessionId: "ses_1",
    });
    expect(parseClaudeCodeEvent(line({
      type: "assistant",
      uuid: "u-2",
      message: { content: [] },
    }))).toEqual({ kind: "assistant", text: "", providerEventRef: "u-2" });
    expect(parseClaudeCodeEvent(line({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "done",
      session_id: "ses_1",
      total_cost_usd: 0.5,
      usage: { input_tokens: 4, output_tokens: 2 },
    }))).toEqual({
      kind: "result",
      succeeded: true,
      subtypeRef: "success",
      text: "done",
      sessionId: "ses_1",
      usage: {
        inputTokens: 4n,
        cacheCreationInputTokens: 0n,
        cacheReadInputTokens: 0n,
        outputTokens: 2n,
      },
    });
    expect(parseClaudeCodeEvent(line({
      type: "result",
      subtype: "error_max_turns",
      is_error: true,
      session_id: "ses_1",
    }))).toMatchObject({ kind: "result", succeeded: false, subtypeRef: "error_max_turns", text: "" });
    expect(parseClaudeCodeEvent(line({
      type: "control_request", request_id: "request-1",
      request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "pwd" }, tool_use_id: "tool-1" },
    }))).toMatchObject({ kind: "controlRequest", requestId: "request-1" });
    expect(parseClaudeCodeEvent(line({ type: "control_cancel_request", request_id: "request-1" })))
      .toEqual({ kind: "controlCancel", requestId: "request-1" });
    expect(parseClaudeCodeEvent(line({ type: "keep_alive" }))).toEqual({ kind: "keepAlive" });
    expect(parseClaudeCodeEvent(line({ type: "system", subtype: "permission_denied",
      session_id: "ses_1", tool_name: "Bash", tool_use_id: "tool-1" })))
      .toEqual({ kind: "status", subtypeRef: "permission_denied", sessionId: "ses_1" });
    expect(parseClaudeCodeEvent(line({ type: "user", session_id: "ses_1",
      message: { role: "user", content: "hello" } })))
      .toEqual({ kind: "user", sessionId: "ses_1" });
    expect(parseClaudeCodeEvent(line({
      type: "assistant", uuid: "u-tool",
      message: { content: [{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: "pwd" } }] },
    }))).toMatchObject({ kind: "assistant", text: "" });
  });

  test.each([
    ["truncated json", '{"type":"assistant",', "HARNESS_PROTOCOL_MALFORMED"],
    ["non-object", "[1,2]", "HARNESS_PROTOCOL_MALFORMED"],
    ["missing type", line({ subtype: "init" }), "HARNESS_PROTOCOL_MALFORMED"],
    ["malformed user event", line({ type: "user", message: {} }), "HARNESS_PROTOCOL_MALFORMED"],
    ["stream event", line({ type: "stream_event", event: {} }), "HARNESS_PROTOCOL_UNKNOWN_EVENT"],
    ["rate limit event", line({ type: "rate_limit_event" }), "HARNESS_PROTOCOL_UNKNOWN_EVENT"],
    ["novel kind", line({ type: "mystery" }), "HARNESS_PROTOCOL_UNKNOWN_EVENT"],
    [
      "system compact boundary",
      line({ type: "system", subtype: "compact_boundary", session_id: "s" }),
      "HARNESS_PROTOCOL_UNKNOWN_EVENT",
    ],
    ["init without session", line({ type: "system", subtype: "init" }), "HARNESS_PROTOCOL_MALFORMED"],
    [
      "init with non-string tool",
      line({ type: "system", subtype: "init", session_id: "s", tools: [1] }),
      "HARNESS_PROTOCOL_MALFORMED",
    ],
    [
      "assistant server tool use",
      line({ type: "assistant", uuid: "u", message: { content: [{ type: "server_tool_use" }] } }),
      "HARNESS_PROTOCOL_MALFORMED",
    ],
    [
      "assistant unknown block",
      line({ type: "assistant", uuid: "u", message: { content: [{ type: "image" }] } }),
      "HARNESS_PROTOCOL_MALFORMED",
    ],
    [
      "assistant wrong role",
      line({ type: "assistant", uuid: "u", message: { role: "user", content: [] } }),
      "HARNESS_PROTOCOL_MALFORMED",
    ],
    [
      "assistant without any reference",
      line({ type: "assistant", message: { content: [] } }),
      "HARNESS_PROTOCOL_MALFORMED",
    ],
    [
      "result without is_error",
      line({ type: "result", subtype: "success", session_id: "s" }),
      "HARNESS_PROTOCOL_MALFORMED",
    ],
    [
      "result without session",
      line({ type: "result", subtype: "success", is_error: false }),
      "HARNESS_PROTOCOL_MALFORMED",
    ],
    [
      "result negative usage",
      line({
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: "s",
        usage: { input_tokens: -1, output_tokens: 0 },
      }),
      "HARNESS_USAGE_INVALID",
    ],
    [
      "result fractional usage",
      line({
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: "s",
        usage: { input_tokens: 1.5, output_tokens: 0 },
      }),
      "HARNESS_USAGE_INVALID",
    ],
  ])("fails closed on %s", (_name, input, code) => {
    expect(() => parseClaudeCodeEvent(input)).toThrow(code);
  });

  test("maps usage onto lease-local TurnUsage with raw-line evidence and no cost", () => {
    const raw = line({ type: "result", usage: {} });
    const normalized = normalizeClaudeCodeUsage({
      inputTokens: 40n,
      cacheCreationInputTokens: 10n,
      cacheReadInputTokens: 20n,
      outputTokens: 30n,
    }, raw);
    expect(normalized.leaseCumulativeUsage).toMatchObject({
      promptTokenCount: 70n,
      completionTokenCount: 30n,
      cachedPromptTokenCount: 20n,
    });
    expect(normalized.leaseCumulativeUsage.cost).toBeUndefined();
    expect(normalized.sourceEvidenceSha256).toHaveLength(32);
    expect(normalized.idempotencyKey).toBe(
      `claude-code-usage:${Buffer.from(normalized.sourceEvidenceSha256).toString("hex")}`,
    );
    expect(Buffer.from(normalized.sourceEvidenceSha256).toString("hex")).toBe(
      createHash("sha256")
        .update("spaces.anthropic.claude-code/token-usage-evidence/v1\0")
        .update(raw)
        .digest("hex"),
    );
    const other = normalizeClaudeCodeUsage({
      inputTokens: 40n,
      cacheCreationInputTokens: 10n,
      cacheReadInputTokens: 20n,
      outputTokens: 30n,
    }, `${raw} `);
    expect(other.idempotencyKey).not.toBe(normalized.idempotencyKey);
  });
});
