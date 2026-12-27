import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type TerminalInput = Parameters<DurableHarnessEnrollmentStore["commitTerminalProjection"]>[0];
const baseline = {
  terminalState: "COMPLETED",
  accountPresent: true,
  accountDisplayName: "Local Account",
  updatedAtMilliseconds: 3,
} as const;

function storeWithTerminal(): {
  store: DurableHarnessEnrollmentStore;
  generation: number;
  path: string;
} {
  const root = mkdtempSync(join(tmpdir(), "spaces-harness-terminal-replay-"));
  roots.push(root);
  const path = join(root, "host.sqlite3");
  new DurableSpaceLedgerRepository(path).close();
  const store = new DurableHarnessEnrollmentStore(path);
  const { generation } = store.allocateFlow({
    harnessRef: "openai.codex-app-server",
    principalUid: "prn_0198f500-0000-7000-8000-000000000001",
    sessionUid: "ses_0198f500-0000-7000-8000-000000000002",
    method: "spaces.v1.HarnessService.BeginHarnessAuthentication",
    idempotencyKey: "terminal-exact",
    request: new Uint8Array([1]),
    expiresAtMilliseconds: 50_000,
    createdAtMilliseconds: 1,
  });
  store.commitBeginResponse({
    generation,
    authenticationRef: "worker-flow-1",
    response: new Uint8Array([2]),
    expiresAtMilliseconds: 50_000,
    updatedAtMilliseconds: 2,
    flowPhaseRef: "waiting_for_user",
  });
  store.commitTerminalProjection({ generation, ...baseline });
  return { store, generation, path };
}

const drifts: ReadonlyArray<{ readonly field: string; readonly value: Omit<TerminalInput, "generation"> }> = [
  { field: "terminal state/phase", value: { ...baseline, terminalState: "FAILED", accountPresent: false, failureReasonRef: "worker_unavailable" } },
  { field: "account presence", value: { ...baseline, accountPresent: false } },
  { field: "account display", value: { ...baseline, accountDisplayName: "Changed Account" } },
  { field: "failure reason", value: { ...baseline, failureReasonRef: "worker_unavailable" } },
];

for (const drift of drifts) {
  test(`terminal replay rejects ${drift.field} drift`, () => {
    const { store, generation } = storeWithTerminal();
    expect(() => store.commitTerminalProjection({ generation, ...drift.value }))
      .toThrow("terminal projection conflicts");
    store.close();
  });
}

test("terminal replay accepts an exact projection with a later observation time", () => {
  const { store, generation } = storeWithTerminal();
  expect(() => store.commitTerminalProjection({
    generation,
    ...baseline,
    updatedAtMilliseconds: 10,
  })).not.toThrow();
  store.close();
});

for (const tamper of [
  { field: "state", sql: "UPDATE harness_enrollment_flows SET state = 3" },
  { field: "phase", sql: "UPDATE harness_enrollment_flows SET flow_phase_ref = 'cancelled'" },
  { field: "reap", sql: "UPDATE harness_enrollment_flows SET reaped = 0", ignoresChecks: true },
] as const) {
  test(`terminal replay rejects persisted ${tamper.field} drift`, () => {
    const base = storeWithTerminal();
    base.store.close();
    const database = new Database(base.path, { strict: true });
    if ("ignoresChecks" in tamper) database.exec("PRAGMA ignore_check_constraints = ON");
    database.exec(tamper.sql);
    database.close(false);

    const reopened = new DurableHarnessEnrollmentStore(base.path);
    expect(() => reopened.commitTerminalProjection({ generation: base.generation, ...baseline }))
      .toThrow("terminal projection conflicts");
    reopened.close();
  });
}
