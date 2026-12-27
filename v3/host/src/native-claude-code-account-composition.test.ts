import { create, toBinary } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkerHarnessAccountProbeResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { NativeHarnessReadinessSourceOwner } from "./native-harness-readiness-source.ts";
import { NativeHostBridgeOperation } from "./native-host-bridge-operation.ts";
import { decodeClaudeCodeAccountProbeRequestBody } from "./native-host-bridge-claude-code-enrollment-protocol.ts";
import { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import { createNativeClaudeCodeAccountComposition } from "./native-claude-code-account-composition.ts";
import { inertBridge } from "./hosted-agent-execution-runtime-helpers.ts";
import type { NativeWorkerBridge } from "./native-host-worker-relay.ts";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function response(accountPresent: boolean): Uint8Array {
  return toBinary(WorkerHarnessAccountProbeResponseSchema, create(WorkerHarnessAccountProbeResponseSchema,
    accountPresent ? { accountPresent, accountDisplayName: "Claude" } : { accountPresent }));
}

function setup(options: {
  readonly probe?: (body: Uint8Array) => Promise<Uint8Array>;
  readonly control?: (operation: NativeHostBridgeOperation, body: Uint8Array) => Promise<Uint8Array>;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "spaceskit-claude-composition-"));
  const ledgerPath = join(root, "ledger.sqlite");
  new DurableSpaceLedgerRepository(ledgerPath).close();
  const source = new NativeHarnessReadinessSourceOwner({ providerStateRef: "spaces.provider-state.claude-code.default.v1", hostRuntimeEpoch: 1, nativeBridgeEpoch: 1, profileInvalidationEpoch: 1, sealSha256: new Uint8Array(32).fill(7) });
  const listeners = new Set<(operation: NativeHostBridgeOperation) => void>();
  const bridge: NativeWorkerBridge & {
    hasWorkerGenerationCustody: boolean; requestCalls: number;
    requestAsync: (operation: NativeHostBridgeOperation, body: Uint8Array) => Promise<Uint8Array>;
    controlRequest: (operation: NativeHostBridgeOperation, body: Uint8Array) => Promise<Uint8Array>;
    observeWorkerExecutionFailure: (listener: (operation: NativeHostBridgeOperation) => void) => () => void;
    emitFailure: (operation: NativeHostBridgeOperation) => void; requestBodies: Uint8Array[];
    controlRequests: { operation: NativeHostBridgeOperation; body: Uint8Array }[];
    readonly listenerCount: number;
  } = {
    ...inertBridge(),
    hasWorkerGenerationCustody: false,
    requestCalls: 0,
    requestBodies: [] as Uint8Array[],
    controlRequests: [] as { operation: NativeHostBridgeOperation; body: Uint8Array }[],
    requestAsync: async (operation: NativeHostBridgeOperation, body: Uint8Array) => {
      bridge.requestCalls += 1;
      bridge.requestBodies.push(Uint8Array.from(body));
      expect(operation).toBe(NativeHostBridgeOperation.WORKER_PROBE_CLAUDE_CODE_ACCOUNT);
      return options.probe?.(body) ?? response(true);
    },
    controlRequest: async (operation: NativeHostBridgeOperation, body: Uint8Array) => {
      bridge.controlRequests.push({ operation, body: Uint8Array.from(body) });
      expect(operation).toBe(NativeHostBridgeOperation.WORKER_PROVE_ABSENCE);
      return options.control?.(operation, body) ?? Uint8Array.from(body);
    },
    observeWorkerExecutionFailure: (listener: (operation: NativeHostBridgeOperation) => void) => {
      listeners.add(listener); return () => { listeners.delete(listener); };
    },
    emitFailure: (operation: NativeHostBridgeOperation) => { for (const listener of listeners) listener(operation); },
    get listenerCount() { return listeners.size; },
  };
  const composition = createNativeClaudeCodeAccountComposition({
    ledgerPath, bridge, configuration: { readinessSource: source, revalidateActivation: () => true },
  });
  return { root, ledgerPath, source, bridge, composition, close: () => rmSync(root, { recursive: true, force: true }) };
}

test("failed probe proves exact generation absence before pending refresh settles", async () => {
  const requestStarted = deferred<Uint8Array>();
  const failedProbe = deferred<Uint8Array>();
  const proofStarted = deferred<Uint8Array>();
  const proof = deferred<Uint8Array>();
  const values = setup({
    probe: async (body) => {
      requestStarted.resolve(Uint8Array.from(body));
      return failedProbe.promise;
    },
    control: async (_operation, body) => {
      proofStarted.resolve(Uint8Array.from(body));
      return proof.promise;
    },
  });
  try {
    const pending = values.composition!.runtime.refresh();
    const requestBody = await requestStarted.promise;
    failedProbe.reject(new Error("probe failed"));
    let settled = false;
    void pending.then(() => { settled = true; });
    const proofBody = await proofStarted.promise;
    expect(settled).toBe(false);
    expect(values.bridge.controlRequests).toHaveLength(1);
    expect(new DataView(proofBody.buffer, proofBody.byteOffset, proofBody.byteLength).getBigUint64(0)).toBe(
      decodeClaudeCodeAccountProbeRequestBody(requestBody).generation,
    );
    proof.resolve(proofBody);
    await expect(pending).resolves.toEqual({ state: "unavailable" });
    expect(settled).toBe(true);
  } finally {
    values.composition?.close();
    values.close();
  }
});

test("composition probes once and arms readiness", async () => {
  const first = setup();
  try {
    expect(first.composition).toBeDefined();
    const result = await first.composition!.runtime.refresh();
    expect(result).toMatchObject({ state: "observed", accountPresent: true, executionReady: true });
    expect(first.composition!.runtime.executionReady).toBe(true);
    expect(first.bridge.requestCalls).toBe(1);
    first.composition!.close();
  } finally { first.close(); }
});

test("shared ledger allocator advances across composition reopen", async () => {
  const values = setup();
  try {
    const first = values.composition!;
    await first.runtime.refresh();
    const firstGeneration = decodeClaudeCodeAccountProbeRequestBody(values.bridge.requestBodies[0]!).generation;
    first.close();
    const allocator = new DurableHarnessEnrollmentStore(values.ledgerPath);
    const manuallyAllocated = allocator.allocateTransientGeneration();
    allocator.close();
    expect(BigInt(manuallyAllocated)).toBeGreaterThan(firstGeneration);
    const reopened = createNativeClaudeCodeAccountComposition({
      ledgerPath: values.ledgerPath, bridge: values.bridge,
      configuration: { readinessSource: values.source, revalidateActivation: () => true },
    })!;
    await expect(reopened.runtime.refresh()).resolves.toMatchObject({ state: "observed" });
    expect(values.bridge.requestCalls).toBe(2);
    expect(decodeClaudeCodeAccountProbeRequestBody(values.bridge.requestBodies[1]!).generation)
      .toBe(BigInt(manuallyAllocated + 1));
    reopened.close();
  } finally { values.close(); }
});

test("custody returns busy without probing and persistent Claude failure withdraws readiness", async () => {
  const values = setup();
  try {
    values.bridge.hasWorkerGenerationCustody = true;
    await expect(values.composition!.runtime.refresh()).resolves.toEqual({ state: "busy" });
    expect(values.bridge.requestCalls).toBe(0);
    values.bridge.hasWorkerGenerationCustody = false;
    await values.composition!.runtime.refresh();
    expect(values.composition!.runtime.executionReady).toBe(true);
    values.bridge.emitFailure(NativeHostBridgeOperation.WORKER_START_PERSISTENT_CODEX);
    expect(values.composition!.runtime.executionReady).toBe(true);
    values.bridge.emitFailure(NativeHostBridgeOperation.WORKER_START_PERSISTENT_CLAUDE_CODE);
    expect(values.composition!.runtime.executionReady).toBe(false);
  } finally { values.composition?.close(); values.close(); }
});

test("close unsubscribes failures and missing composition prerequisites remain unavailable", async () => {
  const values = setup();
  try {
    const composition = values.composition!;
    composition.close();
    expect(values.bridge.listenerCount).toBe(0);
    values.bridge.emitFailure(NativeHostBridgeOperation.WORKER_START_PERSISTENT_CLAUDE_CODE);
    await expect(composition.runtime.refresh()).resolves.toEqual({ state: "unavailable" });
  } finally { values.close(); }
  expect(createNativeClaudeCodeAccountComposition({
    ledgerPath: "/missing", bridge: {} as NativeWorkerBridge, configuration: undefined,
  })).toBeUndefined();
});

test("durable pending enrollment recovery keeps Claude probe busy", async () => {
  const values = setup();
  let composition: ReturnType<typeof createNativeClaudeCodeAccountComposition> | undefined;
  try {
    const store = new DurableHarnessEnrollmentStore(values.ledgerPath);
    store.allocateFlow({ harnessRef: "anthropic.claude-code", principalUid: "pri_0198f100000070008000000000000001", sessionUid: "ses_0198f100000070008000000000000002", method: "auth.host_login", idempotencyKey: "pending", request: new Uint8Array([1]), expiresAtMilliseconds: 2_000, createdAtMilliseconds: 1_000 });
    expect(store.recoveryRequired()).toBe(true);
    store.close();
    values.composition?.close();
    composition = createNativeClaudeCodeAccountComposition({ ledgerPath: values.ledgerPath, bridge: values.bridge, configuration: { readinessSource: values.source, revalidateActivation: () => true } })!;
    await expect(composition.runtime.refresh()).resolves.toEqual({ state: "busy" });
    expect(values.bridge.requestCalls).toBe(0);
    composition.close();
  } finally { composition?.close(); values.close(); }
});
