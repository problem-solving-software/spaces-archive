import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CodexWorkerControl } from "../../shared/ts/codex-enrollment-state.ts";
import { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { recoverHarnessEnrollments } from "./harness-enrollment-recovery.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function storeWithActiveFlow(): DurableHarnessEnrollmentStore {
  const root = mkdtempSync(join(tmpdir(), "spaces-harness-recovery-validation-"));
  roots.push(root);
  const path = join(root, "host.sqlite3");
  new DurableSpaceLedgerRepository(path).close();
  const store = new DurableHarnessEnrollmentStore(path);
  const { generation } = store.allocateFlow({
    harnessRef: "openai.codex-app-server",
    principalUid: "prn_0198f600-0000-7000-8000-000000000001",
    sessionUid: "ses_0198f600-0000-7000-8000-000000000002",
    method: "spaces.v1.HarnessService.BeginHarnessAuthentication",
    idempotencyKey: "invalid-terminal",
    request: new Uint8Array([1]),
    expiresAtMilliseconds: 10_000,
    createdAtMilliseconds: 1,
  });
  store.commitBeginResponse({
    generation,
    authenticationRef: "worker-flow-invalid-terminal",
    response: new Uint8Array([2]),
    expiresAtMilliseconds: 10_000,
    updatedAtMilliseconds: 2,
    flowPhaseRef: "waiting_for_user",
  });
  return store;
}

const invalidTerminalBodies = [
  ["COMPLETED without an account", {
    state: "COMPLETED", reaped: true, accountPresent: false,
  }],
  ["terminal display metadata outside COMPLETED", {
    state: "CANCELLED", reaped: true, accountPresent: false, accountDisplayName: "Forbidden",
  }],
  ["failure metadata outside FAILED", {
    state: "COMPLETED", reaped: true, accountPresent: true,
    failureReason: "provider_login_failed",
  }],
  ["an unregistered FAILED reason", {
    state: "FAILED", reaped: true, accountPresent: false, failureReason: "unknown_failure",
  }],
] as const;

for (const [name, body] of invalidTerminalBodies) {
  test(`recovery rejects ${name} before durable terminal commit`, async () => {
    const store = storeWithActiveFlow();
    const worker: CodexWorkerControl = {
      begin: async () => { throw new Error("not used"); },
      cancel: async (request) => ({ ...request, reaped: true }),
      poll: async (request) => ({
        generation: request.generation,
        authenticationRef: request.authenticationRef,
        ...body,
      }) as never,
      probeAccount: async () => ({ accountPresent: false }),
    };
    await expect(recoverHarnessEnrollments(store, worker, () => 3)).rejects.toThrow(
      "enrollment terminal result is invalid",
    );
    expect(store.recoveryRequired()).toBe(true);
    store.close();
  });
}
