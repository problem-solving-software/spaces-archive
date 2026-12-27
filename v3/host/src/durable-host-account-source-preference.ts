import { Database } from "bun:sqlite";
import type { DurableHostSecurityStore } from "./durable-host-security-store.ts";
import {
  CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF,
  CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/installed-claude-code-profile.ts";

export const CODEX_MANAGED_ACCOUNT_SOURCE = "spaces.provider-state.codex.default.v1" as const;
export const CODEX_LOCAL_USER_ACCOUNT_SOURCE = "spaces.provider-state.codex.local-user.v1" as const;
const PROVIDER_ACCOUNT_SOURCES: ReadonlyMap<string, readonly [string, string]> = new Map([
  ["openai", [CODEX_MANAGED_ACCOUNT_SOURCE, CODEX_LOCAL_USER_ACCOUNT_SOURCE]],
  ["anthropic", [CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF, CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF]],
]);
const registeredPreferences = new Map<string, DurableHostAccountSourcePreference>();

export function migrateHostAccountSourcePreference(database: Database, version: number): number {
  if (version !== 12) return version;
  const migration = database.transaction(() => {
    database.exec(`
      CREATE TABLE IF NOT EXISTS host_account_source_preferences (
        provider_ref TEXT PRIMARY KEY,
        selector TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
    `);
  });
  migration.immediate();
  return 12;
}

function securityDatabase(store: DurableHostSecurityStore): Database {
  return (store as unknown as { readonly _database: Database })._database;
}

export class DurableHostAccountSourcePreference {
  readonly #database: Database;
  readonly #providerRef: string;
  readonly #listeners = new Set<(selector: string) => void>();

  constructor(store: DurableHostSecurityStore, providerRef: string) {
    if (providerRef.length === 0) throw new TypeError("account-source preference requires a provider ref");
    if (!PROVIDER_ACCOUNT_SOURCES.has(providerRef)) throw new TypeError("unknown account-source provider");
    this.#database = securityDatabase(store);
    this.#providerRef = providerRef;
    this.#database.exec(`CREATE TABLE IF NOT EXISTS host_account_source_preferences (
      provider_ref TEXT PRIMARY KEY, selector TEXT NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS host_account_source_idempotency (
      provider_ref TEXT NOT NULL, principal_uid TEXT NOT NULL, idempotency_key TEXT NOT NULL,
      request BLOB NOT NULL, response BLOB NOT NULL, PRIMARY KEY(provider_ref, principal_uid, idempotency_key)
    ) STRICT`);
    registeredPreferences.set(providerRef, this);
  }

  static allowedSelectors(providerRef: string): readonly string[] {
    return [...(PROVIDER_ACCOUNT_SOURCES.get(providerRef) ?? [])];
  }

  read(): string {
    const row = this.#database.query(
      "SELECT selector FROM host_account_source_preferences WHERE provider_ref = ?",
    ).get(this.#providerRef) as { selector: string } | null;
    const selector = row?.selector ?? PROVIDER_ACCOUNT_SOURCES.get(this.#providerRef)![0];
    if (!new Set(PROVIDER_ACCOUNT_SOURCES.get(this.#providerRef)).has(selector)) throw new TypeError("invalid stored account-source selector");
    return selector;
  }

  set(selector: string): void {
    if (!new Set(PROVIDER_ACCOUNT_SOURCES.get(this.#providerRef)).has(selector)) throw new TypeError("invalid account-source selector");
    this.#database.query(`
      INSERT INTO host_account_source_preferences(provider_ref, selector, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(provider_ref) DO UPDATE SET selector = excluded.selector, updated_at = excluded.updated_at
    `).run(this.#providerRef, selector, Date.now());
    for (const listener of [...this.#listeners]) {
      try { listener(selector); } catch { /* committed preference changes still invalidate other owners */ }
    }
  }

  replay(principalUid: string, idempotencyKey: string, request: Uint8Array): Uint8Array | undefined {
    const row = this.#database.query(`SELECT request, response FROM host_account_source_idempotency
      WHERE provider_ref = ? AND principal_uid = ? AND idempotency_key = ?`).get(
      this.#providerRef, principalUid, idempotencyKey,
    ) as { request: Uint8Array; response: Uint8Array } | null;
    if (row === null) return undefined;
    const stored = new Uint8Array(row.request);
    if (!sameBytes(stored, request)) throw new Error("account-source idempotency key conflicts");
    return new Uint8Array(row.response);
  }

  record(principalUid: string, idempotencyKey: string, request: Uint8Array, response: Uint8Array): void {
    this.#database.query(`INSERT INTO host_account_source_idempotency
      (provider_ref, principal_uid, idempotency_key, request, response)
      VALUES (?, ?, ?, ?, ?)`).run(this.#providerRef, principalUid, idempotencyKey, request, response);
  }

  subscribe(listener: (selector: string) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((value, index) => value === right[index]);
}

export function registeredHostAccountSourcePreference(providerRef: string): DurableHostAccountSourcePreference | undefined {
  return registeredPreferences.get(providerRef);
}
