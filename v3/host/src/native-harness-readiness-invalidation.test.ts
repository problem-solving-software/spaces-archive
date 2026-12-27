import { expect, test } from "bun:test";
import { NativeHarnessReadinessOwner } from "./native-harness-readiness.ts";
import { claudeCodeModelCatalogue } from "../../shared/ts/provider-model-catalogue.ts";

test("same-source invalidation fences pending account and activation completions", () => {
  const source = { providerStateRef: "spaces.provider-state.codex.default.v1", hostRuntimeEpoch: 1, nativeBridgeEpoch: 1, profileInvalidationEpoch: 1,
    sealSha256: new Uint8Array(32) };
  const owner = new NativeHarnessReadinessOwner(source);
  const stale = owner.key;
  owner.invalidate();
  expect(owner.recordAccountTruth(stale, true, claudeCodeModelCatalogue())).toBe(false);
  expect(owner.recordActivation(stale, true)).toBe(false);
  expect(owner.modelCatalogue.models).toEqual([]);
  const current = owner.key;
  expect(owner.recordAccountTruth(current, true, claudeCodeModelCatalogue())).toBe(true);
  owner.invalidate();
  expect(owner.recordActivation(current, true)).toBe(false);
  expect(owner.readyForExecution(owner.key)).toBe(false);
  const fresh = owner.key;
  expect(owner.recordAccountTruth(fresh, true, claudeCodeModelCatalogue())).toBe(true);
  expect(owner.recordActivation(fresh, true)).toBe(true);
  expect(owner.readyForExecution(source)).toBe(true);
});
