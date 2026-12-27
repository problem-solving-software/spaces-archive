import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { create } from "@bufbuild/protobuf";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BeginHarnessAuthenticationRequestSchema,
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
  HarnessServiceRuntime,
} from "./harness-service-runtime.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const owner = {
  principalUid: "prn_0198f400-0000-7000-8000-000000000001",
  sessionUid: "ses_0198f400-0000-7000-8000-000000000002",
  clientUid: "cli_0198f400-0000-7000-8000-000000000003",
} as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  return {
    promise: new Promise<T>((complete, fail) => { resolve = complete; reject = fail; }),
    resolve,
    reject,
  };
}

class ConcurrencyWorker implements CodexWorkerControl {
  beginCount = 0;
  cancelCount = 0;
  pollCount = 0;
  cancelBarrier: Promise<void> | undefined;
  pollBarrier: Promise<void> | undefined;
  failPoll = false;

  async begin(request: Parameters<CodexWorkerControl["begin"]>[0]) {
    this.beginCount += 1;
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
    return { ...request, reaped: true };
  }

  async poll(request: Parameters<CodexWorkerControl["poll"]>[0]) {
    this.pollCount += 1;
    if (this.pollBarrier !== undefined) await this.pollBarrier;
    if (this.failPoll) throw new Error("poll unavailable");
    return {
      generation: request.generation,
      authenticationRef: request.authenticationRef,
      state: "CANCELLED" as const,
      reaped: true as const,
      accountPresent: false as const,
    } satisfies CodexWorkerPollResult;
  }

  async probeAccount() {
    return { accountPresent: false };
  }
}

function setup(authorizeBegin: () => HarnessRuntimeAdmission | Promise<HarnessRuntimeAdmission>) {
  const root = mkdtempSync(join(tmpdir(), "spaces-harness-concurrency-"));
  roots.push(root);
  const path = join(root, "host.sqlite3");
  new DurableSpaceLedgerRepository(path).close();
  const store = new DurableHarnessEnrollmentStore(path);
  const worker = new ConcurrencyWorker();
  const runtime = new HarnessServiceRuntime({
    store,
    worker,
    sealSha256: new Uint8Array(32).fill(4),
    layout: { state: "ready" },
    installationTrusted: true,
    authorizeRead: () => ({ grant: "allow" }),
    authorizeBegin: () => authorizeBegin(),
    authorizeCancel: async () => ({ localOwner: true, freshPresence: false, grant: "allow" }),
    recordActivation: async () => ({ activated: true }),
  });
  return { path, runtime, store, worker };
}

const FIRST_GRANT_UID = "grt_0198f400000070008000000000000004";
const SECOND_GRANT_UID = "grt_0198f400000070008000000000000005";
const admission: HarnessRuntimeAdmission = {
  localOwner: true,
  freshPresence: true,
  grant: "allow",
  localOwnerPrincipalUid: owner.principalUid,
  governingGrantUid: FIRST_GRANT_UID,
};

function begin(key: string, modeRef = "auth.host_login") {
  return create(BeginHarnessAuthenticationRequestSchema, {
    harnessRef: "openai.codex-app-server",
    modeRef,
    idempotencyKey: key,
  });
}

test("concurrent exact Begins join one delayed authorization and Worker launch", async () => {
  const gate = deferred<HarnessRuntimeAdmission>();
  let authorizationCount = 0;
  const base = setup(() => { authorizationCount += 1; return gate.promise; });
  await base.runtime.recover();

  const first = base.runtime.beginHarnessAuthentication(begin("same"), owner);
  const duplicate = base.runtime.beginHarnessAuthentication(begin("same"), owner);
  gate.resolve(admission);

  const [left, right] = await Promise.all([first, duplicate]);
  expect(right).toEqual(left);
  expect(authorizationCount).toBe(1);
  expect(base.worker.beginCount).toBe(1);
  base.store.close();
});

test("conflicting Begin cannot replace or clear a delayed operation context", async () => {
  const gate = deferred<HarnessRuntimeAdmission>();
  const base = setup(() => gate.promise);
  await base.runtime.recover();

  const first = base.runtime.beginHarnessAuthentication(begin("conflict"), owner);
  await Promise.resolve();
  await expect(base.runtime.beginHarnessAuthentication(
    begin("conflict", "auth.api_key"),
    owner,
  )).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  gate.resolve(admission);

  await expect(first).resolves.toBeDefined();
  expect(base.worker.beginCount).toBe(1);
  base.store.close();
});

test("concurrent recovery callers join one blocked cleanup chain", async () => {
  const base = setup(() => admission);
  base.store.allocateFlow({
    harnessRef: "openai.codex-app-server",
    principalUid: owner.principalUid,
    sessionUid: owner.sessionUid,
    method: HARNESS_METHODS.begin,
    idempotencyKey: "recover-cancel",
    request: new Uint8Array([1]),
    expiresAtMilliseconds: 50_000,
    createdAtMilliseconds: 1,
  });
  const gate = deferred<void>();
  base.worker.cancelBarrier = gate.promise;

  const first = base.runtime.recover();
  const joined = base.runtime.recover();
  for (let turn = 0; turn < 10 && base.worker.cancelCount === 0; turn += 1) await Promise.resolve();
  expect(base.worker.cancelCount).toBe(1);
  gate.resolve();
  await expect(Promise.all([first, joined])).resolves.toEqual([1, 1]);
  base.store.close();
});

test("concurrent terminal recovery joins one blocked poll and failure remains retryable", async () => {
  const base = setup(() => admission);
  const { generation } = base.store.allocateFlow({
    harnessRef: "openai.codex-app-server",
    principalUid: owner.principalUid,
    sessionUid: owner.sessionUid,
    method: HARNESS_METHODS.begin,
    idempotencyKey: "recover-poll",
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
    terminalState: "CANCELLED",
    accountPresent: false,
    updatedAtMilliseconds: 3,
  });
  const gate = deferred<void>();
  base.worker.pollBarrier = gate.promise;
  base.worker.failPoll = true;

  const first = base.runtime.recover();
  const joined = base.runtime.recover();
  for (let turn = 0; turn < 10 && base.worker.pollCount === 0; turn += 1) await Promise.resolve();
  expect(base.worker.pollCount).toBe(1);
  gate.resolve();
  await expect(Promise.all([first, joined])).rejects.toMatchObject({ code: "UNAVAILABLE" });
  expect(base.runtime.isRecovered()).toBe(false);

  base.worker.pollBarrier = undefined;
  base.worker.failPoll = false;
  await expect(base.runtime.recover()).resolves.toBe(1);
  expect(base.runtime.isRecovered()).toBe(true);
  base.store.close();
});

test("matching Grant cutoff fences delayed admission before allocation and permits a fresh successor", async () => {
  const gate = deferred<HarnessRuntimeAdmission>();
  let authorizationCount = 0;
  const successorAdmission: HarnessRuntimeAdmission = {
    ...admission,
    governingGrantUid: SECOND_GRANT_UID,
  };
  const base = setup(() => {
    authorizationCount += 1;
    return authorizationCount === 1 ? gate.promise : successorAdmission;
  });
  await base.runtime.recover();

  const stale = base.runtime.beginHarnessAuthentication(begin("cutoff-stale"), owner);
  for (let turn = 0; turn < 10 && authorizationCount === 0; turn += 1) await Promise.resolve();
  expect(authorizationCount).toBe(1);
  const cutoff = base.runtime.cutoffGoverningGrant(FIRST_GRANT_UID);
  const staleRejection = stale.then(
    () => { throw new Error("stale Begin unexpectedly succeeded"); },
    (error: unknown) => error,
  );
  gate.resolve(admission);

  await expect(cutoff).resolves.toBe(true);
  expect(await staleRejection).toMatchObject({ code: "UNAVAILABLE" });
  expect(base.worker.beginCount).toBe(0);
  expect(base.store.activeBinding()).toBeUndefined();

  await expect(base.runtime.beginHarnessAuthentication(begin("cutoff-successor"), owner))
    .resolves.toBeDefined();
  expect(base.worker.beginCount).toBe(1);
  expect(base.store.activeBinding()).toMatchObject({ governingGrantUid: SECOND_GRANT_UID });
  base.store.close();
});

test("unrelated Grant cutoff does not poison delayed admission", async () => {
  const gate = deferred<HarnessRuntimeAdmission>();
  const base = setup(() => gate.promise);
  await base.runtime.recover();

  const begun = base.runtime.beginHarnessAuthentication(begin("cutoff-unrelated"), owner);
  await Promise.resolve();
  const cutoff = base.runtime.cutoffGoverningGrant(SECOND_GRANT_UID);
  gate.resolve(admission);

  await expect(cutoff).resolves.toBe(false);
  await expect(begun).resolves.toBeDefined();
  expect(base.worker.beginCount).toBe(1);
  expect(base.store.activeBinding()).toMatchObject({ governingGrantUid: FIRST_GRANT_UID });
  base.store.close();
});

test("pending successor cannot mask the active flow governing Grant cutoff", async () => {
  const gate = deferred<HarnessRuntimeAdmission>();
  let authorizationCount = 0;
  const base = setup(() => {
    authorizationCount += 1;
    return authorizationCount === 1 ? admission : gate.promise;
  });
  await base.runtime.recover();
  await base.runtime.beginHarnessAuthentication(begin("active-first"), owner);

  const successor = base.runtime.beginHarnessAuthentication(begin("pending-successor"), owner);
  const successorRejection = successor.then(
    () => { throw new Error("pending successor unexpectedly succeeded"); },
    (error: unknown) => error,
  );
  for (let turn = 0; turn < 10 && authorizationCount < 2; turn += 1) await Promise.resolve();
  expect(authorizationCount).toBe(2);
  const cutoff = base.runtime.cutoffGoverningGrant(FIRST_GRANT_UID);
  gate.resolve({ ...admission, governingGrantUid: SECOND_GRANT_UID });

  await expect(cutoff).resolves.toBe(true);
  expect(await successorRejection).toMatchObject({ code: "UNAVAILABLE" });
  expect(base.worker.cancelCount).toBe(1);
  await expect(base.runtime.beginHarnessAuthentication(begin("fresh-successor"), owner))
    .resolves.toBeDefined();
  expect(base.store.activeBinding()).toMatchObject({ governingGrantUid: SECOND_GRANT_UID });
  base.store.close();
});

for (const invalidGrantUid of [undefined, "grant-current", "grt_0198f400000060008000000000000004"]) {
  test(`allowed Begin denies and audits invalid governing Grant ${String(invalidGrantUid)}`, async () => {
    const base = setup(() => ({
      localOwner: true,
      freshPresence: true,
      grant: "allow",
      localOwnerPrincipalUid: owner.principalUid,
      ...(invalidGrantUid === undefined ? {} : { governingGrantUid: invalidGrantUid }),
    } as HarnessRuntimeAdmission));
    await base.runtime.recover();

    await expect(base.runtime.beginHarnessAuthentication(begin("invalid-grant"), owner))
      .rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(base.worker.beginCount).toBe(0);
    expect(base.store.activeBinding()).toBeUndefined();
    base.store.close();

    const database = new Database(base.path, { readonly: true, strict: true });
    expect(database.query("SELECT decision_ref FROM harness_enrollment_audit").get())
      .toEqual({ decision_ref: "deny" });
    database.close(false);
  });
}
