import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { create } from "@bufbuild/protobuf";
import { UsageAccountingSource, UsageAttributionRevisionSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import { TurnUsageSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { unlinkSync } from "node:fs";
import { migrate } from "./durable-space-ledger-migrations.ts";
import {
  completeIntelligenceBudgetScenario,
  intelligenceBudgetScenario,
  intelligencePricingCatalog,
  startIntelligenceBudgetScenario,
} from "./durable-intelligence-turn-budget-helpers.ts";

async function historicalMigration(commit: string, schemaVersion: number): Promise<typeof migrate> {
  const root = process.cwd();
  const result = Bun.spawnSync({
    cmd: ["git", "show", `${commit}:host/src/durable-space-ledger-migrations.ts`],
    cwd: root,
  });
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString());
  }
  const source = result.stdout.toString()
    .replace("  SCHEMA_VERSION,\n", "") + `\nconst SCHEMA_VERSION = ${schemaVersion};\n`;
  const modulePath = `${root}/host/src/.historical-migration-${crypto.randomUUID()}.ts`;
  await Bun.write(modulePath, source);
  try {
    const historical = await import(modulePath) as { migrate: typeof migrate };
    return historical.migrate;
  } finally {
    unlinkSync(modulePath);
  }
}

// SHOWCASE SKIP: original Git objects are deliberately excluded from publication.
// These three migration tests require source from historical commits.
test.skip.each([
  ["3cf69c5", 82, "v82"],
  ["b5ad127", 84, "v84"],
  ["e668ae8", 85, "v85"],
] as const)("the historical %s schema migrates to v87 and completes priced Intelligence", async (
  commit,
  historicalVersion,
  key,
) => {
  const path = `/tmp/spaces-${key}-${crypto.randomUUID()}.sqlite`;
  try {
    const file = new Database(path, { strict: true });
    try {
      const migrateHistorical = await historicalMigration(commit, historicalVersion);
      migrateHistorical(file, undefined, undefined);
      expect(
        (file.query("PRAGMA user_version").get() as { user_version: number })
          .user_version,
      ).toBe(historicalVersion);
    } finally {
      file.close(false);
    }
    const catalog = intelligencePricingCatalog(1_000_000n);
    const scenario = intelligenceBudgetScenario({ key, databasePath: path, pricing: catalog });
    try {
      startIntelligenceBudgetScenario(scenario);
      completeIntelligenceBudgetScenario(
        scenario,
        create(TurnUsageSchema, { promptTokenCount: 3n, completionTokenCount: 5n }),
      );
    } finally {
      scenario.value.close();
    }
    const migrated = new Database(path, { strict: true });
    try {
      expect(
        (migrated.query("PRAGMA user_version").get() as { user_version: number })
          .user_version,
      ).toBe(87);
      expect(migrated.query(
        `SELECT pricing_currency_ref, length(pricing_basis_sha256) AS digest_length
         FROM intelligence_turn_executions`,
      ).get()).toEqual({ pricing_currency_ref: "USD", digest_length: 32 });
      expect(migrated.query(
        `SELECT harness_ref, provider_ref, model_ref, currency_ref,
                length(pricing_basis) AS basis_length,
                length(pricing_basis_sha256) AS digest_length
         FROM intelligence_turn_pricing_bindings`,
      ).get()).toEqual({
        harness_ref: "apple.foundation-models",
        provider_ref: "apple",
        model_ref: "apple.default",
        currency_ref: "USD",
        basis_length: expect.any(Number),
        digest_length: 32,
      });
      expect(migrated.query(
        `SELECT sql FROM sqlite_schema
         WHERE type = 'table' AND name = 'intelligence_turn_executions'`,
      ).get()).toEqual(expect.objectContaining({
        sql: expect.stringContaining(
          "pricing_currency_ref IS NULL AND pricing_basis_sha256 IS NULL",
        ),
      }));
      expect(migrated.query(
        `SELECT sql FROM sqlite_schema
         WHERE type = 'table' AND name = 'intelligence_turn_pricing_bindings'`,
      ).get()).toEqual(expect.objectContaining({
        sql: expect.stringContaining(
          "REFERENCES intelligence_turn_executions(turn_uid)",
        ),
      }));
      expect(migrated.query(
        `SELECT name FROM sqlite_schema
         WHERE type = 'index' AND name = 'intelligence_turn_pricing_bindings_basis'`,
      ).get()).toEqual({ name: "intelligence_turn_pricing_bindings_basis" });
    } finally {
      migrated.close(false);
    }
  } finally {
    try {
      unlinkSync(path);
    } catch {
      /* fixture cleanup is best effort */
    }
  }
});

test("the v82 migration closes with only its established validators", async () => {
  const source = await Bun.file(
    `${import.meta.dir}/durable-space-ledger-migrations.ts`,
  ).text();
  expect(source).toContain(`  if (version === 82) {
    validateExecutionLeaseWorkerGenerationSealSchema(database);
    validateHarnessEnrollmentSchema(database);
  }
  if (version === 82) {
    const migrateV83`);
});

test("v81 to v82 preserves usage child foreign keys and removes compatibility objects", () => {
  const database = new Database(":memory:", { strict: true });
  try {
    migrate(database, undefined, undefined);
    database.exec("DROP TABLE intelligence_turn_executions; DROP TABLE host_boot_generations; DROP INDEX usage_attribution_revisions_lease; DROP TABLE usage_attribution_revisions");
    database.exec(`
      CREATE TABLE usage_attribution_revisions (
        turn_uid TEXT NOT NULL REFERENCES turns(turn_uid),
        revision_count INTEGER NOT NULL CHECK(revision_count > 0 AND revision_count <= 4294967295),
        execution_lease_uid TEXT NOT NULL REFERENCES execution_leases(execution_lease_uid),
        message BLOB NOT NULL CHECK(length(message) > 0),
        occurred_at BLOB NOT NULL CHECK(length(occurred_at) > 0),
        accounted_at BLOB NOT NULL CHECK(length(accounted_at) > 0),
        PRIMARY KEY(turn_uid, revision_count)
      ) STRICT;
      CREATE INDEX usage_attribution_revisions_lease ON usage_attribution_revisions(execution_lease_uid, turn_uid, revision_count);
    `);
    database.exec(`
      DROP INDEX usage_accounting_entries_order;
      DROP INDEX usage_accounting_entries_space;
      DROP INDEX usage_accounting_entries_participant;
      DROP INDEX usage_accounting_entries_dispatch;
      DROP INDEX usage_accounting_entries_autonomy;
      DROP INDEX usage_accounting_entries_provider_model;
      DROP INDEX usage_accounting_entries_cost;
      DROP TABLE usage_accounting_entries;
      CREATE TABLE usage_accounting_entries (
        turn_uid TEXT NOT NULL, revision_count INTEGER NOT NULL,
        accounting_seq BLOB UNIQUE NOT NULL CHECK(length(accounting_seq) = 8),
        execution_lease_uid TEXT NOT NULL REFERENCES execution_leases(execution_lease_uid),
        space_uid TEXT NOT NULL REFERENCES spaces(space_uid),
        thread_uid TEXT NOT NULL REFERENCES threads(thread_uid),
        participant_uid TEXT NOT NULL REFERENCES participants(participant_uid),
        dispatch_uid TEXT REFERENCES dispatches(dispatch_uid), autonomy_session_uid TEXT,
        provider_ref TEXT, model_ref TEXT, occurred_seconds INTEGER NOT NULL,
        occurred_nanos INTEGER NOT NULL CHECK(occurred_nanos >= 0 AND occurred_nanos <= 999999999),
        terminal INTEGER NOT NULL CHECK(terminal IN (0, 1)), token_source INTEGER NOT NULL CHECK(token_source IN (1, 2, 3)),
        prompt_token_delta BLOB NOT NULL CHECK(length(prompt_token_delta) = 8),
        completion_token_delta BLOB NOT NULL CHECK(length(completion_token_delta) = 8),
        cached_prompt_token_delta BLOB NOT NULL CHECK(length(cached_prompt_token_delta) = 8),
        cost_currency_ref TEXT, cost_delta_micros BLOB, cost_source INTEGER, pricing_basis_sha256 BLOB,
        prompt_token_delta_negative INTEGER NOT NULL DEFAULT 0 CHECK(prompt_token_delta_negative IN (0, 1)),
        completion_token_delta_negative INTEGER NOT NULL DEFAULT 0 CHECK(completion_token_delta_negative IN (0, 1)),
        cached_prompt_token_delta_negative INTEGER NOT NULL DEFAULT 0 CHECK(cached_prompt_token_delta_negative IN (0, 1)),
        cost_delta_negative INTEGER NOT NULL DEFAULT 0 CHECK(cost_delta_negative IN (0, 1)),
        PRIMARY KEY(turn_uid, revision_count),
        FOREIGN KEY(turn_uid, revision_count) REFERENCES usage_attribution_revisions(turn_uid, revision_count),
        FOREIGN KEY(execution_lease_uid, pricing_basis_sha256) REFERENCES execution_lease_pricing_bindings(execution_lease_uid, pricing_basis_sha256)
      ) STRICT;
    `);
    expect((database.query("PRAGMA table_info(usage_accounting_entries)").all() as Array<{ name: string; notnull: number }>).find(({ name }) => name === "execution_lease_uid")?.notnull).toBe(1);
    database.exec("PRAGMA foreign_keys = OFF");
    const leased = create(UsageAttributionRevisionSchema, {
      turnUid: "turn_legacy_leased", usageRevisionCount: 1, spaceUid: "spc_legacy",
      threadUid: "thr_legacy", participantUid: "prt_legacy", executionLeaseUid: "exl_legacy",
      tokenSource: UsageAccountingSource.PROVIDER_REPORTED, terminal: true,
    });
    const terminal = create(UsageAttributionRevisionSchema, {
      turnUid: "turn_legacy_terminal", usageRevisionCount: 1, spaceUid: "spc_legacy",
      threadUid: "thr_legacy", participantUid: "prt_legacy", executionLeaseUid: "exl_legacy_placeholder",
      tokenSource: UsageAccountingSource.PROVIDER_REPORTED, terminal: true,
    });
    database.query(`INSERT INTO usage_attribution_revisions VALUES (?, ?, ?, ?, ?, ?)`).run(
      leased.turnUid, leased.usageRevisionCount, "exl_legacy", canonicalProtoBytes(UsageAttributionRevisionSchema, leased), new Uint8Array([1]), new Uint8Array([2]));
    database.query(`INSERT INTO usage_attribution_revisions VALUES (?, ?, ?, ?, ?, ?)`).run(
      terminal.turnUid, terminal.usageRevisionCount, "exl_legacy_placeholder", canonicalProtoBytes(UsageAttributionRevisionSchema, terminal), new Uint8Array([3]), new Uint8Array([4]));
    // Seed one legacy accounting row so the accounting-table lane derivation is exercised too.
    database.query(`INSERT INTO usage_accounting_entries(turn_uid, revision_count, accounting_seq, execution_lease_uid, space_uid, thread_uid, participant_uid, occurred_seconds, occurred_nanos, terminal, token_source, prompt_token_delta, completion_token_delta, cached_prompt_token_delta) VALUES (?, 1, ?, ?, 'spc_legacy', 'thr_legacy', 'prt_legacy', 1, 0, 1, 1, ?, ?, ?)`)
      .run("turn_legacy_leased", new Uint8Array(8).fill(1), "exl_legacy", new Uint8Array(8), new Uint8Array(8), new Uint8Array(8));
    database.exec("PRAGMA user_version = 81");
    migrate(database, undefined, undefined);
    expect(database.query("SELECT execution_lease_uid, intelligence_lane FROM usage_accounting_entries WHERE turn_uid = 'turn_legacy_leased'").get())
      .toEqual({ execution_lease_uid: "exl_legacy", intelligence_lane: 0 });
    const rows = database.query("SELECT turn_uid, execution_lease_uid, intelligence_lane, token_source, terminal, occurred_at, accounted_at FROM usage_attribution_revisions ORDER BY turn_uid").all() as Array<{ turn_uid: string; execution_lease_uid: string | null; intelligence_lane: number; token_source: number; terminal: number; occurred_at: Uint8Array; accounted_at: Uint8Array }>;
    expect(rows).toEqual([
      { turn_uid: "turn_legacy_leased", execution_lease_uid: "exl_legacy", intelligence_lane: 0, token_source: 1, terminal: 1, occurred_at: new Uint8Array([1]), accounted_at: new Uint8Array([2]) },
      { turn_uid: "turn_legacy_terminal", execution_lease_uid: "exl_legacy_placeholder", intelligence_lane: 0, token_source: 1, terminal: 1, occurred_at: new Uint8Array([3]), accounted_at: new Uint8Array([4]) },
    ]);
    expect(database.query("PRAGMA table_info(usage_attribution_revisions)").all()).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "intelligence_lane", notnull: 1 }),
      expect.objectContaining({ name: "execution_lease_uid", notnull: 0 }),
    ]));
    expect(database.query("SELECT sql FROM sqlite_schema WHERE name = 'usage_attribution_revisions'").get()).toEqual(expect.objectContaining({ sql: expect.stringContaining("execution_lease_uid IS NULL") }));
    expect(database.query("SELECT sql FROM sqlite_schema WHERE name = 'usage_accounting_entries'").get()).toEqual(expect.objectContaining({ sql: expect.stringContaining("intelligence_lane = 0 AND execution_lease_uid IS NOT NULL") }));
    expect((database.query("PRAGMA table_info(usage_accounting_entries)").all() as Array<{ name: string; notnull: number }>).find(({ name }) => name === "execution_lease_uid")?.notnull).toBe(0);
    expect(database.query("SELECT name FROM sqlite_schema WHERE name = 'usage_attribution_revisions_lease'").get()).toEqual({ name: "usage_attribution_revisions_lease" });
    for (const table of ["budget_charge_entries", "dispatch_aggregate_charge_entries"]) {
      const foreignKeys = database.query(`PRAGMA foreign_key_list(${table})`).all() as Array<{ table: string }>;
      expect(foreignKeys.some(({ table: referenced }) => referenced === "usage_accounting_entries")).toBe(true);
    }
    for (const table of ["usage_accounting_entries", "accounting_cap_sibling_suspensions", "provider_usage_reconciliations"]) {
      const foreignKeys = database.query(`PRAGMA foreign_key_list(${table})`).all() as Array<{ table: string }>;
      expect(foreignKeys.some(({ table: referenced }) => referenced === "usage_attribution_revisions")).toBe(true);
    }
    for (const table of ["budget_charge_entries", "dispatch_aggregate_charge_entries"]) {
      const foreignKeys = database.query(`PRAGMA foreign_key_list(${table})`).all() as Array<{ table: string }>;
      expect(foreignKeys.some(({ table: referenced }) => referenced === "usage_accounting_entries")).toBe(true);
    }
    expect(database.query("SELECT name FROM sqlite_schema WHERE name LIKE '%_v81'").all()).toEqual([]);
    expect(database.query("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name LIKE '%compat%'").all()).toEqual([]);
    expect((database.query("PRAGMA table_info(usage_attribution_revisions)").all() as Array<{ name: string; notnull: number }>).find(({ name }) => name === "execution_lease_uid")?.notnull).toBe(0);
    database.exec("PRAGMA foreign_keys = OFF");
    const insertRevision = (turnUid: string, executionLeaseUid: string | null, intelligenceLane: number): void => {
      database.query(`INSERT INTO usage_attribution_revisions(turn_uid, revision_count, execution_lease_uid, intelligence_lane, token_source, terminal, message, occurred_at, accounted_at) VALUES (?, 1, ?, ?, 1, 1, ?, ?, ?)`)
        .run(turnUid, executionLeaseUid, intelligenceLane, canonicalProtoBytes(UsageAttributionRevisionSchema, leased), new Uint8Array([5]), new Uint8Array([6]));
    };
    insertRevision("turn_post_lane_one", null, 1);
    expect(() => insertRevision("turn_post_lane_zero", null, 0)).toThrow();
    expect(() => insertRevision("turn_post_lease_lane_one", "exl_legacy", 1)).toThrow();
    const fresh = new Database(":memory:", { strict: true });
    try {
      migrate(fresh, undefined, undefined);
      for (const table of ["budget_charge_entries", "dispatch_aggregate_charge_entries"]) {
        const foreignKeys = fresh.query(`PRAGMA foreign_key_list(${table})`).all() as Array<{ table: string }>;
        expect(foreignKeys.some(({ table: referenced }) => referenced === "usage_accounting_entries")).toBe(true);
      }
    } finally { fresh.close(false); }
  } finally {
    database.close(false);
  }
});
