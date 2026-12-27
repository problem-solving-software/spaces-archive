import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function databasePath(): string {
  const root = mkdtempSync(join(tmpdir(), "spaces-harness-schema-"));
  roots.push(root);
  const path = join(root, "host.sqlite3");
  new DurableSpaceLedgerRepository(path).close();
  return path;
}

test("schema v85 rejects a replaced Harness enrollment immutability trigger", () => {
  const path = databasePath();
  const database = new Database(path, { strict: true });
  database.exec(`
    DROP TRIGGER harness_enrollment_flow_binding_immutable;
    CREATE TRIGGER harness_enrollment_flow_binding_immutable
    AFTER UPDATE ON harness_enrollment_flows BEGIN SELECT 1; END;
  `);
  database.close(false);

  expect(() => new DurableSpaceLedgerRepository(path)).toThrow(
    "schema v81 Harness enrollment trigger is invalid",
  );
});

test("schema v85 rejects an unexpected Harness enrollment table column", () => {
  const path = databasePath();
  const database = new Database(path, { strict: true });
  database.exec("ALTER TABLE harness_enrollment_audit ADD COLUMN leaked_value TEXT");
  database.close(false);

  expect(() => new DurableSpaceLedgerRepository(path)).toThrow(
    "schema v81 Harness enrollment table is invalid",
  );
});

test("schema v85 rejects a same-name non-unique active-slot index", () => {
  const path = databasePath();
  const database = new Database(path, { strict: true });
  database.exec(`
    DROP INDEX harness_enrollment_active_slot;
    CREATE INDEX harness_enrollment_active_slot
      ON harness_enrollment_flows((1)) WHERE state IN (1, 2, 4, 5);
  `);
  database.close(false);

  expect(() => new DurableSpaceLedgerRepository(path)).toThrow(
    "schema v81 Harness enrollment index is invalid",
  );
});

test("schema v85 rejects an omitted security-critical table constraint", () => {
  const path = databasePath();
  const database = new Database(path, { strict: true });
  database.exec(`
    DROP TRIGGER harness_enrollment_audit_update;
    DROP TRIGGER harness_enrollment_audit_delete;
    ALTER TABLE harness_enrollment_audit RENAME TO harness_enrollment_audit_old;
    CREATE TABLE harness_enrollment_audit (
      audit_sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      principal_uid TEXT NOT NULL CHECK(length(principal_uid) > 0),
      session_uid TEXT NOT NULL CHECK(length(session_uid) > 0),
      client_uid TEXT,
      method TEXT NOT NULL CHECK(length(method) > 0),
      request_sha256 BLOB NOT NULL CHECK(length(request_sha256) = 32),
      authorization_method_ref TEXT NOT NULL CHECK(length(authorization_method_ref) > 0),
      decision_ref TEXT NOT NULL,
      consumed_at_ms INTEGER NOT NULL CHECK(consumed_at_ms > 0),
      CHECK(client_uid IS NULL OR length(client_uid) > 0)
    ) STRICT;
    DROP TABLE harness_enrollment_audit_old;
    CREATE TRIGGER harness_enrollment_audit_update
    BEFORE UPDATE ON harness_enrollment_audit BEGIN
      SELECT RAISE(ABORT, 'Harness enrollment audit is append-only');
    END;
    CREATE TRIGGER harness_enrollment_audit_delete
    BEFORE DELETE ON harness_enrollment_audit BEGIN
      SELECT RAISE(ABORT, 'Harness enrollment audit is append-only');
    END;
  `);
  database.close(false);

  expect(() => new DurableSpaceLedgerRepository(path)).toThrow(
    "schema v81 Harness enrollment table is invalid",
  );
});

test("schema v85 measures protocol text bounds in UTF-8 bytes", () => {
  const path = databasePath();
  const database = new Database(path, { readonly: true, strict: true });
  const sql = (database.query(`
    SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'harness_enrollment_flows'
  `).get() as { sql: string }).sql.toLowerCase().replace(/\s+/g, " ");
  expect(sql).toContain("length(cast(account_display_name as blob)) <= 256");
  database.close(false);

  const store = new DurableHarnessEnrollmentStore(path);
  const { generation } = store.allocateFlow({
    harnessRef: "openai.codex-app-server",
    principalUid: "prn_0198f600-0000-7000-8000-000000000001",
    sessionUid: "ses_0198f600-0000-7000-8000-000000000002",
    method: "spaces.v1.HarnessService.BeginHarnessAuthentication",
    idempotencyKey: "utf8-bound",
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
  expect(() => store.commitTerminalProjection({
    generation,
    terminalState: "COMPLETED",
    accountPresent: true,
    accountDisplayName: "😀".repeat(65),
    updatedAtMilliseconds: 3,
  })).toThrow();
  store.close();
});
