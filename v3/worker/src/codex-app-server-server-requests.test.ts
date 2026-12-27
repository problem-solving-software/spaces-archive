import { describe, expect, test } from "bun:test";
import { classifyCodexServerRequest } from "./codex-app-server-server-requests.ts";

const base = { threadId: "thread", turnId: "turn", itemId: "item", startedAtMs: 1 };

describe("Codex server request dispatcher", () => {
  test.each([
    ["item/commandExecution/requestApproval", { ...base, command: "echo hi" }],
    ["item/fileChange/requestApproval", base],
    ["item/permissions/requestApproval", { ...base, cwd: "/workspace", permissions: {} }],
    ["item/tool/requestUserInput", { ...base, isBlocking: true, questions: [] }],
    ["mcpServer/elicitation/request", { serverName: "fixture", threadId: "thread", mode: "form", message: "Choose", requestedSchema: { type: "object", properties: {} } }],
  ])("classifies %s", (method, params) => {
    const result = classifyCodexServerRequest({ kind: "server-request", id: 7, method, params });
    expect(result.kind).not.toBe("unsupported");
    expect(result.kind).not.toBe("invalid");
  });

  test("rejects unsupported methods with the exact request id", () => {
    expect(classifyCodexServerRequest({ kind: "server-request", id: "opaque", method: "item/tool/call", params: {} }))
      .toEqual({ kind: "unsupported", id: "opaque" });
  });

  test("rejects malformed supported params before mapping", () => {
    expect(classifyCodexServerRequest({ kind: "server-request", id: 9, method: "item/commandExecution/requestApproval", params: { ...base, startedAtMs: "bad" } }))
      .toEqual({ kind: "invalid", id: 9 });
  });
});
