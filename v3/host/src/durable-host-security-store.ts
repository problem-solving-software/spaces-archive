import { clone } from "@bufbuild/protobuf";
import { PrincipalSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalLifecycleState } from "../../sdk/ts/src/gen/spaces/v1/principal_service_pb.ts";
import type { SQLiteBlob } from "./durable-host-security-utils.ts";
import { HostSecurityInvariantError } from "./durable-host-security-utils.ts";
import { dateFromTimestamp } from "./durable-host-security-utils.ts";
import { parseMessage } from "./durable-host-security-utils.ts";
import { normalizeSecurityError } from "./durable-host-security-utils.ts";
import type { DurableHostSecurityConfiguration } from "./durable-host-security-types.ts";
import { PAIRING_RECORDS_TABLE_SQL } from "./durable-pairing-records.ts";
import {
  PAIRING_FINALIZATION_RECEIPTS_TABLE_SQL,
  validatePairingFinalizationReceipts,
} from "./durable-pairing-finalization-receipts.ts";
import { DurableHostPairingStore } from "./durable-host-pairing.ts";
import { HOST_NOISE_PROVISIONING_SQL } from "./durable-host-noise-provisioning.ts";
import {
  INTERNAL_HOSTED_AGENTS_DELETE_TRIGGER_SQL,
  INTERNAL_HOSTED_AGENTS_TABLE_SQL,
  INTERNAL_HOSTED_AGENTS_UPDATE_TRIGGER_SQL,
} from "./durable-host-security-hosted-agent.ts";
import { migrateHostAccountSourcePreference } from "./durable-host-account-source-preference.ts";

class DurableHostSecuritySchemaStore extends DurableHostPairingStore {
  protected _migrate(): void {
    const version = Number(
      (this._database.query("PRAGMA user_version").get() as {
        user_version: number;
      }).user_version,
    );
    if (version > 12) {
      throw new HostSecurityInvariantError(
        `Host security schema ${version} is newer than supported schema 12`,
      );
    }
    let currentVersion = version;
    if (version === 1) {
      const migration = this._database.transaction(() => {
        this._database.exec(`
          CREATE TABLE pending_host_key_creations (
            key_handle TEXT PRIMARY KEY,
            operation_ref TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE pending_host_key_destructions (
            key_handle TEXT PRIMARY KEY,
            queued_at_ms INTEGER NOT NULL
          ) STRICT;
          PRAGMA user_version = 2;
        `);
      });
      try {
        migration.immediate();
      } catch (error) {
        throw normalizeSecurityError(error);
      }
      currentVersion = 2;
    }
    if (version === 0) {
      const migration = this._database.transaction(() => {
      this._database.exec(`
        CREATE TABLE host_identity (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          host_uid TEXT NOT NULL UNIQUE,
          active_key_handle TEXT NOT NULL,
          active_public_key BLOB NOT NULL,
          active_fingerprint BLOB NOT NULL CHECK(length(active_fingerprint) = 32),
          protection_ref TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          rotated_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE retired_host_signing_keys (
          fingerprint_hex TEXT PRIMARY KEY,
          public_key BLOB NOT NULL,
          retired_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE pending_host_key_creations (
          key_handle TEXT PRIMARY KEY,
          operation_ref TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE pending_host_key_destructions (
          key_handle TEXT PRIMARY KEY,
          queued_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE principals (
          principal_uid TEXT PRIMARY KEY,
          message BLOB NOT NULL,
          local_owner INTEGER NOT NULL CHECK(local_owner IN (0, 1)),
          disabled_at_ms INTEGER,
          CHECK(disabled_at_ms IS NULL OR local_owner = 0)
        ) STRICT;
        CREATE UNIQUE INDEX one_local_owner ON principals(local_owner) WHERE local_owner = 1;
        CREATE TABLE participants (
          participant_uid TEXT PRIMARY KEY,
          principal_uid TEXT NOT NULL UNIQUE REFERENCES principals(principal_uid),
          message BLOB NOT NULL
        ) STRICT;
        CREATE TABLE principal_authentication_keys (
          fingerprint_hex TEXT PRIMARY KEY,
          principal_uid TEXT NOT NULL REFERENCES principals(principal_uid),
          public_key BLOB NOT NULL,
          created_at_ms INTEGER NOT NULL,
          removed_at_ms INTEGER
        ) STRICT;
        CREATE TABLE clients (
          client_uid TEXT PRIMARY KEY,
          principal_uid TEXT NOT NULL REFERENCES principals(principal_uid),
          participant_uid TEXT NOT NULL REFERENCES participants(participant_uid),
          message BLOB NOT NULL,
          authentication_key BLOB NOT NULL,
          authentication_fingerprint_hex TEXT NOT NULL,
          revoked_at_ms INTEGER
        ) STRICT;
        CREATE UNIQUE INDEX unique_client_authentication_key
          ON clients(authentication_fingerprint_hex);
        PRAGMA user_version = 2;
      `);
      });
      try {
        migration.immediate();
      } catch (error) {
        throw normalizeSecurityError(error);
      }
      currentVersion = 2;
    }
    if (currentVersion === 2) {
      const migration = this._database.transaction(() => {
        this._database.exec(`
          CREATE TABLE autonomy_approval_verifications (
            challenge_nonce_sha256 BLOB PRIMARY KEY
              CHECK(length(challenge_nonce_sha256) = 32),
            approval_digest_sha256 BLOB NOT NULL UNIQUE
              CHECK(length(approval_digest_sha256) = 32),
            subject_digest_sha256 BLOB NOT NULL
              CHECK(length(subject_digest_sha256) = 32),
            security_revision_sha256 BLOB NOT NULL
              CHECK(length(security_revision_sha256) = 32),
            authorization_method_ref TEXT NOT NULL,
            client_uid TEXT NOT NULL REFERENCES clients(client_uid),
            principal_uid TEXT NOT NULL REFERENCES principals(principal_uid),
            ask_uid TEXT NOT NULL,
            selected_option_key TEXT NOT NULL,
            attempted_at_ms INTEGER NOT NULL,
            verified_at_ms INTEGER,
            status INTEGER NOT NULL CHECK(status IN (0, 1, 2)),
            CHECK(
              (status = 0 AND verified_at_ms IS NULL) OR
              (status IN (1, 2) AND verified_at_ms IS NOT NULL)
            )
          ) STRICT;
          CREATE TRIGGER autonomy_approval_verifications_delete
          BEFORE DELETE ON autonomy_approval_verifications
          BEGIN
            SELECT RAISE(ABORT, 'Autonomy approval verification is append-only');
          END;
          CREATE TRIGGER autonomy_approval_verifications_update
          BEFORE UPDATE ON autonomy_approval_verifications
          WHEN OLD.status != 0 OR
               NEW.status NOT IN (1, 2) OR
               NEW.challenge_nonce_sha256 != OLD.challenge_nonce_sha256 OR
               NEW.approval_digest_sha256 != OLD.approval_digest_sha256 OR
               NEW.subject_digest_sha256 != OLD.subject_digest_sha256 OR
               NEW.security_revision_sha256 != OLD.security_revision_sha256 OR
               NEW.authorization_method_ref != OLD.authorization_method_ref OR
               NEW.client_uid != OLD.client_uid OR
               NEW.principal_uid != OLD.principal_uid OR
               NEW.ask_uid != OLD.ask_uid OR
               NEW.selected_option_key != OLD.selected_option_key OR
               NEW.attempted_at_ms != OLD.attempted_at_ms
          BEGIN
            SELECT RAISE(ABORT, 'Autonomy approval verification is immutable');
          END;
          PRAGMA user_version = 3;
        `);
      });
      try {
        migration.immediate();
      } catch (error) {
        throw normalizeSecurityError(error);
      }
      currentVersion = 3;
    }
    if (currentVersion === 3) {
      const migration = this._database.transaction(() => {
        this._database.exec(`
          CREATE TABLE principal_authorization_head (
            singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
            host_uid TEXT NOT NULL,
            last_seq INTEGER NOT NULL CHECK(last_seq >= 0),
            last_digest_sha256 BLOB NOT NULL CHECK(length(last_digest_sha256) = 32),
            FOREIGN KEY(host_uid) REFERENCES host_identity(host_uid)
          ) STRICT;
          CREATE TABLE principal_authorization_changes (
            seq INTEGER PRIMARY KEY CHECK(seq > 0),
            host_uid TEXT NOT NULL,
            principal_uid TEXT NOT NULL,
            principal_message BLOB NOT NULL,
            local_owner INTEGER NOT NULL CHECK(local_owner IN (0, 1)),
            disabled_at_ms INTEGER,
            kind TEXT NOT NULL CHECK(kind IN ('created', 'disabled')),
            previous_digest_sha256 BLOB NOT NULL
              CHECK(length(previous_digest_sha256) = 32),
            row_digest_sha256 BLOB NOT NULL UNIQUE
              CHECK(length(row_digest_sha256) = 32),
            committed_at_ms INTEGER NOT NULL,
            CHECK(
              (kind = 'created' AND disabled_at_ms IS NULL) OR
              (kind = 'disabled' AND disabled_at_ms IS NOT NULL AND local_owner = 0)
            ),
            FOREIGN KEY(host_uid) REFERENCES host_identity(host_uid)
          ) STRICT;
          CREATE INDEX principal_authorization_changes_principal
            ON principal_authorization_changes(principal_uid, seq);
          CREATE TRIGGER principal_authorization_changes_update
          BEFORE UPDATE ON principal_authorization_changes BEGIN
            SELECT RAISE(ABORT, 'Principal authorization changes are append-only');
          END;
          CREATE TRIGGER principal_authorization_changes_delete
          BEFORE DELETE ON principal_authorization_changes BEGIN
            SELECT RAISE(ABORT, 'Principal authorization changes are append-only');
          END;
        `);
        const identity = this._identityRow();
        if (identity !== null) {
          this._database.query(
            "INSERT INTO principal_authorization_head(singleton, host_uid, last_seq, last_digest_sha256) VALUES (1, ?, 0, zeroblob(32))",
          ).run(identity.host_uid);
          const rows = this._database.query(
            "SELECT message FROM principals ORDER BY principal_uid",
          ).all() as Array<{ message: SQLiteBlob }>;
          for (const row of rows) {
            const current = parseMessage(PrincipalSchema, row.message);
            const created = clone(PrincipalSchema, current);
            created.disabledAt = undefined;
            const committedAt = current.keys[0]?.createdAt === undefined
              ? new Date(0)
              : dateFromTimestamp(current.keys[0].createdAt);
            this._appendPrincipalAuthorizationChangeInsideTransaction(
              identity.host_uid,
              created,
              "created",
              committedAt,
            );
            if (current.disabledAt !== undefined) {
              this._appendPrincipalAuthorizationChangeInsideTransaction(
                identity.host_uid,
                current,
                "disabled",
                dateFromTimestamp(current.disabledAt),
              );
            }
          }
        }
        this._database.exec("PRAGMA user_version = 4");
      });
      try {
        migration.immediate();
      } catch (error) {
        throw normalizeSecurityError(error);
      }
      currentVersion = 4;
    }
    if (currentVersion === 4) {
      const migration = this._database.transaction(() => {
        this._database.exec(`
          DROP TRIGGER autonomy_approval_verifications_delete;
          DROP TRIGGER autonomy_approval_verifications_update;
          ALTER TABLE autonomy_approval_verifications
            RENAME TO user_presence_approval_verifications;
          ALTER TABLE user_presence_approval_verifications
            ADD COLUMN purpose INTEGER NOT NULL DEFAULT 2
              CHECK(purpose IN (1, 2));
          CREATE TRIGGER user_presence_approval_verifications_delete
          BEFORE DELETE ON user_presence_approval_verifications
          BEGIN
            SELECT RAISE(
              ABORT,
              'User-presence approval verification is append-only'
            );
          END;
          CREATE TRIGGER user_presence_approval_verifications_update
          BEFORE UPDATE ON user_presence_approval_verifications
          WHEN OLD.status != 0 OR
               NEW.status NOT IN (1, 2) OR
               NEW.challenge_nonce_sha256 != OLD.challenge_nonce_sha256 OR
               NEW.approval_digest_sha256 != OLD.approval_digest_sha256 OR
               NEW.subject_digest_sha256 != OLD.subject_digest_sha256 OR
               NEW.security_revision_sha256 != OLD.security_revision_sha256 OR
               NEW.authorization_method_ref != OLD.authorization_method_ref OR
               NEW.client_uid != OLD.client_uid OR
               NEW.principal_uid != OLD.principal_uid OR
               NEW.ask_uid != OLD.ask_uid OR
               NEW.selected_option_key != OLD.selected_option_key OR
               NEW.attempted_at_ms != OLD.attempted_at_ms OR
               NEW.purpose != OLD.purpose
          BEGIN
            SELECT RAISE(
              ABORT,
              'User-presence approval verification is immutable'
            );
          END;
          PRAGMA user_version = 5;
        `);
      });
      try {
        migration.immediate();
      } catch (error) {
        throw normalizeSecurityError(error);
      }
      currentVersion = 5;
    }
    if (currentVersion === 5) {
      const migration = this._database.transaction(() => {
        const columns = new Set(
          (this._database.query("PRAGMA table_info(principals)").all() as Array<{
            name: string;
          }>).map(({ name }) => name),
        );
        if (!columns.has("kind")) {
          this._database.exec(
            `ALTER TABLE principals
             ADD COLUMN kind INTEGER NOT NULL DEFAULT 0`,
          );
        }
        if (!columns.has("lifecycle_state")) {
          this._database.exec(
            `ALTER TABLE principals
             ADD COLUMN lifecycle_state INTEGER NOT NULL DEFAULT 0`,
          );
        }
        const rows = this._database.query(
          "SELECT principal_uid, message FROM principals",
        ).all() as Array<{
          principal_uid: string;
          message: SQLiteBlob;
        }>;
        for (const row of rows) {
          const principal = parseMessage(PrincipalSchema, row.message);
          this._database.query(
            "UPDATE principals SET kind = ?, lifecycle_state = ? WHERE principal_uid = ?",
          ).run(
            principal.kind,
            principal.disabledAt === undefined
              ? PrincipalLifecycleState.ACTIVE
              : PrincipalLifecycleState.DISABLED,
            row.principal_uid,
          );
        }
        this._database.exec(`
          CREATE TABLE IF NOT EXISTS principal_key_history (
            seq INTEGER PRIMARY KEY CHECK(seq > 0),
            principal_uid TEXT NOT NULL REFERENCES principals(principal_uid),
            principal_message BLOB NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('baseline', 'added', 'removed')),
            fingerprint_hex TEXT,
            previous_digest_sha256 BLOB NOT NULL
              CHECK(length(previous_digest_sha256) = 32),
            row_digest_sha256 BLOB NOT NULL UNIQUE
              CHECK(length(row_digest_sha256) = 32),
            committed_at_ms INTEGER NOT NULL,
            CHECK(
              (kind = 'baseline' AND fingerprint_hex IS NULL) OR
              (kind IN ('added', 'removed') AND fingerprint_hex IS NOT NULL)
            )
          ) STRICT;
          CREATE TRIGGER IF NOT EXISTS principal_key_history_update
          BEFORE UPDATE ON principal_key_history BEGIN
            SELECT RAISE(ABORT, 'Principal key history is append-only');
          END;
          CREATE TRIGGER IF NOT EXISTS principal_key_history_delete
          BEFORE DELETE ON principal_key_history BEGIN
            SELECT RAISE(ABORT, 'Principal key history is append-only');
          END;
          CREATE INDEX IF NOT EXISTS principals_directory
            ON principals(kind, lifecycle_state, principal_uid);
          PRAGMA user_version = 6;
        `);
        const historyCount = this._database.query(
          "SELECT count(*) AS count FROM principal_key_history",
        ).get() as { count: number };
        if (historyCount.count === 0) {
          const principals = this._database.query(
            "SELECT message FROM principals ORDER BY principal_uid",
          ).all() as Array<{ message: SQLiteBlob }>;
          for (const row of principals) {
            const principal = parseMessage(PrincipalSchema, row.message);
            const timestamps = principal.keys
              .flatMap((key) => [key.createdAt, key.removedAt])
              .filter((value) => value !== undefined)
              .map((value) => dateFromTimestamp(value).getTime());
            const committedAt = new Date(
              timestamps.length === 0 ? 0 : Math.max(...timestamps),
            );
            this._appendPrincipalKeyHistoryInsideTransaction(
              principal,
              "baseline",
              undefined,
              committedAt,
            );
          }
        }
      });
      try {
        migration.immediate();
      } catch (error) {
        throw normalizeSecurityError(error);
      }
      currentVersion = 6;
    }
    if (currentVersion === 6) {
      const migration = this._database.transaction(() => {
        const table = this._database.query(
          "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'internal_hosted_agents'",
        ).get() as { sql: string | null } | null;
        if (table === null) {
          this._database.exec(`${INTERNAL_HOSTED_AGENTS_TABLE_SQL};`);
          this._database.exec(`${INTERNAL_HOSTED_AGENTS_UPDATE_TRIGGER_SQL};`);
          this._database.exec(`${INTERNAL_HOSTED_AGENTS_DELETE_TRIGGER_SQL};`);
        }
        this._database.exec("PRAGMA user_version = 7");
      });
      try {
        migration.immediate();
      } catch (error) {
        throw normalizeSecurityError(error);
      }
      currentVersion = 7;
    }
    if (currentVersion === 7) {
      const migration = this._database.transaction(() => {
        // Fail closed on the legacy singleton: exactly zero or one row, and that row must carry the
        // exact Codex binding. A tampered or corrupted binding must never be relabeled as trusted.
        const oldRows = this._database.query(
          "SELECT agent_uid, principal_uid, participant_uid, runtime_binding_ref, created_at_ms FROM internal_hosted_agents",
        ).all() as Array<{ agent_uid: string; principal_uid: string; participant_uid: string; runtime_binding_ref: string; created_at_ms: number }>;
        if (oldRows.length > 1) {
          throw new HostSecurityInvariantError("legacy hosted-agent singleton holds more than one row");
        }
        const oldRow = oldRows[0] ?? null;
        if (oldRow !== null && oldRow.runtime_binding_ref !== "spaces.native-hosted-codex/1") {
          throw new HostSecurityInvariantError("legacy hosted-agent runtime binding is not the Codex binding");
        }
        this._database.exec("DROP TRIGGER IF EXISTS internal_hosted_agents_update; DROP TRIGGER IF EXISTS internal_hosted_agents_delete; DROP TABLE internal_hosted_agents;");
        this._database.exec(`${INTERNAL_HOSTED_AGENTS_TABLE_SQL}; ${INTERNAL_HOSTED_AGENTS_UPDATE_TRIGGER_SQL}; ${INTERNAL_HOSTED_AGENTS_DELETE_TRIGGER_SQL};`);
        if (oldRow !== null) {
          this._database.query(
            "INSERT INTO internal_hosted_agents(runtime_binding_ref, agent_uid, principal_uid, participant_uid, created_at_ms) VALUES (?, ?, ?, ?, ?)",
          ).run(oldRow.runtime_binding_ref, oldRow.agent_uid, oldRow.principal_uid, oldRow.participant_uid, oldRow.created_at_ms);
        }
        this._database.exec("PRAGMA user_version = 8");
      });
      try { migration.immediate(); } catch (error) { throw normalizeSecurityError(error); }
      currentVersion = 8;
    }
    if (currentVersion === 8) {
      const migration = this._database.transaction(() => {
        this._database.exec(`
          ALTER TABLE principal_authentication_keys
            ADD COLUMN client_uid TEXT REFERENCES clients(client_uid);
          CREATE INDEX principal_authentication_keys_client
            ON principal_authentication_keys(client_uid, removed_at_ms);
          PRAGMA user_version = 9;
        `);
      });
      try { migration.immediate(); } catch (error) { throw normalizeSecurityError(error); }
      currentVersion = 9;
    }
    if (currentVersion === 9) {
      const migration = this._database.transaction(() => {
        this._database.exec(PAIRING_RECORDS_TABLE_SQL);
        this._database.exec("PRAGMA user_version = 10");
      });
      try { migration.immediate(); } catch (error) { throw normalizeSecurityError(error); }
      currentVersion = 10;
    }
    if (currentVersion === 10) {
      const migration = this._database.transaction(() => {
        this._database.exec(HOST_NOISE_PROVISIONING_SQL);
        this._database.exec("PRAGMA user_version = 11");
      });
      try { migration.immediate(); } catch (error) { throw normalizeSecurityError(error); }
      currentVersion = 11;
    }
    if (currentVersion === 11) {
      const migration = this._database.transaction(() => {
        this._database.exec(PAIRING_FINALIZATION_RECEIPTS_TABLE_SQL);
        this._database.exec("PRAGMA user_version = 12");
      });
      try { migration.immediate(); } catch (error) { throw normalizeSecurityError(error); }
      currentVersion = 12;
    }
    if (currentVersion === 12) {
      try { currentVersion = migrateHostAccountSourcePreference(this._database, currentVersion); }
      catch (error) { throw normalizeSecurityError(error); }
    }
  }
}

export class DurableHostSecurityStore extends DurableHostSecuritySchemaStore {
  constructor(configuration: DurableHostSecurityConfiguration) {
    super(configuration);
    try {
      this._migrate();
      this._reconcilePendingHostKeys();
      this._validateStoredClients();
      this._validateApprovalVerificationJournal();
      this._validateAuthoritativePrincipals();
      this._validatePrincipalAuthorizationFeed();
      this._validatePrincipalKeyHistory();
      this._validateHostedAgentIdentity();
      this._pairingRecords().validateStored();
      validatePairingFinalizationReceipts(this._database, this._pairingRecords());
      const recoverPairing = this._database.transaction(() => this._pairingRecords().cancelPendingAfterRestart());
      recoverPairing.immediate();
    } catch (error) {
      this._database.close(false);
      throw error;
    }
  }

}
