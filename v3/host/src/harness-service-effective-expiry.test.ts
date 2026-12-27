import { expect, test } from "bun:test";
import { HarnessState } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { projectHarnessDescriptor } from "./harness-service-descriptor.ts";

const base = {
  harnessRef: "openai.codex-app-server" as const,
  displayName: "ChatGPT Codex" as const,
  featureRefs: ["auth.host_login"] as const,
  authenticationRef: "auth-ref",
  effectiveExpiresAt: 1_750_000_120_000,
};

test("field 10 is projected only for an active authorized descriptor", () => {
  const descriptor = projectHarnessDescriptor({ ...base, state: "AUTHENTICATING" });
  expect(descriptor.state).toBe(HarnessState.AUTHENTICATING);
  const expiry = descriptor.effectiveExpiresAt;
  expect(expiry).toBeDefined();
  expect(expiry?.seconds).toBe(1_750_000_120n);
  expect(expiry?.nanos).toBe(0);
});

test("field 10 is omitted from every terminal or non-active state", () => {
  for (const state of ["NEEDS_AUTH", "READY", "DEGRADED", "ERROR"] as const) {
    const descriptor = projectHarnessDescriptor({ ...base, state });
    expect(descriptor.effectiveExpiresAt).toBeUndefined();
  }
});

test("expiry is omitted when the ref is not privacy-visible", () => {
  const { authenticationRef: _, ...withoutRef } = base;
  const descriptor = projectHarnessDescriptor({ ...withoutRef, state: "AUTHENTICATING" });
  expect(descriptor.effectiveExpiresAt).toBeUndefined();
});
