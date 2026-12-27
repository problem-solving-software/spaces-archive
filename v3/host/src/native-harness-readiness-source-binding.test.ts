import { expect, test } from "bun:test";
import { NativeHarnessReadinessSourceOwner } from "./native-harness-readiness-source.ts";
import { NativeHarnessReadinessOwner } from "./native-harness-readiness.ts";

const managed = {
  providerStateRef: "spaces.provider-state.codex.default.v1",
  hostRuntimeEpoch: 1, nativeBridgeEpoch: 1, profileInvalidationEpoch: 1,
  sealSha256: new Uint8Array(32),
};

test("account-source change withdraws readiness and rejects old source completions", () => {
  const owner = new NativeHarnessReadinessOwner(managed);
  const old = owner.key;
  expect(owner.recordAccountTruth(old, true, { models: [], modelCatalogueErrorRef: "provider.models_unavailable" })).toBe(true);
  expect(owner.recordActivation(old, true)).toBe(true);
  owner.updateKey({ ...managed, providerStateRef: "spaces.provider-state.codex.local-user.v1" });
  expect(owner.accountPresent).toBe(false);
  expect(owner.modelCatalogue).toEqual({ models: [] });
  expect(owner.readyForExecution(owner.key)).toBe(false);
  expect(owner.recordAccountTruth(old, true)).toBe(false);
  expect(owner.recordActivation(old, true)).toBe(false);
  expect(owner.recordAccountTruth(owner.key, true)).toBe(true);
  expect(owner.recordActivation(owner.key, true)).toBe(true);
  expect(owner.readyForExecution(old)).toBe(false);
});

test("missing or unknown account sources cannot construct readiness", () => {
  for (const providerStateRef of [undefined, "", "spaces.provider-state.other.local-user.v1"]) {
    expect(() => new NativeHarnessReadinessOwner({ ...managed, providerStateRef } as never)).toThrow();
  }
});

test("readiness owners refuse cross-provider source rebinding", () => {
  const owner = new NativeHarnessReadinessOwner(managed);
  expect(() => owner.updateKey({ ...managed, providerStateRef: "spaces.provider-state.claude-code.local-user.v1" })).toThrow();
  expect(owner.key.providerStateRef).toBe(managed.providerStateRef);
});

test("readiness source validates updates before publishing them", () => {
  expect(() => new NativeHarnessReadinessSourceOwner({ ...managed, providerStateRef: "unknown" })).toThrow();
  const source = new NativeHarnessReadinessSourceOwner(managed);
  let updates = 0;
  source.subscribe(() => { updates += 1; });
  for (const providerStateRef of ["unknown", "spaces.provider-state.claude-code.default.v1"]) {
    expect(() => source.update({ ...managed, providerStateRef })).toThrow();
  }
  expect(updates).toBe(0);
  expect(source.currentKey().providerStateRef).toBe(managed.providerStateRef);
});

test("account-source preference changes invalidate the readiness source", () => {
  let selector = managed.providerStateRef;
  let listener: ((selector: string) => void) | undefined;
  const preference = {
    read: () => selector,
    subscribe: (next: (selector: string) => void) => {
      listener = next;
      return () => { listener = undefined; };
    },
  };
  const source = new NativeHarnessReadinessSourceOwner(managed, preference);
  expect(source.currentKey().providerStateRef).toBe(managed.providerStateRef);
  selector = "spaces.provider-state.codex.local-user.v1";
  listener?.(selector);
  expect(source.currentKey().providerStateRef).toBe(selector);
});
