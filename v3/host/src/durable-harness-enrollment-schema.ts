import type { Database } from "bun:sqlite";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";

const TABLE_COLUMNS = {
  harness_enrollment_generation_state: ["singleton", "next_generation"],
  harness_enrollment_flows: [
    "generation", "harness_ref", "principal_uid", "session_uid", "client_uid",
    "governing_grant_uid", "method", "idempotency_key", "request", "response",
    "authentication_ref", "flow_phase_ref", "state", "expires_at_ms", "terminal_state",
    "terminal_account_present", "account_display_name", "failure_reason_ref", "reaped",
    "created_at_ms", "updated_at_ms",
  ],
  harness_enrollment_idempotency: [
    "principal_uid", "method", "idempotency_key", "request", "response", "generation",
    "expires_at_ms",
  ],
  harness_enrollment_cleanup_receipts: [
    "generation", "authentication_ref", "reason_ref", "reaped", "recorded_at_ms",
  ],
  harness_enrollment_audit: [
    "audit_sequence", "principal_uid", "session_uid", "client_uid", "method",
    "request_sha256", "authorization_method_ref", "decision_ref", "consumed_at_ms",
  ],
} as const;

const TABLE_LAYOUTS = {
  harness_enrollment_generation_state:
    "singleton:INTEGER:0:1|next_generation:INTEGER:1:0",
  harness_enrollment_flows:
    "generation:INTEGER:1:1|harness_ref:TEXT:1:0|principal_uid:TEXT:1:0|session_uid:TEXT:1:0|client_uid:TEXT:0:0|governing_grant_uid:TEXT:0:0|method:TEXT:1:0|idempotency_key:TEXT:1:0|request:BLOB:1:0|response:BLOB:0:0|authentication_ref:TEXT:0:0|flow_phase_ref:TEXT:1:0|state:INTEGER:1:0|expires_at_ms:INTEGER:1:0|terminal_state:TEXT:0:0|terminal_account_present:INTEGER:0:0|account_display_name:TEXT:0:0|failure_reason_ref:TEXT:0:0|reaped:INTEGER:1:0|created_at_ms:INTEGER:1:0|updated_at_ms:INTEGER:1:0",
  harness_enrollment_idempotency:
    "principal_uid:TEXT:1:1|method:TEXT:1:2|idempotency_key:TEXT:1:3|request:BLOB:1:0|response:BLOB:1:0|generation:INTEGER:1:0|expires_at_ms:INTEGER:1:0",
  harness_enrollment_cleanup_receipts:
    "generation:INTEGER:1:1|authentication_ref:TEXT:0:0|reason_ref:TEXT:1:0|reaped:INTEGER:1:0|recorded_at_ms:INTEGER:1:0",
  harness_enrollment_audit:
    "audit_sequence:INTEGER:0:1|principal_uid:TEXT:1:0|session_uid:TEXT:1:0|client_uid:TEXT:0:0|method:TEXT:1:0|request_sha256:BLOB:1:0|authorization_method_ref:TEXT:1:0|decision_ref:TEXT:1:0|consumed_at_ms:INTEGER:1:0",
} as const;

const TABLE_CONSTRAINTS = {
  harness_enrollment_generation_state: [
    "singleton integer primary key check(singleton = 1)",
    "next_generation integer not null check(next_generation > 0)",
  ],
  harness_enrollment_flows: [
    "generation integer primary key not null check(generation > 0)",
    "harness_ref text not null check(length(cast(harness_ref as blob)) > 0)",
    "principal_uid text not null check(length(cast(principal_uid as blob)) > 0)",
    "session_uid text not null check(length(cast(session_uid as blob)) > 0)",
    "method text not null check(length(cast(method as blob)) > 0)",
    "idempotency_key text not null check(length(cast(idempotency_key as blob)) > 0)",
    "request blob not null check(length(request) > 0)",
    "flow_phase_ref text not null check(flow_phase_ref in ( 'starting', 'waiting_for_user', 'cancelling', 'verifying_account', 'teardown_required', 'completed', 'cancelled', 'expired', 'failed' ))",
    "state integer not null check(state in (1, 2, 3, 4, 5))",
    "expires_at_ms integer not null check(expires_at_ms > 0)",
    "check(terminal_account_present is null or terminal_account_present in (0, 1))",
    "reaped integer not null check(reaped in (0, 1))",
    "created_at_ms integer not null check(created_at_ms > 0)",
    "updated_at_ms integer not null check(updated_at_ms > 0)",
    "check(response is null or length(response) > 0)",
    "check(authentication_ref is null or (length(cast(authentication_ref as blob)) between 1 and 128))",
    "check(client_uid is null or length(cast(client_uid as blob)) > 0)",
    "check(governing_grant_uid is null or length(cast(governing_grant_uid as blob)) > 0)",
    "check(terminal_state is null or length(cast(terminal_state as blob)) > 0)",
    "check(account_display_name is null or length(cast(account_display_name as blob)) <= 256)",
    "check(failure_reason_ref is null or length(cast(failure_reason_ref as blob)) > 0)",
    "check(state != 1 or response is null)",
    "check(state != 1 or flow_phase_ref in ( 'starting', 'waiting_for_user', 'cancelling', 'verifying_account' ))",
    "check(state != 2 or (response is not null and authentication_ref is not null))",
    "check(state != 3 or (terminal_state is not null and flow_phase_ref in ('completed', 'cancelled', 'expired', 'failed') and reaped = 1))",
    "check(state != 4 or (flow_phase_ref = 'teardown_required' and reaped = 0))",
    "check(state != 5 or (terminal_state is not null and flow_phase_ref in ('completed', 'cancelled', 'expired', 'failed') and reaped = 1))",
  ],
  harness_enrollment_idempotency: [
    "request blob not null check(length(request) > 0)",
    "response blob not null check(length(response) > 0)",
    "generation integer not null unique references harness_enrollment_flows(generation)",
    "expires_at_ms integer not null check(expires_at_ms > 0)",
    "primary key(principal_uid, method, idempotency_key)",
    ") strict, without rowid",
  ],
  harness_enrollment_cleanup_receipts: [
    "generation integer primary key not null references harness_enrollment_flows(generation)",
    "reason_ref text not null check(length(cast(reason_ref as blob)) > 0)",
    "reaped integer not null check(reaped = 1)",
    "recorded_at_ms integer not null check(recorded_at_ms > 0)",
    "check(authentication_ref is null or (length(cast(authentication_ref as blob)) between 1 and 128))",
  ],
  harness_enrollment_audit: [
    "audit_sequence integer primary key autoincrement",
    "principal_uid text not null check(length(cast(principal_uid as blob)) > 0)",
    "session_uid text not null check(length(cast(session_uid as blob)) > 0)",
    "method text not null check(length(cast(method as blob)) > 0)",
    "request_sha256 blob not null check(length(request_sha256) = 32)",
    "authorization_method_ref text not null check(length(cast(authorization_method_ref as blob)) > 0)",
    "decision_ref text not null check(decision_ref in ('allow', 'deny'))",
    "consumed_at_ms integer not null check(consumed_at_ms > 0)",
    "check(client_uid is null or length(cast(client_uid as blob)) > 0)",
  ],
} as const;

const TRIGGERS = {
  harness_enrollment_flow_binding_immutable: "before update of generation, harness_ref, principal_uid, session_uid, client_uid, governing_grant_uid, method, idempotency_key, request, created_at_ms on harness_enrollment_flows begin select raise(abort, 'harness enrollment flow binding is immutable'); end",
  harness_enrollment_flow_delete: "before delete on harness_enrollment_flows begin select raise(abort, 'harness enrollment flows are append-only'); end",
  harness_enrollment_idempotency_update: "before update on harness_enrollment_idempotency begin select raise(abort, 'harness enrollment idempotency is immutable'); end",
  harness_enrollment_idempotency_delete: "before delete on harness_enrollment_idempotency begin select raise(abort, 'harness enrollment idempotency is append-only'); end",
  harness_enrollment_cleanup_receipts_update: "before update on harness_enrollment_cleanup_receipts begin select raise(abort, 'harness enrollment cleanup receipts are immutable'); end",
  harness_enrollment_cleanup_receipts_delete: "before delete on harness_enrollment_cleanup_receipts begin select raise(abort, 'harness enrollment cleanup receipts are append-only'); end",
  harness_enrollment_audit_update: "before update on harness_enrollment_audit begin select raise(abort, 'harness enrollment audit is append-only'); end",
  harness_enrollment_audit_delete: "before delete on harness_enrollment_audit begin select raise(abort, 'harness enrollment audit is append-only'); end",
} as const;

function schemaSql(database: Database, type: "table" | "index" | "trigger", name: string) {
  return (database.query(
    "SELECT sql FROM sqlite_schema WHERE type = ? AND name = ?",
  ).get(type, name) as { sql: string | null } | null)?.sql?.replace(/\s+/g, " ").toLowerCase();
}

export function validateHarnessEnrollmentSchema(database: Database): void {
  for (const table of Object.keys(TABLE_COLUMNS) as Array<keyof typeof TABLE_COLUMNS>) {
    const expectedColumns = TABLE_COLUMNS[table];
    const columnRows = database.query(`PRAGMA table_info(${table})`).all() as Array<{
      name: string;
      type: string;
      notnull: number;
      pk: number;
    }>;
    const columns = columnRows.map(({ name }) => name);
    const layout = columnRows.map((column) =>
      `${column.name}:${column.type}:${column.notnull}:${column.pk}`
    ).join("|");
    const sql = schemaSql(database, "table", table);
    if (columns.join("\0") !== expectedColumns.join("\0") || layout !== TABLE_LAYOUTS[table] ||
      sql === undefined ||
      !sql.includes(" strict") || TABLE_CONSTRAINTS[table].some((fragment) => !sql.includes(fragment))) {
      throw new DurableLedgerInvariantError("schema v81 Harness enrollment table is invalid");
    }
  }
  const indexSql = schemaSql(database, "index", "harness_enrollment_active_slot");
  if (indexSql !== "create unique index harness_enrollment_active_slot on harness_enrollment_flows((1)) where state in (1, 2, 4, 5)") {
    throw new DurableLedgerInvariantError("schema v81 Harness enrollment index is invalid");
  }
  for (const [trigger, definition] of Object.entries(TRIGGERS)) {
    const sql = schemaSql(database, "trigger", trigger);
    if (sql !== `create trigger ${trigger} ${definition}`) {
      throw new DurableLedgerInvariantError("schema v81 Harness enrollment trigger is invalid");
    }
  }
  const singleton = database.query(`
    SELECT next_generation FROM harness_enrollment_generation_state WHERE singleton = 1
  `).get() as { next_generation: number } | null;
  if (singleton === null || !Number.isSafeInteger(singleton.next_generation) ||
    singleton.next_generation < 1) {
    throw new DurableLedgerInvariantError("schema v81 Harness enrollment state is invalid");
  }
}
