import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { anyUnpack } from "@bufbuild/protobuf/wkt";
import {
  GetHealthRequestSchema, GetHealthResponseSchema, HealthState,
  HostedProviderConfiguration as Configuration, HostedProviderReadiness as Readiness,
  HostedProviderInventorySchema, HostedProviderStatusSchema,
} from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import { authenticate, fixture, request, uid } from "./host-router-helpers.ts";
import { createNativeIntelligenceHealthProvider } from "./native-intelligence-health.ts";
import { nativeHostedProviderInventory, validatedHostedProviderInventory } from "./hosted-provider-inventory.ts";

test("native inventory includes absent bindings without claiming readiness for configured agents", () => {
  const inventory = nativeHostedProviderInventory({ hostedClaudeCode: {} }, []);
  expect(inventory.providers.map(row => [row.harnessRef, row.configuration, row.readiness])).toEqual([
    ["anthropic.claude-code", Configuration.CONFIGURED, Readiness.UNKNOWN],
    ["apple.foundation-models", Configuration.NOT_CONFIGURED, Readiness.UNKNOWN],
    ["openai.codex-app-server", Configuration.NOT_CONFIGURED, Readiness.UNKNOWN],
  ]);
  expect(validatedHostedProviderInventory(inventory)).toEqual(inventory);
});

test("authenticated inventory shares the fresh Apple probe and preserves subsystem aggregate", async () => {
  const values = fixture();
  let calls = 0;
  Object.assign(values.configuration, { healthProvider: createNativeIntelligenceHealthProvider({
    hostedCodex: {}, hostedIntelligence: {}, intelligenceBridge: {
      availability: async () => { calls++; return "NOT_ENABLED"; },
    },
  }) });
  const connection = authenticate(values.configuration, values.pair.privateKey).connection;
  const result = await connection.dispatchRequest(request(uid("req", 1),
    "spaces.v1.HealthService.GetHealth", GetHealthRequestSchema, create(GetHealthRequestSchema)),
    new AbortController().signal);
  if (result.response.result.case !== "payload") throw new Error("Expected health response");
  const response = anyUnpack(result.response.result.value, GetHealthResponseSchema)!;
  expect(calls).toBe(1);
  expect(response.state).toBe(HealthState.DEGRADED);
  const rows = response.hostedProviderInventory!.providers;
  expect(rows[0]?.configuration).toBe(Configuration.NOT_CONFIGURED);
  expect(rows[1]?.readiness).toBe(Readiness.UNAVAILABLE);
  expect(rows[1]?.diagnosticRef).toBe("intelligence.not_enabled");
  expect(rows[2]?.configuration).toBe(Configuration.CONFIGURED);
  expect(rows[2]?.readiness).toBe(Readiness.UNKNOWN);
});

test("inventory rejects duplicates, malformed refs, ambiguous states and reflected diagnostics", () => {
  const valid = create(HostedProviderStatusSchema, {
    harnessRef: "openai.codex-app-server", configuration: Configuration.CONFIGURED, readiness: Readiness.UNKNOWN,
  });
  for (const providers of [
    [valid, valid], Array.from({ length: 33 }, () => valid),
    [{ ...valid, harnessRef: "private\npath" }], [{ ...valid, harnessRef: "" }],
    [{ ...valid, configuration: Configuration.UNSPECIFIED }],
    [{ ...valid, readiness: Readiness.UNSPECIFIED }],
    [{ ...valid, configuration: Configuration.NOT_CONFIGURED, readiness: Readiness.READY }],
    [{ ...valid, diagnosticRef: "private.credential" }],
    [{ ...valid, readiness: Readiness.UNAVAILABLE, diagnosticRef: "intelligence.not_enabled" }],
  ]) {
    expect(() => validatedHostedProviderInventory(create(HostedProviderInventorySchema, { providers }))).toThrow();
  }
});

test("an invalid inventory fails the authenticated health response without exposing provider text", async () => {
  const values = fixture();
  const provider = createNativeIntelligenceHealthProvider({});
  Object.assign(values.configuration, { healthProvider: {
    ...provider,
    hostedProviderInventory: () => create(HostedProviderInventorySchema, { providers: [
      create(HostedProviderStatusSchema, { harnessRef: "private credential" }),
    ] }),
  } });
  const connection = authenticate(values.configuration, values.pair.privateKey).connection;
  const result = await connection.dispatchRequest(request(uid("req", 1),
    "spaces.v1.HealthService.GetHealth", GetHealthRequestSchema, create(GetHealthRequestSchema)),
    new AbortController().signal);
  if (result.response.result.case !== "error") throw new Error("Expected refusal");
  expect(result.response.result.value.message).toBe("Host health snapshot is unavailable");
});


test("Codex inventory reads live admission evidence without upgrading absent bindings", () => {
  let readiness = Readiness.UNAVAILABLE;
  let calls = 0;
  const bindings = { hostedCodex: {}, codexReadiness: () => { calls++; return readiness; } };
  const provider = createNativeIntelligenceHealthProvider(bindings);
  for (const next of [Readiness.UNAVAILABLE, Readiness.READY, Readiness.UNKNOWN]) {
    readiness = next;
    const row = provider.hostedProviderInventory!([]).providers[2]!;
    expect(row.configuration).toBe(Configuration.CONFIGURED);
    expect(row.readiness).toBe(next);
    expect(row.diagnosticRef).toBeUndefined();
  }
  expect(calls).toBe(3);
  const absent = nativeHostedProviderInventory({ codexReadiness: bindings.codexReadiness }, []);
  expect(absent.providers[2]!.readiness).toBe(Readiness.UNKNOWN);
  expect(calls).toBe(3);
});

test("Claude inventory reads only its independent readiness callback", () => {
  let readiness = Readiness.UNKNOWN;
  let calls = 0;
  const bindings = {
    hostedClaudeCode: {},
    claudeCodeReadiness: () => { calls++; return readiness; },
  };
  const provider = createNativeIntelligenceHealthProvider(bindings);
  for (const next of [Readiness.UNKNOWN, Readiness.READY, Readiness.UNAVAILABLE]) {
    readiness = next;
    const row = provider.hostedProviderInventory!([]).providers[0]!;
    expect(row.configuration).toBe(Configuration.CONFIGURED);
    expect(row.readiness).toBe(next);
  }
  expect(calls).toBe(3);
  const absent = nativeHostedProviderInventory({ claudeCodeReadiness: bindings.claudeCodeReadiness }, []);
  expect(absent.providers[0]!.configuration).toBe(Configuration.NOT_CONFIGURED);
  expect(absent.providers[0]!.readiness).toBe(Readiness.UNKNOWN);
  expect(calls).toBe(3);
});
