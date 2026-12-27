import { expect, test } from "bun:test";
import { nativeClaudeProfileLayout } from "./native-claude-profile-layout.ts";
import { sanitizeLayout } from "./codex-enrollment-validation.ts";
import { bindEnrollmentProvider } from "./harness-enrollment-provider.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";

test("Claude HELLO layout preserves unknown, clean absence, and safe partial distinctly", () => {
  const unexpected = async (): Promise<never> => { throw new Error("layout inspection must not call Worker"); };
  const policy = bindEnrollmentProvider({ harnessRef: CLAUDE_CODE_HARNESS_REF,
    worker: { begin: unexpected, cancel: unexpected, poll: unexpected, probeAccount: unexpected } });
  for (const observation of [undefined, { state: 0, reason: 0 }, { state: 1, reason: 1 },
    { state: 4, reason: 1 }, { state: 3, reason: 0 }, { state: 3, reason: 6 }, { state: 9, reason: 0 }]) {
    const layout = sanitizeLayout(nativeClaudeProfileLayout(observation));
    expect(layout).toEqual({ state: "unknown" });
    expect(policy.canBeginWithLayout(layout)).toBe(false);
  }
  const absent = sanitizeLayout(nativeClaudeProfileLayout({ state: 1, reason: 0 }));
  expect(absent).toEqual({ state: "absent" });
  expect(policy.canBeginWithLayout(absent)).toBe(true);
  const partial = sanitizeLayout(nativeClaudeProfileLayout({ state: 2, reason: 0 }));
  expect(partial).toEqual({ state: "partial" });
  expect(policy.canBeginWithLayout(partial)).toBe(false);
  expect(nativeClaudeProfileLayout({ state: 3, reason: 3 })).toEqual({ state: "unsafe", reason: "symlink" });
  expect(nativeClaudeProfileLayout({ state: 4, reason: 0 })).toEqual({ state: "ready" });
});
