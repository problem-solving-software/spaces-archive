import { expect, test } from "bun:test";
import { anyUnpack } from "@bufbuild/protobuf/wkt";
import { create } from "@bufbuild/protobuf";
import { GetHealthRequestSchema, GetHealthResponseSchema, HealthState } from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { hcxGetHealth } from "./hrouter-conn.ts";
import { authenticate, fixture, request, uid } from "./host-router-helpers.ts";

import { createNativeIntelligenceHealthProvider } from "./native-intelligence-health.ts";
import type { HostHealthReading } from "./host-router.ts";

const healthRequest = (sequence = 1) => request(
  uid("req", sequence),
  "spaces.v1.HealthService.GetHealth",
  GetHealthRequestSchema,
  create(GetHealthRequestSchema),
);

const context = (snapshot: () => unknown) => ({
  configuration: {
    healthProvider: {
      configuredSubsystems: ["host.store" as const, "host.transport" as const],
      snapshot,
    },
    clock: () => new Date("2026-09-05T00:00:00.000Z"),
  },
} as never);

test("health awaits an asynchronous current snapshot", async () => {
  const routed = await hcxGetHealth(context(async () => [
    { subsystemRef: "host.store", state: HealthState.HEALTHY },
    { subsystemRef: "host.transport", state: HealthState.HEALTHY },
  ]), healthRequest());
  if (routed.response.result.case !== "payload") throw new Error("expected payload");
  const response = anyUnpack(routed.response.result.value, GetHealthResponseSchema);
  expect(response?.state).toBe(HealthState.HEALTHY);
});

test("health sanitizes a rejected asynchronous snapshot", async () => {
  const routed = await hcxGetHealth(context(async () => {
    throw new Error("private XPC details");
  }), healthRequest());
  if (routed.response.result.case !== "error") throw new Error("expected error");
  expect(routed.response.result.value.code).toBe(ErrorCode.INTERNAL);
  expect(routed.response.result.value.message).toBe("Host health snapshot is unavailable");
});

test("synchronous router callers receive an error for an asynchronous provider", () => {
  const values = fixture();
  Object.assign(values.configuration, { healthProvider: {
    configuredSubsystems: ["host.store", "host.transport"],
    snapshot: async () => [],
  } });
  const connection = authenticate(values.configuration, values.pair.privateKey).connection;
  const routed = connection.handleRequest(healthRequest());
  if (routed.response.result.case !== "error") throw new Error("expected error");
  expect(routed.response.result.value.message).toBe("Host health snapshot is unavailable");
});

test("transport dispatch awaits an asynchronous health provider", async () => {
  const values = fixture();
  Object.assign(values.configuration, { healthProvider: {
    configuredSubsystems: ["host.store", "host.transport"],
    snapshot: async () => [
      { subsystemRef: "host.store", state: HealthState.HEALTHY },
      { subsystemRef: "host.transport", state: HealthState.HEALTHY },
    ],
  } });
  const connection = authenticate(values.configuration, values.pair.privateKey).connection;
  const routed = await connection.dispatchRequest(healthRequest(), new AbortController().signal);
  if (routed.response.result.case !== "payload") throw new Error("expected payload");
  const response = anyUnpack(routed.response.result.value, GetHealthResponseSchema);
  expect(response?.state).toBe(HealthState.HEALTHY);
});

test("authenticated health preserves native FM reasons and degraded aggregate", async () => {
  for (const [availability, diagnosticRef] of [
    ["DEVICE_NOT_ELIGIBLE", "intelligence.device_not_eligible"],
    ["NOT_ENABLED", "intelligence.not_enabled"],
    ["MODEL_NOT_READY", "intelligence.model_not_ready"],
  ] as const) {
    const values = fixture();
    Object.assign(values.configuration, { healthProvider: createNativeIntelligenceHealthProvider({
      hostedIntelligence: {}, intelligenceBridge: { availability: async () => availability },
    }) });
    const connection = authenticate(values.configuration, values.pair.privateKey).connection;
    const routed = await connection.dispatchRequest(healthRequest(), new AbortController().signal);
    if (routed.response.result.case !== "payload") throw new Error("expected health payload");
    const response = anyUnpack(routed.response.result.value, GetHealthResponseSchema);
    expect(response?.state).toBe(HealthState.DEGRADED);
    const intelligence = response?.subsystems.find(row => row.subsystemRef === "host.intelligence");
    expect(intelligence?.state).toBe(HealthState.UNAVAILABLE);
    expect(intelligence?.diagnosticRef).toBe(diagnosticRef);
  }
});

test("authenticated health distinguishes optional pairing readiness from ordinary transport", async () => {
  let pairing: HostHealthReading | undefined;
  const values = fixture();
  Object.assign(values.configuration, { healthProvider: createNativeIntelligenceHealthProvider({
    pairingHealth: () => pairing,
  }) });
  const connection = authenticate(values.configuration, values.pair.privateKey).connection;
  let sequence = 1;
  for (const status of [undefined, HealthState.HEALTHY, HealthState.UNAVAILABLE] as const) {
    pairing = status === undefined ? undefined : { subsystemRef: "host.pairing", state: status,
      ...(status === HealthState.UNAVAILABLE ? { diagnosticRef: "pairing.listener_unavailable" as const } : {}) };
    const routed = await connection.dispatchRequest(healthRequest(sequence++), new AbortController().signal);
    if (routed.response.result.case !== "payload") throw new Error("expected health payload");
    const response = anyUnpack(routed.response.result.value, GetHealthResponseSchema)!;
    expect(response.state).toBe(status === HealthState.UNAVAILABLE ? HealthState.DEGRADED : HealthState.HEALTHY);
    expect(response.subsystems.map(row => row.subsystemRef)).toEqual(status === undefined
      ? ["host.store", "host.transport"] : ["host.store", "host.transport", "host.pairing"]);
    expect(response.subsystems.find(row => row.subsystemRef === "host.transport")?.state).toBe(HealthState.HEALTHY);
    expect(response.subsystems.find(row => row.subsystemRef === "host.pairing")?.state).toBe(status);
  }
});
