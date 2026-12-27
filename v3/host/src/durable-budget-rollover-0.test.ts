import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { migrate } from "./durable-space-ledger-migrations.ts";
import { decodeSequence, decodeStoredCanonical } from "./durable-space-ledger-support.ts";
import { budgetAdmissionRolloverDigest } from "./dls-budget-rollover.ts";
import { timestamp } from "./durable-budget-admission-helpers.ts";
import { ISSUED, ROLLOVER_ADMITTED_AT, ROLLOVER_STARTED_AT, rolloverRows, rolloverScenario } from "./durable-budget-rollover-helpers.ts";

test("v87 adds the durable Budget admission rollover substrate", () => {
  const database = new Database(":memory:");
  try {
    migrate(database, undefined, undefined);
    expect(
      (database.query("PRAGMA user_version").get() as { user_version: number })
        .user_version,
    ).toBe(87);
    const tables = database.query(
      `SELECT name FROM sqlite_schema
       WHERE type = 'table' AND name LIKE 'budget_%rollover%'
       ORDER BY name`,
    ).all();
    expect(tables).toEqual([
      { name: "budget_admission_rollovers" },
      { name: "budget_reservation_rollovers" },
    ]);
    const primaryKey = database.query(
      "PRAGMA table_info(budget_reservations)",
    ).all() as Array<{ name: string; pk: number }>;
    expect(primaryKey.filter(({ pk }) => pk > 0).map(({ name }) => name))
      .toEqual(["budget_uid", "turn_uid", "window_key"]);
    expect(database.query(
      `SELECT sql FROM sqlite_schema
       WHERE type = 'index' AND name = 'budget_reservations_live'`,
    ).get()).toEqual({
      sql: "CREATE UNIQUE INDEX budget_reservations_live\n          ON budget_reservations(budget_uid, turn_uid)\n          WHERE released_at IS NULL",
    });
  } finally {
    database.close(false);
  }
});

test("v87 migrates a historical v86 reservation with its lease child", () => {
  const scenario = rolloverScenario("lease");
  try {
    scenario.start(new Date("2026-07-18T23:59:40.000Z"));
    scenario.close();
    const historical = new Database(scenario.databasePath);
    historical.exec("PRAGMA foreign_keys = OFF");
    historical.exec(`
      DROP TABLE budget_reservation_rollovers;
      DROP TABLE budget_admission_rollovers;
      DROP TRIGGER budget_charge_snapshot_insert;
      CREATE TABLE budget_reservations_v86 (
        budget_uid TEXT NOT NULL REFERENCES budgets(budget_uid),
        turn_uid TEXT NOT NULL REFERENCES turns(turn_uid),
        dispatch_uid TEXT NOT NULL REFERENCES dispatches(dispatch_uid),
        budget_revision_count INTEGER NOT NULL,
        window_key BLOB NOT NULL CHECK(length(window_key) = 32),
        admitted_at BLOB NOT NULL CHECK(length(admitted_at) > 0),
        total_token_count BLOB,
        remaining_token_count BLOB,
        cost_currency_ref TEXT,
        total_cost_micros BLOB,
        remaining_cost_micros BLOB,
        reservation_sha256 BLOB NOT NULL CHECK(length(reservation_sha256) = 32),
        released_at BLOB,
        created_change_seq BLOB
          CHECK(created_change_seq IS NULL OR length(created_change_seq) = 8),
        released_change_seq BLOB
          CHECK(released_change_seq IS NULL OR length(released_change_seq) = 8),
        PRIMARY KEY(budget_uid, turn_uid),
        UNIQUE(
          budget_uid, turn_uid, budget_revision_count, window_key,
          reservation_sha256
        ),
        FOREIGN KEY(budget_uid, budget_revision_count)
          REFERENCES budget_revisions(budget_uid, revision_count),
        FOREIGN KEY(budget_uid, window_key)
          REFERENCES budget_windows(budget_uid, window_key),
        CHECK(
          (total_token_count IS NULL AND remaining_token_count IS NULL)
          OR (length(total_token_count) = 8 AND length(remaining_token_count) = 8)
        ),
        CHECK(
          (cost_currency_ref IS NULL AND total_cost_micros IS NULL
            AND remaining_cost_micros IS NULL)
          OR (length(cost_currency_ref) = 3 AND length(total_cost_micros) = 8
            AND length(remaining_cost_micros) = 8)
        ),
        CHECK(total_token_count IS NOT NULL OR total_cost_micros IS NOT NULL)
      ) STRICT, WITHOUT ROWID;
      INSERT INTO budget_reservations_v86 SELECT * FROM budget_reservations;
      DROP TABLE budget_reservations;
      ALTER TABLE budget_reservations_v86 RENAME TO budget_reservations;
      CREATE INDEX budget_reservations_dispatch
        ON budget_reservations(dispatch_uid, turn_uid, budget_uid);
      CREATE INDEX budget_reservations_snapshot
        ON budget_reservations(
          budget_uid, window_key, created_change_seq, released_change_seq, turn_uid
        );
      CREATE TRIGGER budget_charge_snapshot_insert
      BEFORE INSERT ON budget_charge_entries
      BEGIN SELECT RAISE(ABORT, 'historical fixture does not insert charges'); END;
      PRAGMA user_version = 86;
    `);
    expect(historical.query(
      "SELECT COUNT(*) AS count FROM budget_reservations",
    ).get()).toEqual({ count: 1 });
    expect(historical.query(
      "SELECT COUNT(*) AS count FROM execution_lease_budget_bindings",
    ).get()).toEqual({ count: 1 });
    migrate(historical, undefined, undefined);
    historical.exec("PRAGMA foreign_keys = ON");
    expect(historical.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(historical.query(
      "SELECT COUNT(*) AS count FROM budget_reservations",
    ).get()).toEqual({ count: 1 });
    expect(historical.query(
      "SELECT COUNT(*) AS count FROM execution_lease_budget_bindings",
    ).get()).toEqual({ count: 1 });
    expect((historical.query("PRAGMA user_version").get() as {
      user_version: number;
    }).user_version).toBe(87);
    historical.close(false);
  } finally {
    try { scenario.close(); } catch { /* already closed for migration */ }
  }
});

for (const lane of ["lease", "intelligence"] as const) {
  test(`${lane} start rolls a UTC-day hold before execution`, () => {
    const scenario = rolloverScenario(lane);
    try {
      const before = new Database(scenario.databasePath, { readonly: true });
      const immutableBefore = before.query(
        `SELECT plan_sha256 FROM dispatch_target_admission_plans
         WHERE turn_uid = ?`,
      ).get(scenario.turnUid);
      const aggregateBefore = before.query(
        `SELECT allocation_sha256 FROM dispatch_target_aggregate_allocations
         WHERE turn_uid = ? ORDER BY limit_kind`,
      ).all(scenario.turnUid);
      before.close(false);
      scenario.start();
      const rows = rolloverRows(scenario.databasePath);
      expect(rows.reservations).toHaveLength(2);
      const reservations = rows.reservations as Array<{
        admitted_at: Uint8Array;
        released_at: Uint8Array | null;
        remaining_token_count: Uint8Array;
      }>;
      expect(reservations[0]!.released_at).not.toBeNull();
      expect(reservations[1]!.released_at).toBeNull();
      expect(decodeStoredCanonical(
        TimestampSchema,
        reservations[1]!.admitted_at,
        "test successor time",
      ).seconds).toBe(BigInt(ROLLOVER_STARTED_AT.getTime() / 1_000));
      expect(decodeSequence(reservations[1]!.remaining_token_count)).toBe(80n);
      const rollover = rows.rollover as {
        rollover_count: number;
        plan_sha256: Uint8Array;
        rolled_at: Uint8Array;
        predecessor_set_sha256: Uint8Array;
        successor_set_sha256: Uint8Array;
        rollover_sha256: Uint8Array;
      };
      expect(rollover.rollover_count).toBe(1);
      expect(rollover.rollover_sha256).toEqual(budgetAdmissionRolloverDigest({
        planSha256: rollover.plan_sha256,
        rolloverCount: 1,
        predecessorSetSha256: rollover.predecessor_set_sha256,
        successorSetSha256: rollover.successor_set_sha256,
        rolledAt: decodeStoredCanonical(
          TimestampSchema,
          rollover.rolled_at,
          "test rollover time",
        ),
      }));
      const windows = rows.windowUsage as Array<{ reserved_token_count: Uint8Array }>;
      expect(windows.map(({ reserved_token_count }) => decodeSequence(reserved_token_count)))
        .toEqual([0n, 80n]);
      if (lane === "lease") expect(rows.leaseState).toBe(ISSUED);
      const after = new Database(scenario.databasePath, { readonly: true });
      expect(after.query(
        "SELECT plan_sha256 FROM dispatch_target_admission_plans WHERE turn_uid = ?",
      ).get(scenario.turnUid)).toEqual(immutableBefore);
      expect(after.query(
        `SELECT allocation_sha256 FROM dispatch_target_aggregate_allocations
         WHERE turn_uid = ? ORDER BY limit_kind`,
      ).all(scenario.turnUid)).toEqual(aggregateBefore);
      after.close(false);
    } finally {
      scenario.close();
    }
  });
}

test("override-backed cap replan survives rollover and reopen", () => {
  const scenario = rolloverScenario("lease");
  try {
    scenario.advance(new Date(ROLLOVER_ADMITTED_AT.getTime() + 1_000));
    const override = scenario.admitOverride();
    scenario.replanCap(90n);
    const before = rolloverRows(scenario.databasePath).reservations as Array<{
      turn_uid?: string;
      released_at: Uint8Array | null;
      total_token_count: Uint8Array;
      remaining_token_count: Uint8Array;
    }>;
    expect(decodeSequence(before.find((row) =>
      row.turn_uid === override.turnUid && row.released_at === null)!
      .remaining_token_count)).toBe(70n);
    scenario.advance();
    override.execution.lease.issuedAt = timestamp(ROLLOVER_STARTED_AT);
    override.execution.lease.expiresAt = timestamp(
      new Date(ROLLOVER_STARTED_AT.getTime() + 60_000),
    );
    scenario.value.issueAgentTurnExecutionLease(
      override.execution.lease,
      override.execution.session,
      override.execution.context,
    );
    const rows = rolloverRows(scenario.databasePath).reservations as Array<{
      turn_uid?: string;
      released_at: Uint8Array | null;
      total_token_count: Uint8Array;
    }>;
    const successor = rows.find((row) =>
      row.turn_uid === override.turnUid && row.released_at === null)!;
    expect(decodeSequence(successor.total_token_count)).toBe(70n);
    scenario.restart();
    expect(scenario.value.integrityCheck()).toBe("ok");
  } finally {
    scenario.close();
  }
});
