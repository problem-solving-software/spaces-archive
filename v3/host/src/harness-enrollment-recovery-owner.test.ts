import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import { HarnessEnrollmentRecoveryOwner } from "./harness-enrollment-recovery-owner.ts";
import { HarnessServiceRuntime } from "./harness-service-runtime.ts";
import { CODEX_HARNESS_REF, CODEX_LOGIN_MODE_REF } from "../../shared/ts/codex-enrollment-state.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import { create } from "@bufbuild/protobuf";
import { BeginHarnessAuthenticationRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/harness_service_pb.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const owner = {
  principalUid: "prn_0198f100000070008000000000000001",
  sessionUid: "ses_0198f100000070008000000000000002",
} as const;

function setup() {
  const root = mkdtempSync(join(tmpdir(), "spaces-recovery-owner-"));
  roots.push(root);
  const path = join(root, "ledger.sqlite");
  new DurableSpaceLedgerRepository(path).close();
  const store = new DurableHarnessEnrollmentStore(path);
  const allocation = store.allocateFlow({
    harnessRef: CODEX_HARNESS_REF,
    principalUid: owner.principalUid,
    sessionUid: owner.sessionUid,
    method: "spaces.v1.HarnessService.BeginHarnessAuthentication",
    idempotencyKey: "orphan",
    request: new Uint8Array([1]),
    expiresAtMilliseconds: 10_000,
    createdAtMilliseconds: 1,
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let cancelCount = 0;
  const worker = {
    async cancel(request: { generation: number }) {
      cancelCount++;
      await held;
      return { generation: request.generation, reaped: true as const };
    },
    async poll() { throw new Error("poll should not run for ref-less orphan"); },
  };
  const recovery = new HarnessEnrollmentRecoveryOwner({ store, worker, now: () => 2 });
  const runtimeOptions = {
    store,
    recoveryOwner: recovery,
    worker: {
      ...worker,
      async begin() { throw new Error("not reached"); },
      async probeAccount() { return { accountPresent: false }; },
    },
    sealSha256: new Uint8Array(32), layout: { state: "ready" as const }, installationTrusted: true,
    authorizeRead: () => ({ grant: "allow" as const }),
    authorizeBegin: async () => ({ grant: "deny" as const, localOwner: false, freshPresence: false }),
    authorizeCancel: async () => ({ grant: "deny" as const, localOwner: false, freshPresence: false }),
    recordActivation: async () => ({ activated: false }),
  };
  return { store, allocation, recovery, release, worker, runtimeOptions, runtimeA: new HarnessServiceRuntime(runtimeOptions),
    runtimeB: new HarnessServiceRuntime({ ...runtimeOptions, harnessRef: CLAUDE_CODE_HARNESS_REF }),
    get cancelCount() { return cancelCount; } };
}

test("recovery for another store cannot satisfy a runtime's startup barrier", () => {
  const first = setup();
  const second = setup();
  try {
    expect(() => new HarnessServiceRuntime({ ...first.runtimeOptions, recoveryOwner: second.recovery }))
      .toThrow("shared enrollment recovery must own the runtime store");
  } finally { first.store.close(); second.store.close(); }
});

test("shared recovery coalesces, gates both runtimes, and retries after rejection", async () => {
  const fixture = setup();
  const first = fixture.runtimeA.recover();
  const second = fixture.runtimeB.recover();
  expect(fixture.recovery.recover()).toBe(fixture.recovery.recover());
  await expect(fixture.runtimeA.beginHarnessAuthentication(create(BeginHarnessAuthenticationRequestSchema, {
    harnessRef: CODEX_HARNESS_REF, modeRef: CODEX_LOGIN_MODE_REF, idempotencyKey: "held",
  }), owner)).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
  await expect(fixture.runtimeB.beginHarnessAuthentication(create(BeginHarnessAuthenticationRequestSchema, {
    harnessRef: CLAUDE_CODE_HARNESS_REF, modeRef: CODEX_LOGIN_MODE_REF, idempotencyKey: "held-claude",
  }), owner)).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
  expect(fixture.cancelCount).toBe(1);
  fixture.release();
  await expect(first).resolves.toBe(1);
  await expect(second).resolves.toBe(1);
  expect(fixture.runtimeA.isRecovered()).toBe(true);
  expect(fixture.runtimeB.isRecovered()).toBe(true);
  fixture.store.close();

  const retryRoot = mkdtempSync(join(tmpdir(), "spaces-recovery-retry-"));
  roots.push(retryRoot);
  const retryPath = join(retryRoot, "ledger.sqlite");
  new DurableSpaceLedgerRepository(retryPath).close();
  const retryStore = new DurableHarnessEnrollmentStore(retryPath);
  retryStore.allocateFlow({
    harnessRef: CODEX_HARNESS_REF,
    principalUid: owner.principalUid,
    sessionUid: owner.sessionUid,
    method: "spaces.v1.HarnessService.BeginHarnessAuthentication",
    idempotencyKey: "retry",
    request: new Uint8Array([2]),
    expiresAtMilliseconds: 10_000,
    createdAtMilliseconds: 1,
  });
  let calls = 0;
  const retryOwner = new HarnessEnrollmentRecoveryOwner({
    store: retryStore,
    worker: { cancel: async () => { calls++; if (calls === 1) throw new Error("rejected"); return { generation: 1, reaped: true as const }; }, poll: async () => { throw new Error(); } },
    now: () => 1,
  });
  await expect(retryOwner.recover()).rejects.toThrow("rejected");
  await expect(retryOwner.recover()).resolves.toBe(1);
  expect(calls).toBe(2);
  retryStore.close();
});
