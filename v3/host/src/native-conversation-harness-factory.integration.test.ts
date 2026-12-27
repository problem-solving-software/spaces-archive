import { afterEach, expect, test } from "bun:test";
import { create, toBinary, fromBinary } from "@bufbuild/protobuf";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkerHarnessAccountProbeResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { BeginHarnessAuthenticationRequestSchema, ListHarnessesRequestSchema, ProbeHarnessRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/harness_service_pb.ts";
import { HarnessState } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { WorkerHarnessAuthenticationCancelResponseSchema, WorkerHarnessAuthenticationCancelRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { CODEX_HARNESS_REF } from "../../shared/ts/codex-enrollment-state.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import { NativeHarnessReadinessSourceOwner } from "./native-harness-readiness-source.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import { createNativeConversationHarness } from "./native-conversation-harness-factory.ts";
import { NativeHostBridgeOperation } from "./native-host-bridge-operation.ts";
import { inertBridge } from "./hosted-agent-execution-runtime-helpers.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const owner = "prn_0198f100000070008000000000000001";
const session = "ses_0198f100000070008000000000000002";

function setup(observation: { state: number; reason: number } | undefined, withCodex: boolean, options: { orphan?: boolean; probeGate?: Promise<Uint8Array>; onProbeEntered?: () => void } = {}) {
  const root = mkdtempSync(join(tmpdir(), "spaces-factory-integration-")); roots.push(root);
  const ledgerPath = join(root, "ledger.sqlite"); new DurableSpaceLedgerRepository(ledgerPath).close();
  const store = new DurableHarnessEnrollmentStore(ledgerPath);
  if (options.orphan) store.allocateFlow({ harnessRef: CODEX_HARNESS_REF, principalUid: owner, sessionUid: session, method: "spaces.v1.HarnessService.BeginHarnessAuthentication", idempotencyKey: "orphan", request: new Uint8Array([9]), expiresAtMilliseconds: 10_000, createdAtMilliseconds: 1 });
  const source = new NativeHarnessReadinessSourceOwner({ providerStateRef: "spaces.provider-state.codex.default.v1", hostRuntimeEpoch: 1, nativeBridgeEpoch: 1, profileInvalidationEpoch: 1, sealSha256: new Uint8Array(32) });
  // The Claude account probe reads exactly the source its readiness key names; a Codex selector is refused.
  const claudeSource = new NativeHarnessReadinessSourceOwner({ providerStateRef: "spaces.provider-state.claude-code.default.v1", hostRuntimeEpoch: 1, nativeBridgeEpoch: 1, profileInvalidationEpoch: 1, sealSha256: new Uint8Array(32) });
  let probeCalls = 0;
  let cancelCalls = 0;
  const bridge = {
    ...inertBridge(),
    requestAsync: async (operation: NativeHostBridgeOperation) => {
      if (operation === NativeHostBridgeOperation.WORKER_PROBE_CLAUDE_CODE_ACCOUNT) { probeCalls++; options.onProbeEntered?.(); }
      return options.probeGate ?? toBinary(WorkerHarnessAccountProbeResponseSchema, create(WorkerHarnessAccountProbeResponseSchema, { accountPresent: false }));
    },
    controlRequest: async (operation: NativeHostBridgeOperation, body: Uint8Array) => {
      if (operation === NativeHostBridgeOperation.WORKER_CANCEL_CODEX_ENROLLMENT) {
        cancelCalls++;
        const request = fromBinary(WorkerHarnessAuthenticationCancelRequestSchema, body);
        return toBinary(WorkerHarnessAuthenticationCancelResponseSchema, create(WorkerHarnessAuthenticationCancelResponseSchema, { generation: request.generation, reaped: true }));
      }
      return Uint8Array.from(body);
    },
    hasWorkerGenerationCustody: false,
    observeWorkerExecutionFailure: () => () => {},
    ...(withCodex ? { codexProfileBootstrap: { state: 1, reason: 0 } } : {}),
  } as never;
  const authorization = {
    evaluateExecute: () => ({ grant: "deny" as const }),
    evaluateBegin: () => ({ grant: "deny" as const }),
    evaluateCancel: () => ({ grant: "deny" as const }),
  };
  const composition = createNativeConversationHarness({
    bridge, ledgerPath, hostUid: "hst_0198f100000070008000000000000003", ownerPrincipalUid: owner,
    sealSha256: new Uint8Array(32), installationTrusted: false, authorization,
    ...(withCodex ? { readinessSource: source, revalidateActivation: () => true } : {}),
    claude: {
      account: { readinessSource: claudeSource, revalidateActivation: () => true },
      ...(observation === undefined ? {} : { observation }),
    },
  });
  if (composition === undefined) throw new Error("factory did not compose");
  return { composition, source, store, get probeCalls() { return probeCalls; }, get cancelCalls() { return cancelCalls; } };
}

test("Claude-only factory lists Claude and refuses Begin from unknown profile observation without probing", async () => {
  const values = setup({ state: 0, reason: 0 }, false);
  await values.composition.start();
  const listed = values.composition.service.listHarnesses(create(ListHarnessesRequestSchema, { limit: 2 }), { principalUid: owner, sessionUid: session });
  expect(listed.harnesses.map((entry) => entry.harnessRef)).toEqual([CLAUDE_CODE_HARNESS_REF]);
  await expect(values.composition.service.beginHarnessAuthentication(create(BeginHarnessAuthenticationRequestSchema, {
    harnessRef: CLAUDE_CODE_HARNESS_REF, modeRef: "auth.host_login", idempotencyKey: "unknown",
  }), { principalUid: owner, sessionUid: session })).rejects.toBeDefined();
  expect(values.composition.service.listHarnesses(create(ListHarnessesRequestSchema, { limit: 1 }), { principalUid: owner, sessionUid: session }).harnesses[0]?.state).toBe(HarnessState.UNAVAILABLE);
  expect(values.probeCalls).toBe(0);
  values.composition.stop(); await values.composition.closeStore(); values.store.close();
});

test("seeded orphan recovery is shared across Codex and Claude and cancels exactly once", async () => {
  const values = setup({ state: 4, reason: 0 }, true, { orphan: true });
  await values.composition.start();
  expect(values.cancelCalls).toBe(1);
  expect(values.composition.offerProfileHarness).toBe(true);
  values.composition.stop(); await values.composition.closeStore(); values.store.close();
});

test("closeStore waits for a held public Claude probe after stop", async () => {
  let resolveProbe!: (value: Uint8Array) => void;
  const probeGate = new Promise<Uint8Array>((resolve) => { resolveProbe = resolve; });
  let entered!: () => void;
  const probeEntered = new Promise<void>((resolve) => { entered = resolve; });
  const values = setup({ state: 4, reason: 0 }, false, { probeGate, onProbeEntered: entered });
  await values.composition.start();
  const viewer = { principalUid: owner, sessionUid: session };
  const pendingProbe = values.composition.service.probeHarness(create(ProbeHarnessRequestSchema, { harnessRef: CLAUDE_CODE_HARNESS_REF }), viewer);
  await probeEntered;
  expect(values.probeCalls).toBe(1);
  values.composition.stop();
  let closed = false;
  const closing = values.composition.closeStore().then(() => { closed = true; });
  await Promise.resolve();
  expect(closed).toBe(false);
  resolveProbe(toBinary(WorkerHarnessAccountProbeResponseSchema, create(WorkerHarnessAccountProbeResponseSchema, { accountPresent: false })));
  await pendingProbe;
  await closing;
  expect(closed).toBe(true);
  values.store.close();
});

test("factory composes both provider descriptors with deterministic pagination and explicit Claude refresh", async () => {
  const values = setup({ state: 4, reason: 0 }, true);
  await values.composition.start();
  const first = values.composition.service.listHarnesses(create(ListHarnessesRequestSchema, { limit: 1 }), { principalUid: owner, sessionUid: session });
  expect(first.harnesses[0]?.harnessRef).toBe(CODEX_HARNESS_REF);
  const second = values.composition.service.listHarnesses(create(ListHarnessesRequestSchema, { limit: 1, cursor: first.nextCursor }), { principalUid: owner, sessionUid: session });
  expect(second.harnesses[0]?.harnessRef).toBe(CLAUDE_CODE_HARNESS_REF);
  expect(values.probeCalls).toBe(0);
  await values.composition.refreshClaudeAccount();
  expect(values.probeCalls).toBe(1);
  values.composition.stop(); await values.composition.closeStore();
});
