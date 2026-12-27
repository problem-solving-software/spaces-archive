import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import {
  AgentProviderSessionPersistence, AgentSessionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { CODEX_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/codex-provider-profile.ts";
import { CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF } from "../../shared/ts/installed-claude-code-profile.ts";
import { validateNativeLaunchProfile } from "./native-launch-profile.ts";

const codex = () => create(AgentSessionSchema, {
  harnessRef: "openai.codex-app-server", providerRef: "openai",
  providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
  providerStateRef: CODEX_PERSISTENT_PROVIDER_STATE_REF,
});
const claude = () => create(AgentSessionSchema, {
  harnessRef: "anthropic.claude-code", providerRef: "anthropic",
  providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
  providerStateRef: CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
});
const localCodex = () => create(AgentSessionSchema, {
  harnessRef: "openai.codex-app-server", providerRef: "openai",
  providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
  providerStateRef: "spaces.provider-state.codex.local-user.v1",
});

test.each([
  ["Codex-only", { "openai.codex-app-server": CODEX_PERSISTENT_PROVIDER_STATE_REF }, codex()],
  ["Claude-only", { "anthropic.claude-code": CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF }, claude()],
  ["both Codex", { "openai.codex-app-server": CODEX_PERSISTENT_PROVIDER_STATE_REF, "anthropic.claude-code": CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF }, codex()],
  ["both Claude", { "openai.codex-app-server": CODEX_PERSISTENT_PROVIDER_STATE_REF, "anthropic.claude-code": CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF }, claude()],
] as const)("accepts %s configured state", (_name, refs, session) => {
  expect(() => validateNativeLaunchProfile(session, Object.freeze(refs))).not.toThrow();
});

test("rejects unknown harness and mismatched state ref", () => {
  const refs = Object.freeze({ "openai.codex-app-server": CODEX_PERSISTENT_PROVIDER_STATE_REF });
  expect(() => validateNativeLaunchProfile(create(AgentSessionSchema, {
    harnessRef: "unknown.harness", providerRef: "unknown", providerStateRef: "state",
    providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
  }), refs)).toThrow("NATIVE_PROVIDER_PROFILE_MISMATCH");
  expect(() => validateNativeLaunchProfile(create(AgentSessionSchema, {
    ...codex(), providerStateRef: "wrong-state",
  }), refs)).toThrow("NATIVE_PROVIDER_PROFILE_MISMATCH");
});

test("rejects a persistent native session when its selector is absent", () => {
  expect(() => validateNativeLaunchProfile(codex(), undefined)).toThrow(
    "NATIVE_PROVIDER_PROFILE_MISMATCH",
  );
  expect(() => validateNativeLaunchProfile(claude(), undefined)).toThrow(
    "NATIVE_PROVIDER_PROFILE_MISMATCH",
  );
});

test("accepts the exact configured Codex local-user selector and refuses cross-source resume", () => {
  const localRefs = Object.freeze({
    "openai.codex-app-server": "spaces.provider-state.codex.local-user.v1",
  });
  expect(() => validateNativeLaunchProfile(localCodex(), localRefs)).not.toThrow();
  expect(() => validateNativeLaunchProfile(codex(), localRefs)).toThrow(
    "NATIVE_PROVIDER_PROFILE_MISMATCH",
  );
  expect(() => validateNativeLaunchProfile(localCodex(), Object.freeze({
    "openai.codex-app-server": CODEX_PERSISTENT_PROVIDER_STATE_REF,
  }))).toThrow("NATIVE_PROVIDER_PROFILE_MISMATCH");
});
