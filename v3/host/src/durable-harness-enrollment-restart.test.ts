import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import {
  DurableHarnessEnrollmentStore,
} from "./durable-harness-enrollment-store.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("schema v85 creates the focused durable harness-enrollment journal and boot counter", () => {
  const root = mkdtempSync(join(tmpdir(), "spaces-harness-enrollment-"));
  roots.push(root);
  const path = join(root, "ledger.sqlite");
  const repository = new DurableSpaceLedgerRepository(path);
  repository.close();

  const database = new Database(path, { readonly: true, strict: true });
  expect((database.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(87);
  const tables = new Set((database.query(
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  ).all() as Array<{ name: string }>).map(({ name }) => name));
  expect(tables).toContain("harness_enrollment_flows");
  expect(tables).toContain("harness_enrollment_idempotency");
  expect(tables).toContain("harness_enrollment_audit");
  expect(tables).toContain("host_boot_generations");
  database.close(false);
});

test("schema v81 migrates intelligence executions and boot generation exactly once", () => {
  const root = mkdtempSync(join(tmpdir(), "spaces-harness-enrollment-"));
  roots.push(root);
  const path = join(root, "ledger.sqlite");
  const first = new DurableSpaceLedgerRepository(path);
  first.close();
  const seeded = new Database(path);
  seeded.query("DROP TABLE host_boot_generations").run();
  seeded.exec("PRAGMA user_version = 81");
  seeded.close(false);
  const migrated = new DurableSpaceLedgerRepository(path);
  expect((new Database(path).query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(87);
  const verification = new Database(path);
  expect(verification.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'intelligence_turn_executions'").get()).toBeDefined();
  verification.close(false);
  migrated.close();
  const reopened = new DurableSpaceLedgerRepository(path);
  expect(reopened.hostGeneration).toBe(2n);
  reopened.close();
});

test("unfinished enrollment survives restart and becomes an explicit teardown obligation", () => {
  const root = mkdtempSync(join(tmpdir(), "spaces-harness-enrollment-"));
  roots.push(root);
  const path = join(root, "ledger.sqlite");
  new DurableSpaceLedgerRepository(path).close();

  const first = new DurableHarnessEnrollmentStore(path);
  const allocated = first.allocateFlow({
    harnessRef: "openai.codex-app-server",
    principalUid: "prn_0198f000-0000-7000-8000-000000000001",
    sessionUid: "ses_0198f000-0000-7000-8000-000000000002",
    clientUid: "cli_0198f000-0000-7000-8000-000000000003",
    governingGrantUid: "grt_0198f000-0000-7000-8000-000000000004",
    method: "spaces.v1.HarnessService.BeginHarnessAuthentication",
    idempotencyKey: "begin-1",
    request: new Uint8Array([1, 2, 3]),
    expiresAtMilliseconds: 10_000,
    createdAtMilliseconds: 1_000,
  });
  expect(allocated.generation).toBe(1);
  first.commitBeginResponse({
    generation: allocated.generation,
    authenticationRef: "worker-flow-1",
    response: new Uint8Array([4, 5, 6]),
    expiresAtMilliseconds: 9_000,
    updatedAtMilliseconds: 1_100,
    flowPhaseRef: "waiting_for_user",
  });
  first.close();

  const restarted = new DurableHarnessEnrollmentStore(path);
  expect(restarted.recoveryRequired()).toBe(true);
  const obligations = restarted.prepareRecovery(2_000);
  expect(obligations).toEqual([{
    generation: 1,
    harnessRef: "openai.codex-app-server",
    authenticationRef: "worker-flow-1",
  }]);
  expect(restarted.recoveryRequired()).toBe(true);
  restarted.commitCleanup({
    generation: 1,
    terminalState: "CANCELLED",
    updatedAtMilliseconds: 2_100,
  });
  expect(restarted.recoveryRequired()).toBe(false);
  restarted.close();
});

test("Claude provider identity survives active-binding and recovery reopen", () => {
  const root = mkdtempSync(join(tmpdir(), "spaces-harness-enrollment-"));
  roots.push(root);
  const path = join(root, "ledger.sqlite");
  new DurableSpaceLedgerRepository(path).close();
  const first = new DurableHarnessEnrollmentStore(path);
  const { generation } = first.allocateFlow({
    harnessRef: "anthropic.claude-code",
    principalUid: "prn_0198f000-0000-7000-8000-000000000021",
    sessionUid: "ses_0198f000-0000-7000-8000-000000000022",
    method: "spaces.v1.HarnessService.BeginHarnessAuthentication",
    idempotencyKey: "begin-claude-reopen",
    request: new Uint8Array([11, 12]),
    expiresAtMilliseconds: 10_000,
    createdAtMilliseconds: 1_000,
  });
  expect(first.activeBinding()).toMatchObject({
    generation, harnessRef: "anthropic.claude-code",
  });
  first.commitBeginResponse({
    generation,
    authenticationRef: "claude-worker-flow-1",
    response: new Uint8Array([13, 14]),
    expiresAtMilliseconds: 9_000,
    updatedAtMilliseconds: 1_100,
    flowPhaseRef: "waiting_for_user",
  });
  first.close();

  const reopened = new DurableHarnessEnrollmentStore(path);
  expect(reopened.activeBinding()).toMatchObject({
    generation, harnessRef: "anthropic.claude-code",
  });
  expect(reopened.prepareRecovery(2_000)).toEqual([{
    generation,
    harnessRef: "anthropic.claude-code",
    authenticationRef: "claude-worker-flow-1",
  }]);
  expect(reopened.allocateTransientGeneration()).toBe(2);
  reopened.close();
});

test("durable replay binds Principal, method, key, exact request, and exact response", () => {
  const root = mkdtempSync(join(tmpdir(), "spaces-harness-enrollment-"));
  roots.push(root);
  const path = join(root, "ledger.sqlite");
  new DurableSpaceLedgerRepository(path).close();
  const store = new DurableHarnessEnrollmentStore(path);
  const binding = {
    harnessRef: "openai.codex-app-server",
    principalUid: "prn_0198f000-0000-7000-8000-000000000011",
    sessionUid: "ses_0198f000-0000-7000-8000-000000000012",
    method: "spaces.v1.HarnessService.BeginHarnessAuthentication",
    idempotencyKey: "begin-replay",
    request: new Uint8Array([7, 8]),
    expiresAtMilliseconds: 20_000,
    createdAtMilliseconds: 3_000,
  } as const;
  const { generation } = store.allocateFlow(binding);
  store.commitBeginResponse({
    generation,
    authenticationRef: "worker-flow-replay",
    response: new Uint8Array([9, 10]),
    expiresAtMilliseconds: 19_000,
    updatedAtMilliseconds: 3_100,
    flowPhaseRef: "waiting_for_user",
  });
  expect(store.replay(binding.principalUid, binding.method, binding.idempotencyKey, binding.request))
    .toEqual({ generation, response: new Uint8Array([9, 10]) });
  expect(() => store.replay(
    binding.principalUid,
    binding.method,
    binding.idempotencyKey,
    new Uint8Array([7, 9]),
  )).toThrow("idempotency key conflicts");
  store.close();
});
