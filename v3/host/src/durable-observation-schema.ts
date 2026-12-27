import type { Database } from "bun:sqlite";

const tables = {
  observation_sources: `CREATE TABLE observation_sources (
    source_uid TEXT PRIMARY KEY,
    owner_principal_uid TEXT NOT NULL,
    provider_ref TEXT NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0, 1))
  ) STRICT`,
  observation_sessions: `CREATE TABLE observation_sessions (
    source_uid TEXT NOT NULL REFERENCES observation_sources(source_uid),
    provider_session_ref TEXT NOT NULL,
    observed_uid TEXT NOT NULL UNIQUE,
    record BLOB NOT NULL,
    PRIMARY KEY(source_uid, provider_session_ref)
  ) STRICT`,
  observation_receipts: `CREATE TABLE observation_receipts (
    source_uid TEXT NOT NULL REFERENCES observation_sources(source_uid),
    idempotency_key TEXT NOT NULL,
    digest BLOB NOT NULL CHECK(length(digest) = 32),
    observed_uid TEXT NOT NULL,
    received_seconds TEXT NOT NULL,
    received_nanos INTEGER NOT NULL CHECK(received_nanos >= 0 AND received_nanos < 1000000000),
    PRIMARY KEY(source_uid, idempotency_key)
  ) STRICT`,
};

export function ensureObservationSchema(database: Database): void {
  const version = (database.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (version !== 0 && version !== 1) throw new TypeError("unsupported observation schema version");
  const schema = () => database.query(
    "SELECT name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all() as Array<{name: string; sql: string}>;
  if (version === 0) {
    if (schema().length !== 0) throw new TypeError("observation database is not empty");
    database.transaction(() => {
      for (const sql of Object.values(tables)) database.exec(sql);
      database.exec("PRAGMA user_version = 1");
    }).immediate();
  }
  const actual = schema();
  if (actual.length !== Object.keys(tables).length || actual.some(row =>
    !(row.name in tables) || row.sql !== tables[row.name as keyof typeof tables]
  )) throw new TypeError("invalid observation database schema");
}
