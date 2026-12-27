import { expect, test } from "bun:test";
import {
  parseChatCompletionChunk,
  splitSseEvents,
  sseEventData,
} from "./grok-chat-stream.ts";

test("splitSseEvents keeps an unterminated tail raw across reads", () => {
  const first = splitSseEvents("data: a\n\ndata: b\r\n\r\ndata: c\r");
  expect(first.events).toEqual(["data: a", "data: b"]);
  expect(first.rest).toBe("data: c\r");

  const second = splitSseEvents(`${first.rest}\n\n: comment\n\n`);
  expect(second.events).toEqual(["data: c", ": comment"]);
  expect(second.rest).toBe("");

  expect(splitSseEvents("\n\n\ndata: x")).toEqual({ events: [], rest: "data: x" });
  expect(splitSseEvents("data: multi\ndata: line\n\n").events).toEqual(["data: multi\ndata: line"]);
});

test("sseEventData accepts only data lines and comments", () => {
  expect(sseEventData("data: {\"a\":1}")).toBe("{\"a\":1}");
  expect(sseEventData("data:no-space")).toBe("no-space");
  expect(sseEventData("data: one\ndata: two")).toBe("one\ntwo");
  expect(sseEventData(": keepalive")).toBeUndefined();
  expect(sseEventData(": keepalive\ndata: [DONE]")).toBe("[DONE]");
  for (const malformed of ["event: message\ndata: x", "id: 1", "retry: 100", "data", "garbage line"]) {
    expect(() => sseEventData(malformed)).toThrow(
      expect.objectContaining({ code: "HARNESS_STREAM_MALFORMED" }),
    );
  }
});

test("parseChatCompletionChunk consumes the documented fields", () => {
  const chunk = parseChatCompletionChunk(JSON.stringify({
    id: "cmpl_1",
    object: "chat.completion.chunk",
    created: 1,
    model: "grok-4",
    system_fingerprint: "fp",
    choices: [{ index: 0, delta: { role: "assistant", content: "Hi", reasoning_content: "x" } }],
  }));
  expect(chunk).toEqual({ completionRef: "cmpl_1", modelRef: "grok-4", contentDelta: "Hi" });

  const finish = parseChatCompletionChunk(JSON.stringify({
    id: "cmpl_1",
    object: "chat.completion.chunk",
    model: "grok-4",
    choices: [{ index: 0, delta: { content: null, tool_calls: null }, finish_reason: "stop" }],
    usage: null,
  }));
  expect(finish).toEqual({
    completionRef: "cmpl_1",
    modelRef: "grok-4",
    contentDelta: "",
    finishReason: "stop",
  });

  const usage = parseChatCompletionChunk(JSON.stringify({
    id: "cmpl_1",
    object: "chat.completion.chunk",
    model: "grok-4",
    choices: [],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 5,
      total_tokens: 15,
      prompt_tokens_details: { text_tokens: 10, cached_tokens: 4 },
      completion_tokens_details: { reasoning_tokens: 2 },
    },
  }));
  expect(usage.usage).toEqual({
    promptTokenCount: 10n,
    completionTokenCount: 5n,
    totalTokenCount: 15n,
    cachedPromptTokenCount: 4n,
  });
  const noDetails = parseChatCompletionChunk(JSON.stringify({
    id: "cmpl_1",
    object: "chat.completion.chunk",
    model: "grok-4",
    choices: [],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }));
  expect(noDetails.usage).toEqual({
    promptTokenCount: 1n,
    completionTokenCount: 1n,
    totalTokenCount: 2n,
  });
});

test("parseChatCompletionChunk fails closed on every rejected shape", () => {
  const base = {
    id: "cmpl_1",
    object: "chat.completion.chunk",
    model: "grok-4",
    choices: [{ index: 0, delta: { content: "x" } }],
  };
  const cases: Array<[string, string]> = [
    ["not json", "HARNESS_CHUNK_MALFORMED"],
    ["[]", "HARNESS_CHUNK_MALFORMED"],
    [JSON.stringify({ ...base, object: "chat.completion" }), "HARNESS_CHUNK_MALFORMED"],
    [JSON.stringify({ ...base, id: "" }), "HARNESS_CHUNK_MALFORMED"],
    [JSON.stringify({ ...base, model: undefined }), "HARNESS_CHUNK_MALFORMED"],
    [JSON.stringify({ ...base, choices: {} }), "HARNESS_CHUNK_MALFORMED"],
    [JSON.stringify({ ...base, choices: [base.choices[0], base.choices[0]] }), "HARNESS_MULTIPLE_CHOICES"],
    [JSON.stringify({ ...base, choices: [{ index: 1, delta: {} }] }), "HARNESS_CHUNK_MALFORMED"],
    [JSON.stringify({ ...base, choices: [{ index: 0 }] }), "HARNESS_CHUNK_MALFORMED"],
    [JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "tool" } }] }), "HARNESS_CHUNK_MALFORMED"],
    [JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: 1 } }] }), "HARNESS_CHUNK_MALFORMED"],
    [JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "" }] }), "HARNESS_CHUNK_MALFORMED"],
    [
      JSON.stringify({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ id: "call_1" }] } }] }),
      "HARNESS_TOOL_CALLS_UNSUPPORTED",
    ],
    [JSON.stringify({ ...base, choices: [{ index: 0, delta: { tool_calls: {} } }] }), "HARNESS_TOOL_CALLS_UNSUPPORTED"],
    [JSON.stringify({ ...base, usage: [] }), "HARNESS_USAGE_INVALID"],
    [JSON.stringify({ ...base, usage: { prompt_tokens: -1, completion_tokens: 1, total_tokens: 1 } }), "HARNESS_USAGE_INVALID"],
    [JSON.stringify({ ...base, usage: { prompt_tokens: 1.5, completion_tokens: 1, total_tokens: 3 } }), "HARNESS_USAGE_INVALID"],
    [JSON.stringify({ ...base, usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 3 } }), "HARNESS_USAGE_INVALID"],
    [JSON.stringify({ ...base, usage: { prompt_tokens: 2, completion_tokens: 0, total_tokens: 2, prompt_tokens_details: { cached_tokens: 3 } } }), "HARNESS_USAGE_INVALID"],
  ];
  for (const [data, code] of cases) {
    expect(() => parseChatCompletionChunk(data)).toThrow(expect.objectContaining({ code }));
  }
});
