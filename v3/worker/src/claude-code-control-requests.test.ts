import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { classifyClaudeCodeControlRequest } from "./claude-code-control-requests.ts";

const fixture = JSON.parse(readFileSync(
  new URL("./fixtures/claude-code-control-cases.json", import.meta.url), "utf8",
)) as { version_ref: string; initialization: { required: boolean; response: { response: { pending_permission_requests: unknown[] } } }; cases: Array<{ case_ref: string; request: unknown }> };

describe("Claude Code 2.1.236 control requests", () => {
  test("records optional initialization and pending permission redelivery", () => {
    expect(fixture.version_ref).toBe("2.1.236");
    expect(fixture.initialization.required).toBe(false);
    expect(fixture.initialization.response.response.pending_permission_requests).toHaveLength(1);
  });

  test("classifies the recorded tool and AskUserQuestion requests", () => {
    expect(classifyClaudeCodeControlRequest(fixture.cases[0]!.request)).toMatchObject({
      kind: "toolPermission", requestId: "permission-fixture", toolName: "Bash",
      toolUseId: "toolu_fixture",
    });
    expect(classifyClaudeCodeControlRequest(fixture.cases[1]!.request)).toMatchObject({
      kind: "userQuestion", requestId: "question-fixture", toolName: "AskUserQuestion",
      questions: [{ question: "Which release channel should be used?", multiSelect: false }],
    });
  });

  test.each([
    [{ type: "control_request", request_id: "r", request: { subtype: "future" } }, "unsupported"],
    [{ type: "control_request", request_id: "r", request: { subtype: "can_use_tool", tool_name: "Bash", input: {} } }, "invalid"],
    [{ type: "control_request", request_id: "", request: { subtype: "can_use_tool", tool_name: "Bash", input: {}, tool_use_id: "t" } }, "invalid"],
  ])("fails closed on unsupported or malformed requests", (input, kind) => {
    expect(classifyClaudeCodeControlRequest(input)).toMatchObject({ kind });
  });
});
