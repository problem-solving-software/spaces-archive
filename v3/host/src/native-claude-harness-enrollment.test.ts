import { expect, test } from "bun:test";
import { afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import { HarnessEnrollmentRecoveryOwner } from "./harness-enrollment-recovery-owner.ts";
import { NativeClaudeHarnessEnrollmentRuntime } from "./native-claude-harness-enrollment.ts";
import { NativeHarnessReadinessSourceOwner } from "./native-harness-readiness-source.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import type { NativeClaudeCodeAccountRuntime } from "./native-claude-code-account-runtime.ts";
import type { NativeHostEnrollmentBridge } from "./native-host-enrollment-bridge.ts";

const owner = "prn_0198f100000070008000000000000001";
const session = "ses_0198f100000070008000000000000002";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(profileState: number, recoveryHeld = false, installationTrusted = true) {
  const root = mkdtempSync(join(tmpdir(), "spaces-claude-enrollment-"));
  roots.push(root);
  const path = join(root, "ledger.sqlite");
  new DurableSpaceLedgerRepository(path).close();
  const store = new DurableHarnessEnrollmentStore(path);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  if (recoveryHeld) store.allocateFlow({ harnessRef: CLAUDE_CODE_HARNESS_REF, principalUid: owner, sessionUid: session, method: "spaces.v1.HarnessService.BeginHarnessAuthentication", idempotencyKey: "held", request: new Uint8Array([1]), expiresAtMilliseconds: 10_000, createdAtMilliseconds: 1 });
  const recovery = new HarnessEnrollmentRecoveryOwner({
    store,
    worker: { cancel: async (request) => { if (recoveryHeld) await gate; return { generation: request.generation, reaped: true }; }, poll: async () => { throw new Error(); } },
    now: () => 2,
  });
  const source = new NativeHarnessReadinessSourceOwner({ providerStateRef: "spaces.provider-state.claude-code.default.v1", hostRuntimeEpoch: 1, nativeBridgeEpoch: 1, profileInvalidationEpoch: 1, sealSha256: new Uint8Array(32) });
  let refreshes = 0;
  const listeners = new Set<() => void>();
  let ready = false;
  const account = {
    get executionReady() { return ready; },
    invalidate: () => { ready = false; },
    refresh: async () => { refreshes++; ready = true; for (const listener of listeners) listener(); return { state: "observed" as const, accountPresent: true, executionReady: true }; },
    observeExecutionReady: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    beginAccountObservation: () => undefined,
  } as unknown as NativeClaudeCodeAccountRuntime;
  const bridge = {
    begin: async () => { throw new Error("unused"); }, cancel: async () => { throw new Error("unused"); },
    poll: async () => { throw new Error("unused"); }, probeAccount: async () => { throw new Error("unused"); },
    consumePresence: async () => { throw new Error("unused"); },
  } as unknown as NativeHostEnrollmentBridge;
  const runtime = new NativeClaudeHarnessEnrollmentRuntime({
    store, recoveryOwner: recovery, bridge, hostUid: "hst_0198f100000070008000000000000003", ownerPrincipalUid: owner,
    sealSha256: new Uint8Array(32), installationTrusted,
    claudeProfileObservation: { state: profileState, reason: 0 }, account, readinessSource: source,
  });
  return { runtime, store, release, get refreshes() { return refreshes; } };
}

test("unknown and absent layout do not startup-probe, while ready layout wakes once after recovery", async () => {
  const unknown = fixture(0);
  await unknown.runtime.start();
  expect(unknown.refreshes).toBe(0);
  const absent = fixture(1);
  await absent.runtime.start();
  expect(absent.refreshes).toBe(0);
  const ready = fixture(4);
  let wakes = 0;
  ready.runtime.observeExecutionReady(() => { wakes++; });
  await ready.runtime.start();
  expect(ready.refreshes).toBe(1);
  expect(ready.runtime.executionReady).toBe(true);
  expect(wakes).toBe(1);
  unknown.runtime.stop(); absent.runtime.stop(); ready.runtime.stop();
  unknown.store.close(); absent.store.close(); ready.store.close();
});

test("stop during held recovery never offers or probes, and restart is refused", async () => {
  const values = fixture(4, true);
  const starting = values.runtime.start();
  values.runtime.stop();
  values.release();
  await starting;
  expect(values.runtime.offerProfileHarness).toBe(false);
  expect(values.refreshes).toBe(0);
  await expect(values.runtime.start()).rejects.toThrow("stopped");
  values.store.close();
});

test("untrusted installation cannot become execution-ready from account truth alone", async () => {
  const values = fixture(4, false, false);
  await values.runtime.start();
  expect(values.runtime.executionReady).toBe(false);
  values.store.close();
});
