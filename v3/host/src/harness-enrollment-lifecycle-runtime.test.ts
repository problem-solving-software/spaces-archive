import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { create } from "@bufbuild/protobuf";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BeginHarnessAuthenticationRequestSchema } from
  "../../sdk/ts/src/gen/spaces/v1/harness_service_pb.ts";
import type { CodexWorkerControl } from "../../shared/ts/codex-enrollment-state.ts";
import type {
  DurableGrantExpiryResult,
  DurableGrantRevocationResult,
} from "./durable-space-ledger.ts";
import { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { composeHarnessGrantLifecycle } from "./harness-enrollment-lifecycle.ts";
import {
  type HarnessRuntimeAdmission,
  HarnessServiceRuntime,
} from "./harness-service-runtime.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const owner = {
  principalUid: "prn_0198f600-0000-7000-8000-000000000001",
  sessionUid: "ses_0198f600-0000-7000-8000-000000000002",
  clientUid: "cli_0198f600-0000-7000-8000-000000000003",
} as const;
const GOVERNING_GRANT_UID = "grt_0198f600000070008000000000000004";
const UNRELATED_GRANT_UID = "grt_0198f600000070008000000000000005";

function deferred<T>() {
  let resolve!: (value: T) => void;
  return {
    promise: new Promise<T>((complete) => { resolve = complete; }),
    resolve,
  };
}

class LifecycleWorker implements CodexWorkerControl {
  beginCount = 0;
  cancelCount = 0;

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
    return { ...request, reaped: true };
  }

  async poll(request: Parameters<CodexWorkerControl["poll"]>[0]) {
    return {
      generation: request.generation,
      authenticationRef: request.authenticationRef,
      state: "CANCELLED" as const,
      reaped: true as const,
      accountPresent: false as const,
    };
  }

  async probeAccount() {
    return { accountPresent: false };
  }
}

function admission(grantUid = GOVERNING_GRANT_UID): HarnessRuntimeAdmission {
  return {
    localOwner: true,
    freshPresence: true,
    grant: "allow",
    localOwnerPrincipalUid: owner.principalUid,
    governingGrantUid: grantUid,
  };
}

function begin(key: string) {
  return create(BeginHarnessAuthenticationRequestSchema, {
    harnessRef: "openai.codex-app-server",
    modeRef: "auth.host_login",
    idempotencyKey: key,
  });
}

function revocation(grantUid: string): DurableGrantRevocationResult {
  return {
    response: { grant: { grantUid } },
  } as unknown as DurableGrantRevocationResult;
}

function expiry(...grantUids: string[]): DurableGrantExpiryResult {
  return { expiredGrantUids: grantUids } as unknown as DurableGrantExpiryResult;
}

function setup(authorizeBegin: () => HarnessRuntimeAdmission | Promise<HarnessRuntimeAdmission>) {
  const root = mkdtempSync(join(tmpdir(), "spaces-harness-lifecycle-"));
  roots.push(root);
  const path = join(root, "host.sqlite3");
  new DurableSpaceLedgerRepository(path).close();
  const store = new DurableHarnessEnrollmentStore(path);
  const worker = new LifecycleWorker();
  const runtime = new HarnessServiceRuntime({
    store,
    worker,
    sealSha256: new Uint8Array(32).fill(6),
    layout: { state: "ready" },
    installationTrusted: true,
    authorizeRead: () => ({ grant: "allow" }),
    authorizeBegin: () => authorizeBegin(),
    authorizeCancel: async () => ({ localOwner: true, freshPresence: false, grant: "allow" }),
    recordActivation: async () => ({ activated: true }),
  });
  const delivered: string[] = [];
  const base = {
    revokeGrant: () => revocation(GOVERNING_GRANT_UID),
    adoptGrantRevocation: () => {},
    adoptGrantExpiry: () => {},
    deliverGrantRevocation: async () => {
      delivered.push("revoke");
      return [];
    },
    deliverGrantExpiry: async () => {
      delivered.push("expiry");
      return [];
    },
  };
  return {
    path,
    store,
    worker,
    runtime,
    delivered,
    lifecycle: composeHarnessGrantLifecycle(base as never, runtime),
  };
}

test("composed revocation adopt fences a matching delayed Begin before operation 20", async () => {
  const gate = deferred<HarnessRuntimeAdmission>();
  let nextAdmission: HarnessRuntimeAdmission | Promise<HarnessRuntimeAdmission> = gate.promise;
  const base = setup(() => nextAdmission);
  await base.runtime.recover();

  const begun = base.runtime.beginHarnessAuthentication(begin("adopt-revoke"), owner);
  await Promise.resolve();
  const rejection = begun.then(
    () => { throw new Error("revoked Begin unexpectedly succeeded"); },
    (error: unknown) => error,
  );
  const result = revocation(GOVERNING_GRANT_UID);
  base.lifecycle.adoptGrantRevocation(result);
  gate.resolve(admission());

  expect(await rejection).toMatchObject({ code: "PERMISSION_DENIED" });
  expect(base.worker.beginCount).toBe(0);
  expect(base.store.activeBinding()).toBeUndefined();
  expect(base.delivered).toEqual([]);
  const database = new Database(base.path, { readonly: true, strict: true });
  expect(database.query("SELECT decision_ref FROM harness_enrollment_audit").all())
    .toEqual([{ decision_ref: "deny" }]);
  database.close(false);
  await base.lifecycle.deliverGrantRevocation(result);
  expect(base.worker.cancelCount).toBe(0);
  nextAdmission = admission(UNRELATED_GRANT_UID);
  await expect(base.runtime.beginHarnessAuthentication(begin("fresh-after-revoke"), owner))
    .resolves.toBeDefined();
  expect(base.worker.beginCount).toBe(1);
  base.store.close();
});

test("composed expiry adopt fences matching delayed Begin but not an unrelated Grant", async () => {
  const matchingGate = deferred<HarnessRuntimeAdmission>();
  const matching = setup(() => matchingGate.promise);
  await matching.runtime.recover();
  const expired = matching.runtime.beginHarnessAuthentication(begin("adopt-expiry"), owner);
  await Promise.resolve();
  const expiredRejection = expired.then(
    () => { throw new Error("expired Begin unexpectedly succeeded"); },
    (error: unknown) => error,
  );
  matching.lifecycle.adoptGrantExpiry(expiry(GOVERNING_GRANT_UID));
  matchingGate.resolve(admission());
  expect(await expiredRejection).toMatchObject({ code: "PERMISSION_DENIED" });
  expect(matching.worker.beginCount).toBe(0);
  expect(matching.store.activeBinding()).toBeUndefined();
  matching.store.close();

  const unrelatedGate = deferred<HarnessRuntimeAdmission>();
  const unrelated = setup(() => unrelatedGate.promise);
  await unrelated.runtime.recover();
  const allowed = unrelated.runtime.beginHarnessAuthentication(begin("unrelated-expiry"), owner);
  await Promise.resolve();
  unrelated.lifecycle.adoptGrantExpiry(expiry(UNRELATED_GRANT_UID));
  unrelatedGate.resolve(admission());
  await expect(allowed).resolves.toBeDefined();
  expect(unrelated.worker.beginCount).toBe(1);
  unrelated.store.close();
});

test("composed delivery retains sole asynchronous cleanup ownership for an active flow", async () => {
  const base = setup(() => admission());
  await base.runtime.recover();
  await base.runtime.beginHarnessAuthentication(begin("active-revoke"), owner);
  const result = revocation(GOVERNING_GRANT_UID);

  base.lifecycle.adoptGrantRevocation(result);
  expect(base.worker.cancelCount).toBe(0);
  expect(base.store.activeBinding()).toBeDefined();

  await base.lifecycle.deliverGrantRevocation(result);
  expect(base.worker.cancelCount).toBe(1);
  expect(base.store.activeBinding()).toBeUndefined();
  await base.lifecycle.deliverGrantRevocation(result);
  expect(base.worker.cancelCount).toBe(1);
  base.store.close();
});
