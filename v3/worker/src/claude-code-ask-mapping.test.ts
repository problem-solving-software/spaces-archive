import { describe, expect, test } from "bun:test";
import { AskKind, AskState } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  mapAskResolutionToClaudeCodeResponse, mapClaudeCodeRequestToAskIntent,
} from "./claude-code-ask-mapping.ts";

const tool = {
  kind: "toolPermission" as const, requestId: "request-1", toolName: "Bash",
  toolUseId: "tool-1", input: { command: "curl -H 'Authorization: Bearer secret-token' /private/a" },
  blockedPath: "/private/a", permissionSuggestions: [],
};
const question = {
  kind: "userQuestion" as const, requestId: "question-1", toolName: "AskUserQuestion",
  toolUseId: "tool-question", permissionSuggestions: [], input: {}, questions: [{
    question: "Which release channel should be used?", header: "Channel", multiSelect: false,
    options: [
      { label: "Stable", description: "Use the stable channel." },
      { label: "Preview", description: "Use the preview channel." },
    ],
  }],
};

describe("Claude Code Ask mapping", () => {
  test("maps tool permission to a bounded redacted approval", () => {
    const mapped = mapClaudeCodeRequestToAskIntent(tool);
    expect(mapped.intent.kind).toBe(AskKind.APPROVAL);
    expect(mapped.intent.prompt).toContain("Bash");
    expect(mapped.intent.body).toContain("/private/a");
    expect(mapped.intent.body).not.toContain("secret-token");
    expect(mapped.idempotencyKey).toBe("claude-code-ask:request-1");
  });

  test("maps AskUserQuestion options and returns updatedInput without remembered permissions", () => {
    const mapped = mapClaudeCodeRequestToAskIntent(question);
    expect(mapped.intent.kind).toBe(AskKind.QUESTION);
    expect(mapped.intent.options.map((option) => option.label)).toEqual(["Stable", "Preview"]);
    const response = mapAskResolutionToClaudeCodeResponse(question, {
      state: AskState.ANSWERED, selectedOptionKey: "question-0-option-0",
    });
    expect(response).toEqual({
      behavior: "allow",
      updatedInput: {
        questions: question.questions,
        answers: { "Which release channel should be used?": "Stable" },
      },
    });
    expect(response).not.toHaveProperty("updatedPermissions");
  });

  test("maps denial and expiry to provider-native deny", () => {
    expect(mapAskResolutionToClaudeCodeResponse(tool, {
      state: AskState.ANSWERED, selectedOptionKey: "deny",
    })).toEqual({ behavior: "deny", message: "Permission denied by Spaces" });
    expect(mapAskResolutionToClaudeCodeResponse(tool, { state: AskState.EXPIRED }))
      .toEqual({ behavior: "deny", message: "Permission request expired" });
  });

  test("rejects question shapes the single-answer Ask contract cannot represent", () => {
    expect(() => mapClaudeCodeRequestToAskIntent({
      ...question,
      questions: [question.questions[0]!, { ...question.questions[0]!, question: "Second?" }],
    })).toThrow("CLAUDE_CODE_QUESTION_SET_UNSUPPORTED");
    expect(() => mapClaudeCodeRequestToAskIntent({
      ...question,
      questions: [{ ...question.questions[0]!, multiSelect: true }],
    })).toThrow("CLAUDE_CODE_QUESTION_SET_UNSUPPORTED");
  });
});
