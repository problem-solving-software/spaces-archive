import { describe, expect, test } from "bun:test";
import {
  ClaudeCodeObservationError,
  parseClaudeCodeObservation,
} from "./claude-code-observation.ts";

const hook = (extra: Record<string, unknown> = {}) => JSON.stringify({
  session_id: "claude-session-1",
  cwd: "/private/workspace",
  transcript_path: "/private/transcript.jsonl",
  ...extra,
});

describe("Claude Code hook observation normalization", () => {
  test("projects supported lifecycle hooks without retaining provider fields", () => {
    const result = parseClaudeCodeObservation(hook({ hook_event_name: "SessionStart", source: "resume" }));
    expect(result).toEqual({ providerSessionRef: "claude-session-1", event: "session_started" });
    expect(Object.keys(result!)).toEqual(["providerSessionRef", "event"]);
  });

  test("normalizes prompt, permission, stop, and end events", () => {
    expect(parseClaudeCodeObservation(hook({ hook_event_name: "UserPromptSubmit", prompt: "secret" })))
      .toEqual({ providerSessionRef: "claude-session-1", event: "input_submitted" });
    expect(parseClaudeCodeObservation(hook({ hook_event_name: "PermissionRequest", tool_name: "Bash" })))
      .toEqual({ providerSessionRef: "claude-session-1", event: "permission_requested" });
    expect(parseClaudeCodeObservation(hook({ hook_event_name: "Stop", last_assistant_message: "secret" })))
      .toEqual({ providerSessionRef: "claude-session-1", event: "response_stopped" });
    expect(parseClaudeCodeObservation(hook({ hook_event_name: "SessionEnd", reason: "other" })))
      .toEqual({ providerSessionRef: "claude-session-1", event: "session_ended" });
  });

  test("only recognizes the two documented notification types", () => {
    expect(parseClaudeCodeObservation(hook({ hook_event_name: "Notification", notification_type: "permission_prompt" })))
      .toEqual({ providerSessionRef: "claude-session-1", event: "permission_requested" });
    expect(parseClaudeCodeObservation(hook({ hook_event_name: "Notification", notification_type: "idle_prompt" })))
      .toEqual({ providerSessionRef: "claude-session-1", event: "idle_prompt" });
    expect(parseClaudeCodeObservation(hook({ hook_event_name: "Notification", notification_type: "auth_success" })))
      .toBeUndefined();
    expect(parseClaudeCodeObservation(JSON.stringify({ hook_event_name: "Notification", notification_type: "future_type", secret: "do-not-retain" })))
      .toBeUndefined();
  });

  test("ignores unknown event kinds before validating their payload", () => {
    expect(parseClaudeCodeObservation(JSON.stringify({ hook_event_name: "FutureEvent", payload: Symbol })))
      .toBeUndefined();
  });

  test("rejects malformed supported input with fixed errors", () => {
    expect(() => parseClaudeCodeObservation("{" )).toThrowError(
      new ClaudeCodeObservationError("CLAUDE_OBSERVATION_MALFORMED"),
    );
    expect(() => parseClaudeCodeObservation(hook({ hook_event_name: "Stop", session_id: undefined }))).toThrowError(
      /CLAUDE_OBSERVATION_MALFORMED/,
    );
    expect(() => parseClaudeCodeObservation(hook({ hook_event_name: "SessionStart", session_id: "a\u007f" })))
      .toThrowError(/CLAUDE_OBSERVATION_MALFORMED/);
    expect(() => parseClaudeCodeObservation(JSON.stringify("raw-provider-secret")))
      .toThrowError(/CLAUDE_OBSERVATION_MALFORMED/);
    try {
      parseClaudeCodeObservation(JSON.stringify("raw-provider-secret"));
    } catch (error) {
      expect(String(error)).not.toContain("raw-provider-secret");
    }
  });

  test("enforces UTF-8 byte bounds, including multibyte session refs", () => {
    const valid = "🙂".repeat(256); // 1,024 UTF-8 bytes
    expect(parseClaudeCodeObservation(JSON.stringify({ session_id: valid, hook_event_name: "SessionStart" })))
      .toEqual({ providerSessionRef: valid, event: "session_started" });
    const tooLong = "🙂".repeat(257);
    expect(() => parseClaudeCodeObservation(JSON.stringify({ session_id: tooLong, hook_event_name: "SessionStart" })))
      .toThrowError(/CLAUDE_OBSERVATION_MALFORMED/);
    const base = JSON.stringify({ session_id: "s", hook_event_name: "SessionStart", padding: "" });
    const exact = JSON.stringify({ session_id: "s", hook_event_name: "SessionStart", padding: "x".repeat(65_536 - new TextEncoder().encode(base).byteLength) });
    expect(new TextEncoder().encode(exact).byteLength).toBe(65_536);
    expect(parseClaudeCodeObservation(exact)).toEqual({ providerSessionRef: "s", event: "session_started" });
    const oversized = JSON.stringify({ session_id: "s", hook_event_name: "SessionStart", padding: "x".repeat(65_537 - new TextEncoder().encode(base).byteLength) });
    expect(new TextEncoder().encode(oversized).byteLength).toBe(65_537);
    expect(() => parseClaudeCodeObservation(oversized)).toThrowError(/CLAUDE_OBSERVATION_TOO_LARGE/);
  });

});

// The native one-shot helper consumes the same synthetic corpus.
const sharedCases = await Bun.file(new URL("./fixtures/claude-observation-cases.json", import.meta.url)).json() as Array<{
  name: string; input?: unknown; rawInput?: string; repeatInput?: { text: string; count: number }; output: unknown;
}>;
describe("shared native/TypeScript Claude observation corpus", () => {
  for (const fixture of sharedCases) test(fixture.name, () => {
    const input = fixture.rawInput ?? (fixture.repeatInput
      ? fixture.repeatInput.text.repeat(fixture.repeatInput.count) : JSON.stringify(fixture.input));
    let output: unknown;
    try {
      const result = parseClaudeCodeObservation(input);
      output = result ? { observation: result } : { ignored: true };
    } catch (error) {
      if (!(error instanceof ClaudeCodeObservationError)) throw error;
      output = { error: error.code === "CLAUDE_OBSERVATION_TOO_LARGE" ? "too_large" : "malformed" };
    }
    expect(output).toEqual(fixture.output);
  });
});
