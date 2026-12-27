import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { create } from "@bufbuild/protobuf";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HarnessState } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  BeginHarnessAuthenticationRequestSchema,
  CancelHarnessAuthenticationRequestSchema,
  ListHarnessesRequestSchema,
  ProbeHarnessRequestSchema,
  SetHarnessAccountSourceRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/harness_service_pb.ts";
import {
  CODEX_HARNESS_REF,
  CODEX_LOGIN_MODE_REF,
  type CodexWorkerControl,
  type CodexWorkerPollResult,
} from "../../shared/ts/codex-enrollment-state.ts";
import type { ClaudeCodeWorkerControl } from "../../shared/ts/claude-code-enrollment-control.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import {
  HARNESS_METHODS,
  HarnessServiceRuntime,
  HarnessServiceRuntimeError,
} from "./harness-service-runtime.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const owner = {
  principalUid: "prn_0198f100-0000-7000-8000-000000000001",
  sessionUid: "ses_0198f100-0000-7000-8000-000000000002",
  clientUid: "cli_0198f100-0000-7000-8000-000000000003",
} as const;
const other = {
  principalUid: "prn_0198f100-0000-7000-8000-000000000004",
  sessionUid: "ses_0198f100-0000-7000-8000-000000000005",
} as const;

class WorkerFixture implements CodexWorkerControl {
  beginCount = 0;
  probeCount = 0;
  failProbe = false;
  failBegin = false;
  cancelTerminalState: "CANCELLED" | "EXPIRED" = "CANCELLED";
  cancelRequests: Array<{ generation: number; authenticationRef?: string }> = [];
  pollRequests: Array<{ generation: number; authenticationRef: string; acknowledgeTerminal?: boolean }> = [];
  pollState: CodexWorkerPollResult["state"] = "WAITING_FOR_USER";
  readonly refs = new Map<number, string>();

  async begin(request: Parameters<CodexWorkerControl["begin"]>[0] | Parameters<ClaudeCodeWorkerControl["begin"]>[0]) {
    this.beginCount += 1;
    this.pollState = "WAITING_FOR_USER";
    if (this.failBegin) throw new Error("worker startup failed");
    const authenticationRef = `worker-flow-${request.generation}`;
    this.refs.set(request.generation, authenticationRef);
    return {
      authenticationRef,
      state: "WAITING_FOR_USER" as const,
      authorizationUrl: request.harnessRef === CLAUDE_CODE_HARNESS_REF
        ? "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback"
        : "https://auth.openai.com/authorize",
      expiresAt: Date.now() + 600_000,
    };
  }

  async cancel(request: Parameters<CodexWorkerControl["cancel"]>[0]) {
    this.cancelRequests.push({ ...request });
    this.pollState = this.cancelTerminalState;
    return { ...request, reaped: true };
  }

  async poll(request: Parameters<CodexWorkerControl["poll"]>[0]) {
    this.pollRequests.push({ ...request });
    if (this.pollState === "CANCELLED" || this.pollState === "EXPIRED") {
      return {
        generation: request.generation,
        authenticationRef: request.authenticationRef,
        state: this.pollState,
        reaped: true as const,
        accountPresent: false as const,
      };
    }
    return {
      generation: request.generation,
      authenticationRef: request.authenticationRef,
      state: "WAITING_FOR_USER" as const,
      reaped: false as const,
      accountPresent: false as const,
    };
  }

  async probeAccount() {
    this.probeCount += 1;
    if (this.failProbe) throw new Error("native account probe unavailable");
    return { accountPresent: true, accountDisplayName: "Local Account" };
  }
}

function fixture(options: {
  now?: () => number;
  worker?: WorkerFixture;
  layout?: { state: "unknown" | "absent" | "partial" | "unsafe" | "ready"; reason?: "owner" };
  installationTrusted?: boolean;
  harnessRef?: typeof CODEX_HARNESS_REF | typeof CLAUDE_CODE_HARNESS_REF;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "spaces-harness-runtime-"));
  roots.push(root);
  const path = join(root, "ledger.sqlite");
  new DurableSpaceLedgerRepository(path).close();
  const store = new DurableHarnessEnrollmentStore(path);
  const worker = options.worker ?? new WorkerFixture();
  let presenceCount = 0;
  const runtime = new HarnessServiceRuntime({
    store,
    worker,
    sealSha256: new Uint8Array(32).fill(7),
    layout: options.layout ?? { state: "ready" },
    installationTrusted: options.installationTrusted ?? true,
    ...(options.harnessRef === CLAUDE_CODE_HARNESS_REF ? { harnessRef: CLAUDE_CODE_HARNESS_REF } : {}),
    authorizeRead: () => ({ grant: "allow" as const }),
    ...(options.now === undefined ? {} : { now: options.now }),
    authorizeBegin: async () => {
      presenceCount += 1;
      return {
        localOwner: true,
        freshPresence: true,
        grant: "allow" as const,
        localOwnerPrincipalUid: owner.principalUid,
        governingGrantUid: "grt_0198f100000070008000000000000006",
        authorizationMethodRef: "local_authentication.device_owner/1",
      };
    },
    authorizeCancel: async () => ({
      localOwner: true,
      freshPresence: false,
      grant: "allow" as const,
      localOwnerPrincipalUid: owner.principalUid,
    }),
    recordActivation: async () => ({ activated: true }),
  });
  return { path, store, worker, runtime, presenceCount: () => presenceCount };
}

test("capability remains unavailable until explicit recovery reaps every unfinished generation", async () => {
  const { path, store, worker, runtime } = fixture();
  store.allocateFlow({
    harnessRef: CODEX_HARNESS_REF,
    principalUid: owner.principalUid,
    sessionUid: owner.sessionUid,
    method: "spaces.v1.HarnessService.BeginHarnessAuthentication",
    idempotencyKey: "orphan",
    request: new Uint8Array([1]),
    expiresAtMilliseconds: 50_000,
    createdAtMilliseconds: 1,
  });
  expect(() => runtime.listHarnesses(create(ListHarnessesRequestSchema, { limit: 10 }), owner))
    .toThrow(HarnessServiceRuntimeError);
  expect(await runtime.recover()).toBe(1);
  expect(worker.cancelRequests).toEqual([{ generation: 1 }]);
  expect(runtime.isRecovered()).toBe(true);
  expect(runtime.listHarnesses(create(ListHarnessesRequestSchema, { limit: 10 }), owner).harnesses)
    .toHaveLength(1);
  store.close();

  const restartedStore = new DurableHarnessEnrollmentStore(path);
  expect(restartedStore.recoveryRequired()).toBe(false);
  restartedStore.close();
});

test("account source selection validates, is idempotent, and is reflected in the descriptor", async () => {
  const { runtime } = fixture();
  await runtime.recover();
  const request = create(SetHarnessAccountSourceRequestSchema, {
    harnessRef: CODEX_HARNESS_REF,
    accountSourceRef: "spaces.provider-state.codex.local-user.v1",
    idempotencyKey: "account-source-1",
  });
  const first = await runtime.setHarnessAccountSource(request, owner);
  expect(first.harness?.accountSourceRef).toBe(request.accountSourceRef);
  await expect(runtime.setHarnessAccountSource(request, owner)).resolves.toEqual(first);
  await expect(runtime.setHarnessAccountSource(create(SetHarnessAccountSourceRequestSchema, {
    ...request, accountSourceRef: "spaces.provider-state.codex.default.v1",
  }), owner)).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  await expect(runtime.setHarnessAccountSource(create(SetHarnessAccountSourceRequestSchema, {
    ...request, idempotencyKey: "account-source-2", accountSourceRef: "spaces.provider-state.codex.unknown.v1",
  }), owner)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
});

test("recovery resumes operation 24 after a durable operation 21 receipt without repeating cleanup", async () => {
  const { store, worker, runtime } = fixture();
  const allocation = store.allocateFlow({
    harnessRef: CODEX_HARNESS_REF,
    principalUid: owner.principalUid,
    sessionUid: owner.sessionUid,
    method: HARNESS_METHODS.begin,
    idempotencyKey: "resume-op24",
    request: new Uint8Array([1]),
    expiresAtMilliseconds: 50_000,
    createdAtMilliseconds: 1,
  });
  store.commitBeginResponse({
    generation: allocation.generation,
    authenticationRef: "worker-flow-1",
    response: new Uint8Array([2]),
    expiresAtMilliseconds: 50_000,
    updatedAtMilliseconds: 2,
    flowPhaseRef: "waiting_for_user",
  });
  store.recordCleanupReceipt({
    generation: allocation.generation,
    authenticationRef: "worker-flow-1",
    reasonRef: "cancelled",
    recordedAtMilliseconds: 3,
  });
  worker.pollState = "CANCELLED";

  await expect(runtime.recover()).resolves.toBe(1);
  expect(worker.cancelRequests).toHaveLength(0);
  expect(worker.pollRequests.map(({ acknowledgeTerminal }) => acknowledgeTerminal ?? false))
    .toEqual([false, true]);
  expect(store.recoveryRequired()).toBe(false);
  store.close();
});

test("Begin durably replays exact response without a second presence ceremony and privacy-shapes active refs", async () => {
  const { path, runtime, worker, store, presenceCount } = fixture();
  await runtime.recover();
  const request = create(BeginHarnessAuthenticationRequestSchema, {
    harnessRef: CODEX_HARNESS_REF,
    modeRef: CODEX_LOGIN_MODE_REF,
    idempotencyKey: "begin-exact",
  });
  const first = await runtime.beginHarnessAuthentication(request, owner);
  const replay = await runtime.beginHarnessAuthentication(request, owner);
  expect(replay).toEqual(first);
  expect(worker.beginCount).toBe(1);
  expect(presenceCount()).toBe(1);

  const ownerDescriptor = runtime.listHarnesses(
    create(ListHarnessesRequestSchema, { limit: 1 }), owner,
  ).harnesses[0]!;
  const otherDescriptor = runtime.listHarnesses(
    create(ListHarnessesRequestSchema, { limit: 1 }), other,
  ).harnesses[0]!;
  expect(ownerDescriptor.authenticationRef).toBe(first.authenticationRef);
  expect(otherDescriptor.state).toBe(HarnessState.AUTHENTICATING);
  expect(otherDescriptor.authenticationRef).toBeUndefined();
  expect(JSON.stringify(otherDescriptor)).not.toContain("auth.openai.com");

  await expect(runtime.beginHarnessAuthentication(create(
    BeginHarnessAuthenticationRequestSchema,
    { ...request, modeRef: "auth.api_key" },
  ), owner)).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  store.close();
  const audit = new Database(path, { readonly: true, strict: true });
  const columns = (audit.query("PRAGMA table_info(harness_enrollment_audit)").all() as Array<{
    name: string;
  }>).map(({ name }) => name);
  expect(columns.some((name) => /credential|token|authorization_url|authentication_ref|path|argv|env/.test(name)))
    .toBe(false);
  expect((audit.query("SELECT decision_ref FROM harness_enrollment_audit").get() as {
    decision_ref: string;
  }).decision_ref).toBe("allow");
  audit.close(false);
});

test("operation 22 is single-flight, cached for five seconds, capped, and invalidated without queueing", async () => {
  let now = 1_000;
  const { runtime, worker, store } = fixture({ now: () => now });
  await runtime.recover();
  const request = create(ProbeHarnessRequestSchema, { harnessRef: CODEX_HARNESS_REF });
  const [left, right] = await Promise.all([
    runtime.probeHarness(request, owner),
    runtime.probeHarness(request, owner),
  ]);
  expect(left).toEqual(right);
  expect(worker.probeCount).toBe(1);
  now += 5_000;
  await runtime.probeHarness(request, owner);
  expect(worker.probeCount).toBe(1);

  for (let launch = 1; launch < 6; launch += 1) {
    now += 5_001;
    runtime.invalidateProbeTruth();
    await runtime.probeHarness(request, owner);
  }
  now += 5_001;
  runtime.invalidateProbeTruth();
  await expect(runtime.probeHarness(request, owner)).rejects.toMatchObject({
    code: "RESOURCE_EXHAUSTED",
  });
  expect(worker.probeCount).toBe(6);
  store.close();
});

test("non-probeable Claude layouts return static state without invoking operation 29", async () => {
  for (const layout of [
    { state: "absent" as const },
    { state: "partial" as const },
  ]) {
    const base = fixture({ layout, harnessRef: CLAUDE_CODE_HARNESS_REF });
    await base.runtime.recover();
    const result = await base.runtime.probeHarness(
      create(ProbeHarnessRequestSchema, { harnessRef: CLAUDE_CODE_HARNESS_REF }), owner,
    );
    expect(result.harness?.state).toBe(HarnessState.NEEDS_INSTALL);
    expect(base.worker.probeCount).toBe(0);
    base.store.close();
  }
});

test("unknown or unsafe layout retains its static state without invoking the provider probe", async () => {
  for (const layout of [
    { state: "unknown" as const },
    { state: "unsafe" as const, reason: "owner" as const },
  ]) {
    const base = fixture({ layout });
    await base.runtime.recover();
    const result = await base.runtime.probeHarness(
      create(ProbeHarnessRequestSchema, { harnessRef: CODEX_HARNESS_REF }), owner,
    );
    expect(result.harness?.state).toBe(
      layout.state === "unknown" ? HarnessState.UNAVAILABLE : HarnessState.NEEDS_INSTALL,
    );
    expect(base.worker.probeCount).toBe(0);
    base.store.close();
  }
});

test("ready layout still performs the fresh provider probe and maps failure to unavailable", async () => {
  const base = fixture({ worker: Object.assign(new WorkerFixture(), { failProbe: true }) });
  await base.runtime.recover();
  await expect(base.runtime.probeHarness(
    create(ProbeHarnessRequestSchema, { harnessRef: CODEX_HARNESS_REF }), owner,
  )).rejects.toMatchObject({ code: "UNAVAILABLE" });
  expect(base.worker.probeCount).toBe(1);
  base.store.close();
});

test("a successful first-use Begin promotes absent layout before the next Probe", async () => {
  const base = fixture({ layout: { state: "absent" }, harnessRef: CLAUDE_CODE_HARNESS_REF });
  await base.runtime.recover();
  await base.runtime.beginHarnessAuthentication(create(BeginHarnessAuthenticationRequestSchema, {
    harnessRef: CLAUDE_CODE_HARNESS_REF,
    modeRef: "auth.host_login",
    idempotencyKey: "claude-first-use-layout",
  }), owner);
  base.worker.pollState = "CANCELLED";
  await base.runtime.probeHarness(
    create(ProbeHarnessRequestSchema, { harnessRef: CLAUDE_CODE_HARNESS_REF }), owner,
  );
  expect(base.worker.probeCount).toBe(0);
  await base.runtime.probeHarness(
    create(ProbeHarnessRequestSchema, { harnessRef: CLAUDE_CODE_HARNESS_REF }), owner,
  );
  expect(base.worker.probeCount).toBe(1);
  base.store.close();
});

test("public Probe commits terminal truth before replay and does not enter operation 22", async () => {
  const base = fixture();
  await base.runtime.recover();
  const beginRequest = create(BeginHarnessAuthenticationRequestSchema, {
    harnessRef: CODEX_HARNESS_REF,
    modeRef: CODEX_LOGIN_MODE_REF,
    idempotencyKey: "public-probe-terminal-order",
  });
  const begun = await base.runtime.beginHarnessAuthentication(beginRequest, owner);
  base.worker.pollState = "CANCELLED";

  const probeRequest = create(ProbeHarnessRequestSchema, { harnessRef: CODEX_HARNESS_REF });
  const terminal = await base.runtime.probeHarness(probeRequest, owner);

  expect(terminal.harness?.state).toBe(HarnessState.NEEDS_AUTH);
  expect(base.worker.probeCount).toBe(0);
  expect(base.worker.pollRequests).toEqual([
    { generation: 1, authenticationRef: begun.authenticationRef, acknowledgeTerminal: false },
    { generation: 1, authenticationRef: begun.authenticationRef, acknowledgeTerminal: true },
  ]);

  await base.runtime.probeHarness(probeRequest, owner);
  expect(base.worker.probeCount).toBe(1);
  base.store.close();
});

test("operation 22 enforces the Host-wide 30/minute cap and restart clears cached truth", async () => {
  let now = 20_000;
  const first = fixture({ now: () => now });
  await first.runtime.recover();
  const request = create(ProbeHarnessRequestSchema, { harnessRef: CODEX_HARNESS_REF });
  for (let launch = 0; launch < 30; launch += 1) {
    first.runtime.invalidateProbeTruth();
    await first.runtime.probeHarness(request, {
      principalUid: `prn_0198f200-0000-7000-8000-${String(launch).padStart(12, "0")}`,
      sessionUid: owner.sessionUid,
    });
  }
  first.runtime.invalidateProbeTruth();
  await expect(first.runtime.probeHarness(request, other)).rejects.toMatchObject({
    code: "RESOURCE_EXHAUSTED",
  });
  expect(first.worker.probeCount).toBe(30);
  first.store.close();

  const restartedStore = new DurableHarnessEnrollmentStore(first.path);
  const restarted = new HarnessServiceRuntime({
    store: restartedStore,
    worker: first.worker,
    sealSha256: new Uint8Array(32).fill(7),
    layout: { state: "ready" },
    installationTrusted: true,
    authorizeRead: () => ({ grant: "allow" as const }),
    now: () => now,
    authorizeBegin: async () => ({
      localOwner: true,
      freshPresence: true,
      grant: "allow" as const,
      governingGrantUid: "grt_0198f100000070008000000000000006",
    }),
    authorizeCancel: async () => ({ localOwner: true, freshPresence: false, grant: "allow" as const }),
    recordActivation: async () => ({ activated: true }),
  });
  await restarted.recover();
  await restarted.probeHarness(request, owner);
  expect(first.worker.probeCount).toBe(31);
  restartedStore.close();
});

test("governing Grant cutoff is system-owned and cannot be blocked by public Cancel denial", async () => {
  const base = fixture();
  await base.runtime.recover();
  const request = create(BeginHarnessAuthenticationRequestSchema, {
    harnessRef: CODEX_HARNESS_REF,
    modeRef: CODEX_LOGIN_MODE_REF,
    idempotencyKey: "grant-cutoff",
  });
  const begun = await base.runtime.beginHarnessAuthentication(request, owner);
  const denied = new HarnessServiceRuntime({
    store: base.store,
    worker: base.worker,
    sealSha256: new Uint8Array(32).fill(7),
    layout: { state: "ready" },
    installationTrusted: true,
    authorizeRead: () => ({ grant: "allow" as const }),
    authorizeBegin: async () => ({ localOwner: false, freshPresence: false, grant: "deny" as const }),
    authorizeCancel: async () => ({ localOwner: false, freshPresence: false, grant: "deny" as const }),
    recordActivation: async () => ({ activated: false }),
  });
  await expect(denied.cancelHarnessAuthentication(create(
    CancelHarnessAuthenticationRequestSchema,
    { harnessRef: CODEX_HARNESS_REF, authenticationRef: begun.authenticationRef },
  ), other)).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });

  await expect(base.runtime.handleGoverningGrantRevoked(
    "grt_0198f100000070008000000000000006",
  )).resolves.toBe(true);
  expect(base.worker.cancelRequests.at(-1)?.authenticationRef).toBe(begun.authenticationRef);
  expect(base.store.recoveryRequired()).toBe(false);
  const second = await base.runtime.beginHarnessAuthentication(create(
    BeginHarnessAuthenticationRequestSchema,
    { ...request, idempotencyKey: "grant-expiry-cutoff" },
  ), owner);
  await expect(base.runtime.handleGoverningGrantExpired(
    "grt_0198f100000070008000000000000006",
  )).resolves.toBe(true);
  expect(base.worker.cancelRequests.at(-1)?.authenticationRef).toBe(second.authenticationRef);
  base.store.close();
});

test("failed operation 20 startup is durably reaped and the idempotency key can retry", async () => {
  const base = fixture();
  await base.runtime.recover();
  const request = create(BeginHarnessAuthenticationRequestSchema, {
    harnessRef: CODEX_HARNESS_REF,
    modeRef: CODEX_LOGIN_MODE_REF,
    idempotencyKey: "failed-start-retry",
  });
  base.worker.failBegin = true;
  await expect(base.runtime.beginHarnessAuthentication(request, owner)).rejects.toMatchObject({
    code: "UNAVAILABLE",
  });
  expect(base.store.recoveryRequired()).toBe(false);

  base.worker.failBegin = false;
  await expect(base.runtime.beginHarnessAuthentication(request, owner)).resolves.toMatchObject({
    authenticationRef: "worker-flow-2",
  });
  expect(base.worker.beginCount).toBe(2);
  base.store.close();
});

test("expired enrollment invokes system-owned operation 21 and commits the terminal projection", async () => {
  let now = 100_000;
  const base = fixture({ now: () => now });
  base.worker.cancelTerminalState = "EXPIRED";
  await base.runtime.recover();
  const begun = await base.runtime.beginHarnessAuthentication(create(
    BeginHarnessAuthenticationRequestSchema,
    {
      harnessRef: CODEX_HARNESS_REF,
      modeRef: CODEX_LOGIN_MODE_REF,
      idempotencyKey: "expired-cutoff",
    },
  ), owner);
  now += 600_000;
  await expect(base.runtime.expireDueFlow()).resolves.toBe(true);
  expect(base.worker.cancelRequests.at(-1)?.authenticationRef).toBe(begun.authenticationRef);
  expect(base.store.recoveryRequired()).toBe(false);
  base.store.close();
});
