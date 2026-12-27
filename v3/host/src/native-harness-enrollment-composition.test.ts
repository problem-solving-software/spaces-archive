import { describe, expect, test } from "bun:test";
import { NativeHarnessEnrollmentComposition } from "./native-harness-enrollment-composition.ts";
import { NativeHarnessReadinessOwner } from "./native-harness-readiness.ts";
import { NativeHarnessReadinessSourceOwner } from "./native-harness-readiness-source.ts";

describe("native Harness enrollment composition", () => {
  test("recovers before probing account truth and advertises only complete runtime", async () => {
    const events: string[] = [];
    const composition = new NativeHarnessEnrollmentComposition({
      installationTrusted: true,
      layout: { state: "ready" },
      recover: async () => { events.push("recover"); return 2; },
      probeAccount: async () => { events.push("probe"); return { accountPresent: true }; },
      revalidateActivation: () => { events.push("activation"); return true; },
    });

    await composition.start();
    expect(events).toEqual(["recover", "probe", "activation"]);
    expect(composition.offerProfileHarness).toBe(true);
    expect(composition.executionReady).toBe(true);
  });

  test("omits the offer when recovery or installation is incomplete", async () => {
    const failedRecovery = new NativeHarnessEnrollmentComposition({
      installationTrusted: true,
      layout: { state: "ready" },
      recover: async () => { throw new Error("recovery failed"); },
      probeAccount: async () => ({ accountPresent: true }),
      revalidateActivation: () => true,
    });
    await expect(failedRecovery.start()).rejects.toThrow("recovery failed");
    expect(failedRecovery.offerProfileHarness).toBe(false);

    const incomplete = new NativeHarnessEnrollmentComposition({
      installationTrusted: false,
      layout: { state: "ready" },
      recover: async () => 0,
      probeAccount: async () => ({ accountPresent: false }),
      revalidateActivation: () => true,
    });
    await incomplete.start();
    expect(incomplete.offerProfileHarness).toBe(true);
    expect(incomplete.executionReady).toBe(false);
  });

  test("offers the recovered descriptor while account, activation, or layout is unavailable", async () => {
    for (const input of [
      { layout: { state: "unsafe" as const, reason: "mode" as const }, accountPresent: true, activation: true },
      { layout: { state: "ready" as const }, accountPresent: false, activation: true },
      { layout: { state: "ready" as const }, accountPresent: true, activation: false },
    ]) {
      const composition = new NativeHarnessEnrollmentComposition({
        installationTrusted: true,
        layout: input.layout,
        recover: async () => 0,
        probeAccount: async () => ({ accountPresent: input.accountPresent }),
        revalidateActivation: () => input.activation,
        readiness: new NativeHarnessReadinessOwner({
          providerStateRef: "spaces.provider-state.codex.default.v1", hostRuntimeEpoch: 1,
          nativeBridgeEpoch: 1,
          profileInvalidationEpoch: 1,
          sealSha256: new Uint8Array(32),
        }),
      });
      await composition.start();
      expect(composition.offerProfileHarness).toBe(true);
      expect(composition.executionReady).toBe(input.accountPresent && input.activation && input.layout.state === "ready");
    }
  });

  test("readiness rejects stale keys and every explicit invalidation", () => {
    const key = { providerStateRef: "spaces.provider-state.codex.default.v1", hostRuntimeEpoch: 1, nativeBridgeEpoch: 1, profileInvalidationEpoch: 1, sealSha256: new Uint8Array(32) };
    const readiness = new NativeHarnessReadinessOwner(key);
    expect(readiness.recordAccountTruth(key, true)).toBe(true);
    expect(readiness.recordActivation(key, true)).toBe(true);
    expect(readiness.readyForExecution(key)).toBe(true);
    for (const field of ["hostRuntimeEpoch", "nativeBridgeEpoch", "profileInvalidationEpoch"] as const) {
      const stale = { ...key, [field]: key[field] + 1 };
      expect(readiness.readyForExecution(stale)).toBe(false);
      readiness.updateKey(stale);
      expect(readiness.readyForExecution(stale)).toBe(false);
      expect(readiness.recordAccountTruth(readiness.key, true)).toBe(true);
      expect(readiness.recordActivation(readiness.key, true)).toBe(true);
      expect(readiness.readyForExecution(stale)).toBe(true);
    }
    const changedSeal = { ...key, sealSha256: Uint8Array.from([1, ...new Uint8Array(31)]) };
    readiness.updateKey(changedSeal);
    expect(readiness.readyForExecution(changedSeal)).toBe(false);
  });

  test("discards account truth when the readiness key changes during the probe", async () => {
    const key = { providerStateRef: "spaces.provider-state.codex.default.v1", hostRuntimeEpoch: 1, nativeBridgeEpoch: 1, profileInvalidationEpoch: 1, sealSha256: new Uint8Array(32) };
    const readiness = new NativeHarnessReadinessOwner(key);
    let activationChecks = 0;
    const composition = new NativeHarnessEnrollmentComposition({
      installationTrusted: true,
      layout: { state: "ready" },
      recover: async () => 0,
      probeAccount: async () => {
        readiness.updateKey({ ...key, nativeBridgeEpoch: 2 });
        return { accountPresent: true };
      },
      revalidateActivation: () => { activationChecks += 1; return true; },
      readiness,
    });

    await composition.start();
    expect(composition.offerProfileHarness).toBe(true);
    expect(composition.executionReady).toBe(false);
    expect(activationChecks).toBe(0);
  });

  test("production invalidation advances the source epoch and rejects the old key", () => {
    const source = new NativeHarnessReadinessSourceOwner({
      providerStateRef: "spaces.provider-state.codex.default.v1", hostRuntimeEpoch: 1, nativeBridgeEpoch: 1, profileInvalidationEpoch: 1, sealSha256: new Uint8Array(32),
    });
    const oldKey = source.currentKey();
    source.invalidateProfile();
    expect(source.currentKey().profileInvalidationEpoch).toBe(2);
    expect(source.currentKey().profileInvalidationEpoch).not.toBe(oldKey.profileInvalidationEpoch);
  });
});
