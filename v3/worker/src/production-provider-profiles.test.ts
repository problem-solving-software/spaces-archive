import { expect, test } from "bun:test";
import { WorkerRuntimeError } from "./production-runtime.ts";
import {
  claudeCodeProviderProfileRef, nativeProviderProfileRef,
} from "./production-provider-profiles.ts";
import {
  CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF,
  CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/installed-claude-code-profile.ts";

const valid = {
  SPACES_CLAUDE_CODE_PROVIDER_STATE_REF: CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
  SPACES_CLAUDE_CODE_PROVIDER_HOME: "/fixture/claude",
  SPACES_CLAUDE_CODE_PROVIDER_TMPDIR: "/fixture/tmp",
};

test("Claude provider profile has the same absent/valid/invalid/fatal matrix as Codex", () => {
  expect(claudeCodeProviderProfileRef({})).toBeUndefined();
  expect(claudeCodeProviderProfileRef(valid)).toMatchObject({ providerHome: "/fixture/claude" });
  for (const key of Object.keys(valid)) {
    const value = { ...valid };
    delete value[key as keyof typeof value];
    expect(() => claudeCodeProviderProfileRef(value)).toThrow(WorkerRuntimeError);
  }
  for (const [key, value] of Object.entries({
    SPACES_CLAUDE_CODE_PROVIDER_STATE_REF: "wrong",
    SPACES_CLAUDE_CODE_PROVIDER_HOME: "relative",
    SPACES_CLAUDE_CODE_PROVIDER_TMPDIR: "relative",
    SPACES_CLAUDE_CODE_EXECUTABLE: "/fixture/claude",
  })) {
    expect(() => claudeCodeProviderProfileRef({ ...valid, [key]: value })).toThrow(WorkerRuntimeError);
  }
  expect(nativeProviderProfileRef({})).toBeUndefined();
});

test("the local account source reaches the status-probe lane only, never execution", () => {
  const local = { ...valid, SPACES_CLAUDE_CODE_PROVIDER_STATE_REF: CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF };
  // The ordinary execution runtime resolves with the default: the local source is refused there,
  // so it can neither start a hosted turn nor be advertised through nativeProviderStateRefs.
  expect(() => claudeCodeProviderProfileRef(local)).toThrow(WorkerRuntimeError);
  expect(() => claudeCodeProviderProfileRef(local, false)).toThrow(WorkerRuntimeError);
  // The probe lane admits it, and reports the exact source without changing either path.
  expect(claudeCodeProviderProfileRef(local, true)).toMatchObject({
    stateRef: CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF,
    providerHome: "/fixture/claude", temporaryDirectory: "/fixture/tmp",
  });
  // Widening the admitted source never widens which selectors are accepted beyond the two.
  for (const stateRef of ["spaces.provider-state.codex.local-user.v1", "wrong", ""]) {
    expect(() => claudeCodeProviderProfileRef(
      { ...valid, SPACES_CLAUDE_CODE_PROVIDER_STATE_REF: stateRef }, true)).toThrow(WorkerRuntimeError);
  }
});

test("Codex local-user source is an executable profile with unchanged native paths", () => {
  const local = {
    SPACES_CODEX_PROVIDER_STATE_REF: "spaces.provider-state.codex.local-user.v1",
    SPACES_CODEX_PROVIDER_HOME: "/Users/example",
    SPACES_CODEX_PROVIDER_TMPDIR: "/fixture/spaces/tmp",
  };
  expect(nativeProviderProfileRef(local)).toMatchObject({
    stateRef: "spaces.provider-state.codex.local-user.v1",
    providerHome: "/Users/example",
    temporaryDirectory: "/fixture/spaces/tmp",
  });
});
