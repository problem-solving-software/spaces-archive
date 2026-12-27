import { ModelDescriptorSchema } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type { ProviderModelCatalogue } from "../../shared/ts/provider-model-catalogue.ts";
import { createNativeHarnessAdmission } from "./native-harness-admission.ts";
import { afterEach, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HarnessState } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  BeginHarnessAuthenticationRequestSchema,
  ListHarnessesRequestSchema,
  ProbeHarnessRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/harness_service_pb.ts";
import { CODEX_HARNESS_REF } from "../../shared/ts/codex-enrollment-state.ts";
import { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { NativeHarnessEnrollmentRuntime } from "./native-harness-enrollment-composition.ts";
import type { NativeHostEnrollmentBridge } from "./native-host-enrollment-bridge.ts";
import { NativeHarnessReadinessSourceOwner } from "./native-harness-readiness-source.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const owner = {
  principalUid: "prn_0198f100-0000-7000-8000-000000000001",
  sessionUid: "ses_0198f100-0000-7000-8000-000000000002",
} as const;

class BridgeFixture {
  probeCount = 0;
  accountPresent = true;
  accountDisplayName: string | undefined = "Local Account";
  modelCatalogue: ProviderModelCatalogue = { models: [] };
  probeFailure: Error | undefined;
  probeBarrier: Promise<void> | undefined;
  onProbeStart: (() => void) | undefined;
  terminal = false;

  async probeAccount() {
    this.probeCount += 1;
    this.onProbeStart?.();
    await this.probeBarrier;
    if (this.probeFailure !== undefined) throw this.probeFailure;
    return {
      accountPresent: this.accountPresent,
      modelCatalogue: this.modelCatalogue,
      ...(this.accountPresent && this.accountDisplayName !== undefined ? { accountDisplayName: this.accountDisplayName } : {}),
    };
  }

  async begin() {
    return { authenticationRef: "worker-enrollment", state: "WAITING_FOR_USER" as const,
      authorizationUrl: "https://auth.openai.com/authorize", expiresAt: 600_100 };
  }
  async cancel() { throw new Error("not exercised"); }
  async poll(request: { generation: number; authenticationRef: string }) {
    return { generation: request.generation, authenticationRef: request.authenticationRef,
      state: this.terminal ? "COMPLETED" as const : "WAITING_FOR_USER" as const,
      reaped: this.terminal, accountPresent: this.terminal };
  }
  async consumePresence() {}
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

function fixture(
  revalidateActivation: () => boolean | Promise<boolean>,
  availability: {
    readonly installationTrusted: boolean;
    readonly layout: { readonly state: "ready" } | { readonly state: "unsafe"; readonly reason: "mode" };
  } = { installationTrusted: true, layout: { state: "ready" } },
) {
  const root = mkdtempSync(join(tmpdir(), "spaces-native-readiness-"));
  roots.push(root);
  const path = join(root, "ledger.sqlite");
  new DurableSpaceLedgerRepository(path).close();
  const store = new DurableHarnessEnrollmentStore(path);
  const bridge = new BridgeFixture();
  const source = new NativeHarnessReadinessSourceOwner({
    providerStateRef: "spaces.provider-state.codex.default.v1", hostRuntimeEpoch: 1,
    nativeBridgeEpoch: 1,
    profileInvalidationEpoch: 1,
    sealSha256: new Uint8Array(32).fill(7),
  });
  const runtime = new NativeHarnessEnrollmentRuntime({
    store,
    bridge: bridge as unknown as NativeHostEnrollmentBridge,
    hostUid: "hst_0198f100-0000-7000-8000-000000000003",
    ownerPrincipalUid: owner.principalUid,
    sealSha256: new Uint8Array(32).fill(7),
    installationTrusted: availability.installationTrusted,
    layout: availability.layout,
    now: () => 100,
    readinessSource: source,
    authorization: {
      evaluateBegin: () => ({ grant: "allow", governingGrantUid: "grt_0198f100000070008000000000000004" }),
      evaluateExecute: () => ({ grant: "deny" }),
      evaluateCancel: () => ({ grant: "deny" }),
    },
    revalidateActivation,
  });
  return { bridge, runtime, source, store };
}

const probeRequest = create(ProbeHarnessRequestSchema, { harnessRef: CODEX_HARNESS_REF });
const listRequest = create(ListHarnessesRequestSchema, { limit: 10 });

test("completed unlabeled Codex enrollment retains account when activation returns false", async () => {
  const { bridge, runtime, source, store } = fixture(() => false);
  try {
    await runtime.service.recover();
    await runtime.service.beginHarnessAuthentication(create(BeginHarnessAuthenticationRequestSchema, {
      harnessRef: CODEX_HARNESS_REF, modeRef: "auth.host_login", idempotencyKey: "blocked-completion",
    }), owner);
    bridge.terminal = true;
    const completed = await runtime.service.probeHarness(probeRequest, owner);
    expect(completed.harness?.state).toBe(HarnessState.DEGRADED);
    expect(completed.harness?.accountDisplayName).toBeUndefined();
    expect(completed.harness?.error?.message).toContain("Account is signed in");
    expect(runtime.executionReady).toBe(false);
    expect(runtime.service.listHarnesses(listRequest, owner).harnesses[0]?.state).toBe(HarnessState.DEGRADED);
    source.invalidateProfile();
    expect(runtime.service.listHarnesses(listRequest, owner).harnesses[0]?.state).toBe(HarnessState.NEEDS_AUTH);
  } finally { runtime.stop(); store.close(); }
});

test("completed enrollment cannot retain account after source invalidation during activation", async () => {
  const activation = deferred<boolean>();
  const started = deferred<void>();
  const { bridge, runtime, source, store } = fixture(() => { started.resolve(); return activation.promise; });
  try {
    await runtime.service.recover();
    await runtime.service.beginHarnessAuthentication(create(BeginHarnessAuthenticationRequestSchema, {
      harnessRef: CODEX_HARNESS_REF, modeRef: "auth.host_login", idempotencyKey: "stale-completion",
    }), owner);
    bridge.terminal = true;
    const completing = runtime.service.probeHarness(probeRequest, owner);
    await started.promise;
    source.invalidateProfile();
    activation.resolve(false);
    const completed = await completing;
    expect(completed.harness?.state).toBe(HarnessState.NEEDS_AUTH);
    expect(runtime.executionReady).toBe(false);
    expect(runtime.service.listHarnesses(listRequest, owner).harnesses[0]?.state).toBe(HarnessState.NEEDS_AUTH);
  } finally { runtime.stop(); store.close(); }
});

test("activation exception during completed enrollment withdraws account truth", async () => {
  const { bridge, runtime, store } = fixture(() => { throw new Error("activation unavailable"); });
  try {
    await runtime.service.recover();
    await runtime.service.beginHarnessAuthentication(create(BeginHarnessAuthenticationRequestSchema, {
      harnessRef: CODEX_HARNESS_REF, modeRef: "auth.host_login", idempotencyKey: "throwing-completion",
    }), owner);
    bridge.terminal = true;
    await expect(runtime.service.probeHarness(probeRequest, owner)).rejects.toThrow();
    expect(runtime.executionReady).toBe(false);
    expect(runtime.service.listHarnesses(listRequest, owner).harnesses[0]?.error?.message ?? "")
      .not.toContain("Account is signed in");
  } finally { runtime.stop(); store.close(); }
});

test("fresh unlabeled account with blocked activation does not request another login", async () => {
  const { bridge, runtime, source, store } = fixture(() => false);
  bridge.accountDisplayName = undefined;
  try {
    await runtime.service.recover();
    const probed = await runtime.service.probeHarness(probeRequest, owner);
    expect(probed.harness?.state).toBe(HarnessState.DEGRADED);
    expect(probed.harness?.accountDisplayName).toBeUndefined();
    expect(probed.harness?.error?.message).toContain("Account is signed in");
    expect(runtime.service.listHarnesses(listRequest, owner).harnesses[0]?.state).toBe(HarnessState.DEGRADED);
    expect(runtime.executionReady).toBe(false);
    source.invalidateProfile();
    expect(runtime.service.listHarnesses(listRequest, owner).harnesses[0]?.state).toBe(HarnessState.NEEDS_AUTH);
  } finally { runtime.stop(); store.close(); }
});

test("public Probe revalidates activation and arms the shared execution and List truth", async () => {
  let activationChecks = 0;
  const { runtime, store } = fixture(() => { activationChecks += 1; return true; });
  await runtime.service.recover();

  const probed = await runtime.service.probeHarness(probeRequest, owner);
  const listed = runtime.service.listHarnesses(listRequest, owner);

  expect(probed.harness?.state).toBe(HarnessState.READY);
  expect(listed.harnesses[0]?.state).toBe(HarnessState.READY);
  expect(runtime.executionReady).toBe(true);
  expect(activationChecks).toBe(1);
  runtime.stop();
  store.close();
});

test("public account truth cannot arm execution through an unavailable installation or profile", async () => {
  for (const availability of [
    { installationTrusted: false, layout: { state: "ready" as const } },
    { installationTrusted: true, layout: { state: "unsafe" as const, reason: "mode" as const } },
  ]) {
    const { runtime, store } = fixture(() => true, availability);
    await runtime.service.recover();
    await runtime.service.probeHarness(probeRequest, owner);

    expect(runtime.executionReady).toBe(false);
    runtime.stop();
    store.close();
  }
});

test("a fresh absent public Probe clears execution and List truth", async () => {
  let activationChecks = 0;
  const { bridge, runtime, store } = fixture(() => { activationChecks += 1; return true; });
  await runtime.service.recover();
  await runtime.service.probeHarness(probeRequest, owner);
  expect(runtime.executionReady).toBe(true);

  runtime.service.invalidateProbeTruth();
  bridge.accountPresent = false;
  const probed = await runtime.service.probeHarness(probeRequest, owner);

  expect(bridge.probeCount).toBe(2);
  expect(probed.harness?.state).toBe(HarnessState.NEEDS_AUTH);
  expect(runtime.service.listHarnesses(listRequest, owner).harnesses[0]?.state)
    .toBe(HarnessState.NEEDS_AUTH);
  expect(runtime.executionReady).toBe(false);
  expect(activationChecks).toBe(1);
  runtime.stop();
  store.close();
});

test("a failed public Probe clears previously armed execution and List truth", async () => {
  const { bridge, runtime, store } = fixture(() => true);
  await runtime.service.recover();
  await runtime.service.probeHarness(probeRequest, owner);
  runtime.service.invalidateProbeTruth();
  bridge.probeFailure = new Error("op22 unavailable");

  await expect(runtime.service.probeHarness(probeRequest, owner)).rejects.toMatchObject({
    code: "UNAVAILABLE",
  });
  expect(runtime.executionReady).toBe(false);
  expect(runtime.service.listHarnesses(listRequest, owner).harnesses[0]?.state)
    .toBe(HarnessState.NEEDS_AUTH);
  runtime.stop();
  store.close();
});

test("a fresh public Probe can re-arm after a complete readiness-key change", async () => {
  const { bridge, runtime, source, store } = fixture(() => true);
  await runtime.service.recover();
  await runtime.service.probeHarness(probeRequest, owner);
  source.invalidateProfile();
  expect(runtime.executionReady).toBe(false);

  const response = await runtime.service.probeHarness(probeRequest, owner);

  expect(bridge.probeCount).toBe(2);
  expect(response.harness?.state).toBe(HarnessState.READY);
  expect(runtime.executionReady).toBe(true);
  runtime.stop();
  store.close();
});

test("a key change while public op22 is awaiting discards account truth before op19", async () => {
  const probe = deferred<void>();
  const probeStarted = deferred<void>();
  let activationChecks = 0;
  const { bridge, runtime, source, store } = fixture(() => { activationChecks += 1; return true; });
  bridge.probeBarrier = probe.promise;
  bridge.onProbeStart = () => { probeStarted.resolve(); };
  await runtime.service.recover();

  const probing = runtime.service.probeHarness(probeRequest, owner);
  await probeStarted.promise;
  source.invalidateProfile();
  probe.resolve();
  const response = await probing;

  expect(response.harness?.state).toBe(HarnessState.NEEDS_AUTH);
  expect(runtime.executionReady).toBe(false);
  expect(activationChecks).toBe(0);
  runtime.stop();
  store.close();
});

test("a key change during read-only op19 revalidation discards stale readiness", async () => {
  const activation = deferred<boolean>();
  const activationStarted = deferred<void>();
  const { runtime, source, store } = fixture(() => {
    activationStarted.resolve();
    return activation.promise;
  });
  await runtime.service.recover();

  const probing = runtime.service.probeHarness(probeRequest, owner);
  await activationStarted.promise;
  source.invalidateProfile();
  activation.resolve(true);
  const response = await probing;

  expect(response.harness?.state).toBe(HarnessState.NEEDS_AUTH);
  expect(runtime.executionReady).toBe(false);
  expect(runtime.service.listHarnesses(listRequest, owner).harnesses[0]?.state)
    .toBe(HarnessState.NEEDS_AUTH);
  runtime.stop();
  store.close();
});


test("dispatch admission constructed before startup follows probe readiness and invalidation", async () => {
  const { runtime, source, store } = fixture(() => true);
  let preparations = 0;
  const admission = createNativeHarnessAdmission({
    codexReady: () => runtime.executionReady,
    codexAgentUid: "agt_codex",
    resolveTargetAgentUid: () => "agt_codex",
    prepareCodex: () => { preparations++; return { agentSession: { harnessRef: CODEX_HARNESS_REF } } as never; },
  });
  const work = { targetTurn: { participantUid: "prt_codex" } } as never;
  try {
    expect(admission(work)).toBeUndefined();
    expect(preparations).toBe(0);
    await runtime.start();
    expect(admission(work)?.agentSession.harnessRef).toBe(CODEX_HARNESS_REF);
    expect(preparations).toBe(1);
    source.invalidateProfile();
    expect(admission(work)).toBeUndefined();
    expect(preparations).toBe(1);
  } finally { runtime.stop(); store.close(); }
});

test("execution readiness wakes on startup and public reprobe edges only", async () => {
  const { runtime, source, store } = fixture(() => true);
  let notifications = 0;
  const unsubscribe = runtime.observeExecutionReady(() => { notifications += 1; });
  try {
    await runtime.start();
    expect(runtime.executionReady).toBe(true);
    expect(notifications).toBe(1);

    runtime.service.invalidateProbeTruth();
    await runtime.service.probeHarness(probeRequest, owner);
    expect(notifications).toBe(1);

    source.invalidateProfile();
    await runtime.service.probeHarness(probeRequest, owner);
    expect(runtime.executionReady).toBe(true);
    expect(notifications).toBe(2);

    unsubscribe();
    source.invalidateProfile();
    await runtime.service.probeHarness(probeRequest, owner);
    expect(runtime.executionReady).toBe(true);
    expect(notifications).toBe(2);
  } finally { runtime.stop(); store.close(); }
});


test("one volatile catalogue drives public model choices and dispatch admission", async () => {
  const { bridge, runtime, source, store } = fixture(() => true);
  bridge.modelCatalogue = { models: [create(ModelDescriptorSchema, {
    providerRef: "openai", modelRef: "test-model", displayName: "Test model",
  })] };
  await runtime.service.recover();
  const probed = await runtime.service.probeHarness(probeRequest, owner);
  expect(probed.harness?.models.map(model => model.modelRef)).toEqual(["test-model"]);
  expect(runtime.service.supportsModel(CODEX_HARNESS_REF, "test-model")).toBe(true);
  expect(runtime.service.supportsModel("anthropic.claude-code", "test-model")).toBe(false);
  source.invalidateProfile();
  expect(runtime.service.supportsModel(CODEX_HARNESS_REF, "test-model")).toBe(false);
  expect(runtime.service.listHarnesses(listRequest, owner).harnesses[0]?.models).toEqual([]);
  bridge.modelCatalogue = { models: [], modelCatalogueErrorRef: "provider.models_unavailable" };
  const failedList = await runtime.service.probeHarness(probeRequest, owner);
  expect(failedList.harness?.state).toBe(HarnessState.READY);
  expect(failedList.harness?.models).toEqual([]);
  expect(failedList.harness?.error?.message).toContain("Model list unavailable");
  runtime.stop(); store.close();
});
