import { expect, test } from "bun:test";
import {
  CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF,
  CLAUDE_CODE_LOCAL_ACCOUNT_ENVIRONMENT_KEY_REFS,
  isClaudeCodeLocalAccountSelector,
  selectClaudeCodeAccountProbePurpose,
} from "./claude-code-local-account-selector.ts";
import {
  CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
  INSTALLED_CLAUDE_CODE_ENVIRONMENT_KEY_REFS,
} from "../../shared/ts/installed-claude-code-profile.ts";

// Exact source selection must never substitute another account for an invalid request.
test("only the exact Claude local-user selector selects the local account purpose", () => {
  expect(CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF)
    .toBe("spaces.provider-state.claude-code.local-user.v1");
  expect(isClaudeCodeLocalAccountSelector(CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF)).toBe(true);
  expect(selectClaudeCodeAccountProbePurpose(CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF))
    .toBe("local-user");
});

test("Codex and malformed selectors are rejected without account fallback", () => {
  const refused = [
    "spaces.provider-state.codex.local-user.v1",
    "spaces.provider-state.codex.default.v1",
    "spaces.provider-state.claude-code.local-user.v2",
    "spaces.provider-state.claude-code.local-user.v1 ",
    " spaces.provider-state.claude-code.local-user.v1",
    "spaces.provider-state.claude-code.local-user.v1/",
    "spaces.provider-state.claude-code.local-user.v1\n",
    "SPACES.PROVIDER-STATE.CLAUDE-CODE.LOCAL-USER.V1",
    "/Users/example/.claude",
    "../.claude",
    "~/.claude",
    "",
  ];
  for (const selector of refused) {
    expect(isClaudeCodeLocalAccountSelector(selector)).toBe(false);
    expect(selectClaudeCodeAccountProbePurpose(selector)).toBeUndefined();
  }
});

test("non-string and prototype-borrowed selectors never select the local branch", () => {
  for (const selector of [undefined, null, 0, 1, true, {}, [],
    { toString: () => CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF },
    new String(CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF)] as readonly unknown[]) {
    expect(isClaudeCodeLocalAccountSelector(selector)).toBe(false);
    expect(selectClaudeCodeAccountProbePurpose(selector)).toBeUndefined();
  }
});

// The environment shape is the whole point of the new purpose: HOME and USER present, and
// CLAUDE_CONFIG_DIR absent so the CLI keeps its default keychain namespace.
test("the local account environment keys carry USER and omit CLAUDE_CONFIG_DIR", () => {
  expect([...CLAUDE_CODE_LOCAL_ACCOUNT_ENVIRONMENT_KEY_REFS])
    .toEqual(["HOME", "LANG", "NO_COLOR", "PATH", "TMPDIR", "USER"]);
  expect(CLAUDE_CODE_LOCAL_ACCOUNT_ENVIRONMENT_KEY_REFS).not.toContain("CLAUDE_CONFIG_DIR");
  // The managed key list is unchanged and still carries CLAUDE_CONFIG_DIR.
  expect([...INSTALLED_CLAUDE_CODE_ENVIRONMENT_KEY_REFS])
    .toEqual(["CLAUDE_CONFIG_DIR", "HOME", "LANG", "NO_COLOR", "PATH", "TMPDIR"]);
  expect(Object.isFrozen(CLAUDE_CODE_LOCAL_ACCOUNT_ENVIRONMENT_KEY_REFS)).toBe(true);
});

test("the exact managed Claude selector retains the managed purpose", () => {
  expect(selectClaudeCodeAccountProbePurpose(CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF)).toBe("managed");
});
