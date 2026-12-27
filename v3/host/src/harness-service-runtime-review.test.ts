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
} from "../../sdk/ts/src/gen/spaces/v1/harness_service_pb.ts";
import type {
  CodexWorkerControl,
  CodexWorkerPollResult,
} from "../../shared/ts/codex-enrollment-state.ts";
import { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import {
  HARNESS_METHODS,
  type HarnessRuntimeAdmission,
  type HarnessServiceRuntimeOptions,
  HarnessServiceRuntime,
  HarnessServiceRuntimeError,
} from "./harness-service-runtime.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const owner = {
  principalUid: "prn_0198f300-0000-7000-8000-000000000001",
  sessionUid: "ses_0198f300-0000-7000-8000-000000000002",
  clientUid: "cli_0198f300-0000-7000-8000-000000000003",
} as const;

class ReviewWorker implements CodexWorkerControl {
  beginCount = 0;
  probeCount = 0;
  cancelCount = 0;
  pollDisplayName = "Local Account";
  probeBarrier: Promise<void> | undefined;
  releaseProbe: (() => void) | undefined;
  cancelBarrier: Promise<void> | undefined;
  releaseCancel: (() => void) | undefined;
  state: CodexWorkerPollResult["state"] = "WAITING_FOR_USER";

  async begin(request: Parameters<CodexWorkerControl["begin"]>[0]) {
    this.beginCount += 1;
    this.state = "WAITING_FOR_USER";
    return {
      authenticationRef: `worker-flow-${request.generation}`,
      state: "WAITING_FOR_USER" as const,
      authorizationUrl: "https://auth.openai.com/authorize",
      expiresAt: Date.now() + 600_000,
    };
  }

  async cancel(request: Parameters<CodexWorkerControl["cancel"]>[0]) {
    this.cancelCount += 1;
    if (this.cancelBarrier !== undefined) await this.cancelBarrier;
    this.state = "CANCELLED";
    return { ...request, reaped: true };
  }

  async poll(request: Parameters<CodexWorkerControl["poll"]>[0]) {
    if (["CANCELLED", "EXPIRED", "FAILED", "COMPLETED"].includes(this.state)) {
      if (this.state === "COMPLETED") {
        return {
          generation: request.generation,
          authenticationRef: request.authenticationRef,
          state: "COMPLETED" as const,
          reaped: true as const,
          accountPresent: true as const,
          accountDisplayName: this.pollDisplayName,
        };
      }
      return {
        generation: request.generation,
        authenticationRef: request.authenticationRef,
        state: this.state as "CANCELLED",
        reaped: true as const,
        accountPresent: false as const,
      };
    }
    return {
      generation: request.generation,
      authenticationRef: request.authenticationRef,
      state: this.state as "WAITING_FOR_USER",
      reaped: false as const,
      accountPresent: false as const,
    };
  }

  async probeAccount() {
    this.probeCount += 1;
    if (this.probeBarrier !== undefined) await this.probeBarrier;
    return { accountPresent: true, accountDisplayName: "Local Account" };
  }

  blockProbe(): void {
    this.probeBarrier = new Promise((resolve) => {
      this.releaseProbe = resolve;
    });
  }

  blockCancel(): void {
    this.cancelBarrier = new Promise((resolve) => {
      this.releaseCancel = resolve;
    });
  }
}

function setup(options: {
  now?: () => number;
  authorizeRead?: HarnessServiceRuntimeOptions["authorizeRead"];
  authorizeBegin?: () => HarnessRuntimeAdmission;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "spaces-harness-review-"));
  roots.push(root);
  const path = join(root, "host.sqlite3");
  new DurableSpaceLedgerRepository(path).close();
  const store = new DurableHarnessEnrollmentStore(path);
  const worker = new ReviewWorker();
  const runtime = new HarnessServiceRuntime({
    store,
    worker,
    sealSha256: new Uint8Array(32).fill(9),
    layout: { state: "ready" },
    installationTrusted: true,
    ...(options.now === undefined ? {} : { now: options.now }),
    authorizeRead: options.authorizeRead ?? (() => ({ grant: "allow" as const })),
    authorizeBegin: async () => options.authorizeBegin?.() ?? ({
      localOwner: true,
      freshPresence: true,
      grant: "allow" as const,
      localOwnerPrincipalUid: owner.principalUid,
      governingGrantUid: "grt_0198f300000070008000000000000004",
      authorizationMethodRef: "local_authentication.device_owner/1",
    }),
    authorizeCancel: async () => ({
      localOwner: true,
      freshPresence: false,
      grant: "allow" as const,
      localOwnerPrincipalUid: owner.principalUid,
    }),
    recordActivation: async () => ({ activated: true }),
  });
  return { path, store, worker, runtime };
}

function beginRequest(key: string) {
  return create(BeginHarnessAuthenticationRequestSchema, {
    harnessRef: "openai.codex-app-server",
    modeRef: "auth.host_login",
    idempotencyKey: key,
  });
}

test("List and Probe require a live host-wide profile.harness/1 read Grant", async () => {
  const admissions: unknown[] = [];
  const base = setup({ authorizeRead: (input) => {
    admissions.push(input);
    return { grant: "deny" };
  } });
  await base.runtime.recover();
  expect(() => base.runtime.listHarnesses(
    create(ListHarnessesRequestSchema, { limit: 1 }), owner,
  )).toThrow(HarnessServiceRuntimeError);
  await expect(base.runtime.probeHarness(create(
    ProbeHarnessRequestSchema,
    { harnessRef: "openai.codex-app-server" },
  ), owner)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(base.worker.probeCount).toBe(0);
  expect(admissions).toEqual([
    { ...owner, method: HARNESS_METHODS.list, capability: "profile.harness", level: "read", hostWide: true },
    { ...owner, method: HARNESS_METHODS.probe, capability: "profile.harness", level: "read", hostWide: true },
  ]);
  base.store.close();
});

test("read authorization failures fail closed before Worker effects", async () => {
  const base = setup({ authorizeRead: () => { throw new Error("authority unavailable"); } });
  await base.runtime.recover();
  expect(() => base.runtime.listHarnesses(
    create(ListHarnessesRequestSchema, { limit: 1 }), owner,
  )).toThrow(HarnessServiceRuntimeError);
  await expect(base.runtime.probeHarness(create(
    ProbeHarnessRequestSchema,
    { harnessRef: "openai.codex-app-server" },
  ), owner)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(base.worker.probeCount).toBe(0);
  base.store.close();
});

test("late exact Cancel replays durable terminal truth after Host restart", async () => {
  const base = setup();
  await base.runtime.recover();
  const begun = await base.runtime.beginHarnessAuthentication(beginRequest("late-cancel"), owner);
  await base.runtime.cancelHarnessAuthentication(create(
    CancelHarnessAuthenticationRequestSchema,
    { harnessRef: "openai.codex-app-server", authenticationRef: begun.authenticationRef },
  ), owner);
  expect(base.worker.cancelCount).toBe(1);
  expect(base.store.terminalBinding("openai.codex-app-server", begun.authenticationRef))
    .toMatchObject({ principalUid: owner.principalUid });

  const restarted = new HarnessServiceRuntime({
    store: base.store,
    worker: base.worker,
    sealSha256: new Uint8Array(32).fill(9),
    layout: { state: "ready" },
    installationTrusted: true,
    authorizeRead: () => ({ grant: "allow" as const }),
    authorizeBegin: async () => ({
      localOwner: true,
      freshPresence: true,
      grant: "allow" as const,
      governingGrantUid: "grt_0198f300000070008000000000000004",
    }),
    authorizeCancel: async () => ({ localOwner: false, freshPresence: false, grant: "allow" as const }),
    recordActivation: async () => ({ activated: false }),
  });
  await restarted.recover();
  await expect(restarted.cancelHarnessAuthentication(create(
    CancelHarnessAuthenticationRequestSchema,
    { harnessRef: "openai.codex-app-server", authenticationRef: begun.authenticationRef },
  ), owner)).resolves.toBeDefined();
  expect(base.worker.cancelCount).toBe(1);
  base.store.close();
});

test("terminal recovery rejects complete operation-24 body drift against durable truth", async () => {
  const base = setup();
  const { generation } = base.store.allocateFlow({
    harnessRef: "openai.codex-app-server",
    principalUid: owner.principalUid,
    sessionUid: owner.sessionUid,
    method: HARNESS_METHODS.begin,
    idempotencyKey: "terminal-drift",
    request: new Uint8Array([1]),
    expiresAtMilliseconds: 50_000,
    createdAtMilliseconds: 1,
  });
  base.store.commitBeginResponse({
    generation,
    authenticationRef: "worker-flow-1",
    response: new Uint8Array([2]),
    expiresAtMilliseconds: 50_000,
    updatedAtMilliseconds: 2,
    flowPhaseRef: "waiting_for_user",
  });
  base.store.commitTerminalProjection({
    generation,
    terminalState: "COMPLETED",
    accountPresent: true,
    accountDisplayName: "Durable Account",
    updatedAtMilliseconds: 3,
  });
  base.worker.state = "COMPLETED";
  base.worker.pollDisplayName = "Changed Account";
  await expect(base.runtime.recover()).rejects.toMatchObject({ code: "UNAVAILABLE" });
  expect(base.store.recoveryRequired()).toBe(true);
  base.store.close();
});

test("active flow phase survives restart exactly", async () => {
  const base = setup();
  await base.runtime.recover();
  await base.runtime.beginHarnessAuthentication(beginRequest("phase-restart"), owner);
  expect(base.store.activeBinding()).toMatchObject({ flowPhaseRef: "waiting_for_user" });
  base.store.close();

  const reopened = new DurableHarnessEnrollmentStore(base.path);
  expect(reopened.activeBinding()).toMatchObject({ flowPhaseRef: "waiting_for_user" });
  reopened.close();
});

test("poll and Cancel journal their exact active flow phases", async () => {
  const base = setup();
  await base.runtime.recover();
  const begun = await base.runtime.beginHarnessAuthentication(beginRequest("phase-transitions"), owner);
  base.worker.state = "VERIFYING_ACCOUNT";
  await base.runtime.probeHarness(create(
    ProbeHarnessRequestSchema,
    { harnessRef: "openai.codex-app-server" },
  ), owner);
  expect(base.store.activeBinding()).toMatchObject({ flowPhaseRef: "verifying_account" });

  base.worker.blockCancel();
  const cancelling = base.runtime.cancelHarnessAuthentication(create(
    CancelHarnessAuthenticationRequestSchema,
    { harnessRef: "openai.codex-app-server", authenticationRef: begun.authenticationRef },
  ), owner);
  for (let turn = 0; turn < 10 && base.worker.cancelCount === 0; turn += 1) {
    await Promise.resolve();
  }
  expect(base.worker.cancelCount).toBe(1);
  expect(base.store.activeBinding()).toMatchObject({ flowPhaseRef: "cancelling" });
  base.worker.releaseCancel?.();
  await cancelling;
  base.store.close();
});

test("probe invalidation epoch prevents an in-flight result from repopulating cache", async () => {
  const base = setup();
  await base.runtime.recover();
  base.worker.blockProbe();
  const request = create(ProbeHarnessRequestSchema, { harnessRef: "openai.codex-app-server" });
  const first = base.runtime.probeHarness(request, owner);
  await Promise.resolve();
  base.runtime.invalidateProbeTruth();
  base.worker.releaseProbe?.();
  await first;
  base.worker.probeBarrier = undefined;
  await base.runtime.probeHarness(request, owner);
  expect(base.worker.probeCount).toBe(2);
  base.store.close();
});

test("probe exhaustion reports a bounded exact retry-after", async () => {
  let now = 10_000;
  const base = setup({ now: () => now });
  await base.runtime.recover();
  const request = create(ProbeHarnessRequestSchema, { harnessRef: "openai.codex-app-server" });
  for (let launch = 0; launch < 6; launch += 1) {
    base.runtime.invalidateProbeTruth();
    await base.runtime.probeHarness(request, owner);
    now += 1_000;
  }
  base.runtime.invalidateProbeTruth();
  await expect(base.runtime.probeHarness(request, owner)).rejects.toMatchObject({
    code: "RESOURCE_EXHAUSTED",
    retryAfterMilliseconds: 54_000,
  });
  base.store.close();
});

test("presence callback failures append one bounded privacy-shaped denial audit", async () => {
  const base = setup({ authorizeBegin: () => { throw new Error("private provider failure"); } });
  await base.runtime.recover();
  await expect(base.runtime.beginHarnessAuthentication(beginRequest("denied-audit"), owner))
    .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  base.store.close();

  const database = new Database(base.path, { readonly: true, strict: true });
  expect(database.query(`
    SELECT decision_ref, authorization_method_ref FROM harness_enrollment_audit
  `).get()).toEqual({
    decision_ref: "deny",
    authorization_method_ref: "authorization.unavailable/1",
  });
  database.close(false);
});

test("account probe alone cannot claim READY before Task 4.5 activation revalidation", async () => {
  const base = setup();
  await base.runtime.recover();
  const response = await base.runtime.probeHarness(create(
    ProbeHarnessRequestSchema,
    { harnessRef: "openai.codex-app-server" },
  ), owner);
  expect(response.harness?.state).toBe(HarnessState.NEEDS_AUTH);
  base.store.close();
});
