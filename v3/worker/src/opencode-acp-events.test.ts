import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  classifyClientRequest, classifyRpcError, classifyStopReason, finalText,
  INITIAL_CHUNK_PROGRESS_STATE, normalizeOpenCodeUsage, progressForChunk,
} from "./opencode-acp-events.ts";

describe("OpenCode usage normalization", () => {
  test("maps prompt-response usage onto TurnUsage with an evidence digest", () => {
    const rawLine = '{"jsonrpc":"2.0","id":5,"result":{"stopReason":"end_turn","usage":{}}}';
    const observation = normalizeOpenCodeUsage({
      inputTokens: 40n, outputTokens: 30n, totalTokens: 105n,
      cachedReadTokens: 20n, cachedWriteTokens: 10n, thoughtTokens: 5n,
    }, rawLine);
    expect(observation.leaseCumulativeUsage).toMatchObject({
      promptTokenCount: 70n, completionTokenCount: 35n, cachedPromptTokenCount: 20n,
    });
    expect(observation.leaseCumulativeUsage.cost).toBeUndefined();
    const expected = createHash("sha256")
      .update(new TextEncoder().encode("spaces.opencode.acp/token-usage-evidence/v1\0"))
      .update(new TextEncoder().encode(rawLine))
      .digest();
    expect(Buffer.from(observation.sourceEvidenceSha256)).toEqual(expected);
    expect(observation.idempotencyKey).toBe(`opencode-acp-usage:${expected.toString("hex")}`);
    expect(observation.idempotencyKey).toMatch(/^opencode-acp-usage:[0-9a-f]{64}$/);
  });
  test("a different raw line is different evidence", () => {
    const usage = {
      inputTokens: 1n, outputTokens: 1n, totalTokens: 2n,
      cachedReadTokens: 0n, cachedWriteTokens: 0n, thoughtTokens: 0n,
    };
    expect(normalizeOpenCodeUsage(usage, "a").idempotencyKey)
      .not.toBe(normalizeOpenCodeUsage(usage, "b").idempotencyKey);
  });
  test("rejects inconsistent totals", () => {
    expect(() => normalizeOpenCodeUsage({
      inputTokens: 1n, outputTokens: 2n, totalTokens: 99n,
      cachedReadTokens: 0n, cachedWriteTokens: 0n, thoughtTokens: 0n,
    }, "line")).toThrow("HARNESS_USAGE_INVALID");
  });
});

describe("chunk progress bookkeeping", () => {
  test("first delta of a message opens a part, later deltas append, new message opens the next part", () => {
    const first = progressForChunk(INITIAL_CHUNK_PROGRESS_STATE, { messageId: "m1", text: "fix" }, "trn_1");
    expect(first.progress.providerEventRef).toBe("m1#0");
    expect(first.progress.progress).toMatchObject({
      case: "partAdded", value: { turnUid: "trn_1", partIndex: 0, part: { part: { case: "text", value: { text: "fix" } } } },
    });
    const second = progressForChunk(first.state, { messageId: "m1", text: "ture" }, "trn_1");
    expect(second.progress.providerEventRef).toBe("m1#1");
    expect(second.progress.progress).toMatchObject({
      case: "partDelta", value: { turnUid: "trn_1", partIndex: 0, appendText: "ture" },
    });
    expect(finalText(second.state)).toBe("fixture");
    const third = progressForChunk(second.state, { messageId: "m2", text: "next" }, "trn_1");
    expect(third.progress.providerEventRef).toBe("m2#0");
    expect(third.progress.progress).toMatchObject({ case: "partAdded", value: { partIndex: 1 } });
    expect(third.state.parts).toHaveLength(2);
    expect(finalText(third.state)).toBe("fixturenext");
    const fourth = progressForChunk(third.state, { messageId: "m2", text: "!" }, "trn_1");
    expect(fourth.progress.providerEventRef).toBe("m2#1");
    expect(fourth.progress.progress).toMatchObject({ case: "partDelta", value: { partIndex: 1, appendText: "!" } });
    expect(finalText(fourth.state)).toBe("fixturenext!");
    expect(finalText(INITIAL_CHUNK_PROGRESS_STATE)).toBeUndefined();
    expect(INITIAL_CHUNK_PROGRESS_STATE.parts).toHaveLength(0);
  });
  test("does not mutate prior state", () => {
    const first = progressForChunk(INITIAL_CHUNK_PROGRESS_STATE, { messageId: "m1", text: "a" }, "trn_1");
    progressForChunk(first.state, { messageId: "m1", text: "b" }, "trn_1");
    expect(finalText(first.state)).toBe("a");
  });
  test("rejects reopening a message after another message opened", () => {
    const first = progressForChunk(INITIAL_CHUNK_PROGRESS_STATE, { messageId: "m1", text: "a" }, "trn_1");
    const second = progressForChunk(first.state, { messageId: "m2", text: "b" }, "trn_1");
    expect(() => progressForChunk(second.state, { messageId: "m1", text: "c" }, "trn_1"))
      .toThrow("HARNESS_PROTOCOL_OUT_OF_ORDER");
  });
});

describe("closed classifications", () => {
  test("stop reasons", () => {
    expect(classifyStopReason("end_turn", false)).toBeUndefined();
    expect(classifyStopReason("cancelled", true)).toBe("EXECUTION_INTERRUPTED");
    expect(classifyStopReason("cancelled", false)).toBe("HARNESS_TURN_FAILED");
    expect(classifyStopReason("max_tokens", false)).toBe("HARNESS_UNAVAILABLE");
    expect(classifyStopReason("refusal", false)).toBe("HARNESS_UNAVAILABLE");
    expect(classifyStopReason("max_turn_requests", false)).toBe("HARNESS_UNAVAILABLE");
  });
  test("client requests are all effects; the class only selects the reply", () => {
    expect(classifyClientRequest("session/request_permission")).toBe("permission");
    expect(classifyClientRequest("fs/read_text_file")).toBe("filesystem");
    expect(classifyClientRequest("fs/write_text_file")).toBe("filesystem");
    expect(classifyClientRequest("terminal/create")).toBe("terminal");
    expect(classifyClientRequest("terminal/kill")).toBe("terminal");
    expect(classifyClientRequest("elicitation/create")).toBe("unknown");
    expect(classifyClientRequest("session/update")).toBe("unknown");
  });
  test("rpc errors", () => {
    expect(classifyRpcError({ code: -32603, message: "ProviderAuthError: no credential" }))
      .toBe("HARNESS_AUTH_REQUIRED");
    expect(classifyRpcError({ code: -32603, message: "failed", data: { name: "ProviderAuthError" } }))
      .toBe("HARNESS_AUTH_REQUIRED");
    expect(classifyRpcError({ code: -32602, message: "Invalid params: session not found: ses_x", data: { sessionId: "ses_x" } }))
      .toBe("HARNESS_SESSION_NOT_FOUND");
    expect(classifyRpcError({ code: -32601, message: "session not found" })).toBe("HARNESS_UNAVAILABLE");
    expect(classifyRpcError({ code: -32603, message: "Internal error" })).toBe("HARNESS_UNAVAILABLE");
  });
});
