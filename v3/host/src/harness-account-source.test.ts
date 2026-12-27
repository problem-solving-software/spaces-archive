import { expect, test } from "bun:test";
import {
  CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF,
  CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/installed-claude-code-profile.ts";
import {
  CODEX_LOCAL_USER_ACCOUNT_SOURCE,
  CODEX_MANAGED_ACCOUNT_SOURCE,
  DurableHostAccountSourcePreference,
} from "./durable-host-account-source-preference.ts";
import { projectHarnessDescriptor } from "./harness-service-descriptor.ts";

test("account source preferences accept the closed Codex and Claude selector sets", () => {
  expect(DurableHostAccountSourcePreference.allowedSelectors("openai")).toEqual([
    CODEX_MANAGED_ACCOUNT_SOURCE, CODEX_LOCAL_USER_ACCOUNT_SOURCE,
  ]);
  expect(DurableHostAccountSourcePreference.allowedSelectors("anthropic")).toEqual([
    CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF, CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF,
  ]);
});

test("descriptor projects the selected source without ambient account state", () => {
  const base = {
    harnessRef: "openai.codex-app-server" as const, displayName: "ChatGPT Codex" as const, featureRefs: ["auth.host_login"] as const,
    state: "READY" as const,
  };
  expect(projectHarnessDescriptor(base, () => true, { models: [] }, undefined, () => CODEX_LOCAL_USER_ACCOUNT_SOURCE).accountSourceRef)
    .toBe(CODEX_LOCAL_USER_ACCOUNT_SOURCE);
  expect(projectHarnessDescriptor({ ...base, harnessRef: "anthropic.claude-code", displayName: "Claude Code" as const, featureRefs: ["auth.host_login"] as const }, () => true, { models: [] }, undefined,
    () => CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF).accountSourceRef)
    .toBe(CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF);
});
