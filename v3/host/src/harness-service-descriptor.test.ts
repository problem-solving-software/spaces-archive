import { expect, test } from "bun:test";
import { HarnessState } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { projectHarnessDescriptor } from "./harness-service-descriptor.ts";

test("effective expiry preserves milliseconds in the generated Timestamp", () => {
  const descriptor = projectHarnessDescriptor({
    harnessRef: "openai.codex-app-server",
    displayName: "ChatGPT Codex",
    state: "AUTHENTICATING",
    featureRefs: ["auth.host_login"],
    authenticationRef: "ref",
    effectiveExpiresAt: 1_750_000_000_123,
  });
  expect(descriptor.state).toBe(HarnessState.AUTHENTICATING);
  expect(descriptor.effectiveExpiresAt?.seconds).toBe(1_750_000_000n);
  expect(descriptor.effectiveExpiresAt?.nanos).toBe(123_000_000);
});

test("provider descriptors retain their own adapter version and readiness", () => {
  const common = { state: "NEEDS_AUTH", featureRefs: ["auth.host_login"] } as const;
  const codex = projectHarnessDescriptor({ ...common,
    harnessRef: "openai.codex-app-server", displayName: "ChatGPT Codex" });
  const claude = projectHarnessDescriptor({ ...common,
    harnessRef: "anthropic.claude-code", displayName: "Claude Code" });
  expect(codex.versionRef).toBe("codex.app-server/1");
  expect(claude.versionRef).toBe("claude-code.cli/1");
  expect(claude.harnessRef).toBe("anthropic.claude-code");
  expect(claude.state).toBe(codex.state);
});

test("confirmed account without a label stays degraded when execution is unavailable", () => {
  const value = { harnessRef: "openai.codex-app-server", displayName: "ChatGPT Codex",
    state: "NEEDS_AUTH", featureRefs: ["auth.host_login"] } as const;
  const descriptor = projectHarnessDescriptor(value, () => false, undefined, () => true);
  expect(descriptor.state).toBe(HarnessState.DEGRADED);
  expect(descriptor.accountDisplayName).toBeUndefined();
  expect(descriptor.error?.message).toBe("Account is signed in. Provider execution is currently unavailable. Refresh to try again.");
  expect(descriptor.models).toEqual([]);
  expect(projectHarnessDescriptor(value, () => false, undefined, () => false).state)
    .toBe(HarnessState.NEEDS_AUTH);
});
