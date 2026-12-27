import { create, toBinary } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import { WorkerHarnessAccountProbeResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { NativeClaudeCodeAccountRuntime } from "./native-claude-code-account-runtime.ts";
import { decodeClaudeCodeAccountProbeRequestBody } from "./native-host-bridge-claude-code-enrollment-protocol.ts";
import { NativeHarnessReadinessSourceOwner } from "./native-harness-readiness-source.ts";
import { NativeHostBridgeOperation } from "./native-host-bridge-protocol.ts";
import type { NativeHostEnrollmentTransport } from "./native-host-enrollment-bridge.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

function response(accountPresent: boolean): Uint8Array {
  return toBinary(WorkerHarnessAccountProbeResponseSchema, create(
    WorkerHarnessAccountProbeResponseSchema,
    accountPresent ? { accountPresent, accountDisplayName: "Claude" } : { accountPresent },
  ), { writeUnknownFields: false });
}

function fixture(options: {
  request?: () => Promise<Uint8Array>;
  custody?: () => boolean;
  activation?: () => boolean | Promise<boolean>;
  providerStateRef?: string;
} = {}) {
  const source = new NativeHarnessReadinessSourceOwner({
    providerStateRef: options.providerStateRef ?? "spaces.provider-state.claude-code.default.v1",
    hostRuntimeEpoch: 1, nativeBridgeEpoch: 2, profileInvalidationEpoch: 3,
    sealSha256: new Uint8Array(32).fill(7),
  });
  let allocations = 0;
  const calls: Array<{ operation: NativeHostBridgeOperation; body: Uint8Array }> = [];
  const transport: NativeHostEnrollmentTransport = {
    requestAsync: async (operation, body) => {
      calls.push({ operation, body });
      return options.request ? options.request() : response(true);
    },
    controlRequest: async () => new Uint8Array(),
  };
  const runtime = new NativeClaudeCodeAccountRuntime({
    bridge: transport,
    store: { allocateTransientGeneration: () => { allocations += 1; return 41 + allocations; } },
    readinessSource: source,
    hasGenerationCustody: options.custody ?? (() => false),
    revalidateActivation: options.activation ?? (() => true),
  });
  return { runtime, source, calls, get allocations() { return allocations; } };
}

test("coalesces concurrent Claude refresh and records canonical request/readiness", async () => {
  const gate = deferred<Uint8Array>();
  let activationChecks = 0;
  const values = fixture({ request: () => gate.promise, activation: () => { activationChecks += 1; return true; } });
  let wakes = 0;
  const removeWake = values.runtime.observeExecutionReady(() => { wakes += 1; });
  const first = values.runtime.refresh();
  const second = values.runtime.refresh();
  expect(first).toBe(second);
  await Promise.resolve();
  expect(values.allocations).toBe(1);
  expect(values.calls).toHaveLength(1);
  expect(values.calls[0]?.operation).toBe(NativeHostBridgeOperation.WORKER_PROBE_CLAUDE_CODE_ACCOUNT);
  const request = decodeClaudeCodeAccountProbeRequestBody(values.calls[0]!.body);
  expect(request.generation).toBe(42n);
  expect([...request.sealSha256]).toEqual(Array(32).fill(7));
  gate.resolve(response(true));
  await expect(first).resolves.toEqual({ state: "observed", accountPresent: true, executionReady: true });
  expect(activationChecks).toBe(1);
  expect(values.runtime.executionReady).toBe(true);
  expect(wakes).toBe(1);
  removeWake();
});

test("absent Claude account does not run activation or arm readiness", async () => {
  let activationChecks = 0;
  const values = fixture({ request: async () => response(false), activation: () => { activationChecks += 1; return true; } });
  await expect(values.runtime.refresh()).resolves.toEqual({ state: "observed", accountPresent: false, executionReady: false });
  expect(activationChecks).toBe(0);
  expect(values.runtime.executionReady).toBe(false);
});

test("activation false or throwing maps to unavailable and leaves readiness false", async () => {
  const unavailable = fixture({ activation: () => false });
  await expect(unavailable.runtime.refresh()).resolves.toEqual({ state: "observed", accountPresent: true, executionReady: false });
  expect(unavailable.runtime.executionReady).toBe(false);
  expect(unavailable.runtime.accountPresent).toBe(true);
  unavailable.source.invalidateProfile();
  expect(unavailable.runtime.accountPresent).toBe(false);
  const throwing = fixture({ activation: () => { throw new Error("not ready"); } });
  await expect(throwing.runtime.refresh()).resolves.toEqual({ state: "unavailable" });
  expect(throwing.runtime.executionReady).toBe(false);
  expect(throwing.runtime.accountPresent).toBe(false);
});

test("malformed bridge response releases the refresh slot for retry", async () => {
  let malformed = true;
  const values = fixture({ request: async () => malformed ? new Uint8Array([0xff]) : response(true) });
  await expect(values.runtime.refresh()).resolves.toEqual({ state: "unavailable" });
  malformed = false;
  await expect(values.runtime.refresh()).resolves.toMatchObject({ state: "observed", accountPresent: true });
  expect(values.allocations).toBe(2);
});

test("existing generation custody returns busy without allocating or calling bridge", async () => {
  const values = fixture({ custody: () => true });
  await expect(values.runtime.refresh()).resolves.toEqual({ state: "busy" });
  expect(values.allocations).toBe(0);
  expect(values.calls).toHaveLength(0);
});

test("invalidation during delayed probe cannot restore readiness", async () => {
  const gate = deferred<Uint8Array>();
  const values = fixture({ request: () => gate.promise });
  let wakes = 0;
  const remove = values.runtime.observeExecutionReady(() => { wakes += 1; });
  const pending = values.runtime.refresh();
  await Promise.resolve();
  values.source.invalidateProfile();
  gate.resolve(response(true));
  await expect(pending).resolves.toEqual({ state: "unavailable" });
  expect(values.runtime.executionReady).toBe(false);
  remove();
  expect(wakes).toBe(0);
});

test("explicit refresh after invalidation waits for stale work, then coalesces one fresh probe", async () => {
  const oldProbe = deferred<Uint8Array>();
  const newProbe = deferred<Uint8Array>();
  let requests = 0;
  const values = fixture({ request: () => {
    requests += 1;
    return requests === 1 ? oldProbe.promise : newProbe.promise;
  } });
  const oldResult = values.runtime.refresh();
  await Promise.resolve();
  values.source.invalidateProfile();
  const freshOne = values.runtime.refresh();
  const freshTwo = values.runtime.refresh();
  expect(values.allocations).toBe(1);
  expect(values.calls).toHaveLength(1);
  oldProbe.resolve(response(true));
  await expect(oldResult).resolves.toEqual({ state: "unavailable" });
  await Promise.resolve();
  await Promise.resolve();
  expect(values.allocations).toBe(2);
  expect(values.calls).toHaveLength(2);
  newProbe.resolve(response(true));
  await expect(freshOne).resolves.toMatchObject({ state: "observed", accountPresent: true });
  await expect(freshTwo).resolves.toMatchObject({ state: "observed", accountPresent: true });
});

test("source invalidation during delayed activation refuses stale readiness", async () => {
  const activation = deferred<boolean>();
  const entered = deferred<void>();
  const values = fixture({ activation: () => { entered.resolve(); return activation.promise; } });
  const pending = values.runtime.refresh();
  await Promise.resolve();
  await Promise.resolve();
  await entered.promise;
  values.source.invalidateProfile();
  activation.resolve(true);
  await expect(pending).resolves.toEqual({ state: "unavailable" });
  expect(values.runtime.executionReady).toBe(false);
});

test("stop during delayed activation prevents late readiness", async () => {
  const activation = deferred<boolean>();
  const entered = deferred<void>();
  const values = fixture({ activation: () => { entered.resolve(); return activation.promise; } });
  const pending = values.runtime.refresh();
  await Promise.resolve();
  await entered.promise;
  activation.resolve(true);
  values.runtime.stop();
  await expect(pending).resolves.toEqual({ state: "unavailable" });
  expect(values.runtime.executionReady).toBe(false);
  await expect(values.runtime.refresh()).resolves.toEqual({ state: "unavailable" });
});

test("stop during a delayed probe prevents the late response from restoring readiness", async () => {
  const probe = deferred<Uint8Array>();
  const values = fixture({ request: () => probe.promise });
  const pending = values.runtime.refresh();
  await Promise.resolve();
  values.runtime.stop();
  probe.resolve(response(true));
  await expect(pending).resolves.toEqual({ state: "unavailable" });
  expect(values.runtime.executionReady).toBe(false);
  expect(values.calls).toHaveLength(1);
});

test("repeated verified readiness does not wake dispatch again without an invalidation", async () => {
  const values = fixture();
  let wakes = 0;
  const unsubscribe = values.runtime.observeExecutionReady(() => { wakes++; });
  await values.runtime.refresh();
  await values.runtime.refresh();
  expect(wakes).toBe(1);
  values.runtime.invalidate();
  await values.runtime.refresh();
  expect(wakes).toBe(2);
  unsubscribe();
  values.runtime.stop();
});

test("service-owned verified observation shares readiness without allocating a second generation", async () => {
  const values = fixture({ custody: () => true });
  const observation = values.runtime.beginAccountObservation()!;
  expect(observation).toBeDefined();
  expect(values.runtime.beginAccountObservation()).toBeUndefined();
  await expect(values.runtime.refresh()).resolves.toEqual({ state: "busy" });
  await expect(observation.finish(true)).resolves.toEqual({
    state: "observed", accountPresent: true, executionReady: true,
  });
  expect(values.runtime.executionReady).toBe(true);
  expect(values.allocations).toBe(0);
  expect(values.calls).toHaveLength(0);
  await expect(observation.finish(true)).resolves.toEqual({ state: "unavailable" });
});

test("service observation captured before a read cannot restore readiness after same-key invalidation", async () => {
  const values = fixture();
  let wakes = 0;
  values.runtime.observeExecutionReady(() => { wakes++; });
  const stale = values.runtime.beginAccountObservation()!;
  values.runtime.invalidate();
  await expect(stale.finish(true)).resolves.toEqual({ state: "unavailable" });
  expect(values.runtime.executionReady).toBe(false);
  expect(wakes).toBe(0);
  const fresh = values.runtime.beginAccountObservation()!;
  await expect(fresh.finish(true)).resolves.toMatchObject({ executionReady: true });
  expect(wakes).toBe(1);
  stale.cancel();
  expect(values.runtime.executionReady).toBe(true);
});

test("cancellation during service activation fences the result and preserves a newer observation", async () => {
  const activation = deferred<boolean>();
  const entered = deferred<void>();
  let checks = 0;
  const values = fixture({ activation: () => {
    checks++;
    if (checks === 1) { entered.resolve(); return activation.promise; }
    return true;
  } });
  const old = values.runtime.beginAccountObservation()!;
  const result = old.finish(true);
  await entered.promise;
  old.cancel();
  const fresh = values.runtime.beginAccountObservation()!;
  await expect(fresh.finish(true)).resolves.toMatchObject({ executionReady: true });
  activation.resolve(true);
  await expect(result).resolves.toEqual({ state: "unavailable" });
  expect(values.runtime.executionReady).toBe(true);
});

test("the probe names the exact account source its readiness key is bound to", async () => {
  for (const providerStateRef of [
    "spaces.provider-state.claude-code.default.v1",
    "spaces.provider-state.claude-code.local-user.v1",
  ]) {
    const values = fixture({ providerStateRef });
    await expect(values.runtime.refresh()).resolves.toMatchObject({ state: "observed" });
    expect(decodeClaudeCodeAccountProbeRequestBody(values.calls[0]!.body).providerStateRef)
      .toBe(providerStateRef);
  }
});

test("a present local account is account truth, not execution readiness, until activation", async () => {
  // Account truth and execution readiness are independently projected: a successful probe alone
  // never marks the local source executable.
  const values = fixture({
    providerStateRef: "spaces.provider-state.claude-code.local-user.v1", activation: () => false,
  });
  await expect(values.runtime.refresh()).resolves
    .toEqual({ state: "observed", accountPresent: true, executionReady: false });
  expect(values.runtime.accountPresent).toBe(true);
  expect(values.runtime.executionReady).toBe(false);
});

test("service observation cannot overlap independent refresh or survive stop", async () => {
  const probe = deferred<Uint8Array>();
  const values = fixture({ request: () => probe.promise });
  const pending = values.runtime.refresh();
  expect(values.runtime.beginAccountObservation()).toBeUndefined();
  probe.resolve(response(false));
  await pending;
  const observation = values.runtime.beginAccountObservation()!;
  expect(observation).toBeDefined();
  values.runtime.stop();
  await expect(observation.finish(true)).resolves.toEqual({ state: "unavailable" });
  expect(values.runtime.beginAccountObservation()).toBeUndefined();
  expect(values.runtime.executionReady).toBe(false);
});
