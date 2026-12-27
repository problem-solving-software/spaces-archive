import { expect, test } from "bun:test";
import { HealthState } from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import { createNativeIntelligenceHealthProvider } from "./native-intelligence-health.ts";

test("native Intelligence health performs a fresh availability probe", async () => {
  let calls = 0;
  const provider = createNativeIntelligenceHealthProvider({
    hostedIntelligence: {},
    intelligenceBridge: { availability: async () => { calls += 1; return "AVAILABLE"; } },
  });
  expect(provider.configuredSubsystems).toContain("host.intelligence");
  expect(await provider.snapshot()).toContainEqual({
    subsystemRef: "host.intelligence", state: HealthState.HEALTHY,
  });
  expect(calls).toBe(1);
});

test("native Intelligence health projects provider unavailability", async () => {
  const provider = createNativeIntelligenceHealthProvider({
    hostedIntelligence: {},
    intelligenceBridge: { availability: async () => "PROVIDER_UNAVAILABLE" },
  });
  expect(await provider.snapshot()).toContainEqual({
    subsystemRef: "host.intelligence", state: HealthState.UNAVAILABLE,
    diagnosticRef: "intelligence.provider_unavailable",
  });
});

test("partial Intelligence configuration remains configured and fails closed", async () => {
  const provider = createNativeIntelligenceHealthProvider({ hostedIntelligence: {} });
  expect(provider.configuredSubsystems).toContain("host.intelligence");
  await expect(provider.snapshot()).rejects.toThrow("Intelligence health probe is unavailable");
});

test("wholly unconfigured Intelligence is omitted", async () => {
  const provider = createNativeIntelligenceHealthProvider({});
  expect(provider.configuredSubsystems).not.toContain("host.intelligence");
  expect(await provider.snapshot()).toEqual([
    { subsystemRef: "host.store", state: HealthState.HEALTHY },
    { subsystemRef: "host.transport", state: HealthState.HEALTHY },
  ]);
});

for (const [availability, diagnosticRef] of [
  ["DEVICE_NOT_ELIGIBLE", "intelligence.device_not_eligible"],
  ["NOT_ENABLED", "intelligence.not_enabled"],
  ["MODEL_NOT_READY", "intelligence.model_not_ready"],
] as const) {
  test(`native Intelligence preserves ${availability} reason`, async () => {
    const provider = createNativeIntelligenceHealthProvider({
      hostedIntelligence: {}, intelligenceBridge: { availability: async () => availability },
    });
    expect(await provider.snapshot()).toContainEqual({
      subsystemRef: "host.intelligence", state: HealthState.UNAVAILABLE, diagnosticRef,
    });
  });
}
