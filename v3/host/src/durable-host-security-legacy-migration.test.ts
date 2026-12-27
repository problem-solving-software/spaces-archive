import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { DurableHostSecurityStore } from "./durable-host-security.ts";
import {
  MemoryHostKeyProvider,
  configuration,
  initialize,
  securityPath,
  signingPair,
} from "./durable-host-security-helpers.ts";

test("migrates schema-v1 identity databases to crash-safe Host key journals", () => {
  const path = securityPath();
  const provider = new MemoryHostKeyProvider();
  const config = configuration(path, provider);
  const original = new DurableHostSecurityStore(config);
  const identity = initialize(original, signingPair().publicKey);
  original.close();

  const legacy = new Database(path, { strict: true });
  legacy.exec(`
    DROP INDEX principal_authentication_keys_client;
    ALTER TABLE principal_authentication_keys DROP COLUMN client_uid;
    DROP TRIGGER principal_authorization_changes_update;
    DROP TRIGGER principal_authorization_changes_delete;
    DROP TABLE principal_authorization_changes;
    DROP TABLE principal_authorization_head;
    DROP TRIGGER user_presence_approval_verifications_update;
    DROP TRIGGER user_presence_approval_verifications_delete;
    DROP TABLE user_presence_approval_verifications;
    DROP TABLE pending_host_key_creations;
    DROP TABLE pending_host_key_destructions;
    DROP TABLE pairing_finalization_receipts;
    DROP TABLE pairing_records;
    DROP TABLE host_noise_provisioning;
    PRAGMA user_version = 1;
  `);
  legacy.close(false);

  const migrated = new DurableHostSecurityStore(config);
  try {
    expect(migrated.identity().hostUid).toBe(identity.hostUid);
    expect(migrated.integrityCheck()).toBe("ok");
    const database = new Database(path, { readonly: true, strict: true });
    try {
      expect((database.query("PRAGMA user_version").get() as { user_version: number })
        .user_version).toBe(12);
      expect((database.query(
        "SELECT count(*) AS count FROM pending_host_key_creations",
      ).get() as { count: number }).count).toBe(0);
      expect((database.query(
        "SELECT count(*) AS count FROM pending_host_key_destructions",
      ).get() as { count: number }).count).toBe(0);
    } finally {
      database.close(false);
    }
  } finally {
    migrated.close();
  }
});

test("migrates an authentic populated schema-v5 Principal directory", () => {
  const path = securityPath();
  const provider = new MemoryHostKeyProvider();
  const config = configuration(path, provider);
  const original = new DurableHostSecurityStore(config);
  const identity = initialize(original, signingPair().publicKey);
  original.close();

  const legacy = new Database(path, { strict: true });
  legacy.exec(`
    DROP INDEX principal_authentication_keys_client;
    ALTER TABLE principal_authentication_keys DROP COLUMN client_uid;
    DROP TRIGGER principal_key_history_update;
    DROP TRIGGER principal_key_history_delete;
    DROP TABLE principal_key_history;
    DROP INDEX principals_directory;
    ALTER TABLE principals DROP COLUMN lifecycle_state;
    ALTER TABLE principals DROP COLUMN kind;
    DROP TABLE pairing_finalization_receipts;
    DROP TABLE pairing_records;
    DROP TABLE host_noise_provisioning;
    PRAGMA user_version = 5;
  `);
  legacy.close(false);

  const migrated = new DurableHostSecurityStore(config);
  try {
    expect(migrated.findPrincipal(identity.localOwnerPrincipal.principalUid))
      .toEqual(identity.localOwnerPrincipal);
    const database = new Database(path, { readonly: true, strict: true });
    try {
      expect((database.query("PRAGMA user_version").get() as {
        user_version: number;
      }).user_version).toBe(12);
      expect((database.query(
        "SELECT count(*) AS count FROM principal_key_history",
      ).get() as { count: number }).count).toBe(1);
      expect((database.query(
        "SELECT kind FROM principal_key_history",
      ).get() as { kind: string }).kind).toBe("baseline");
    } finally {
      database.close(false);
    }
  } finally {
    migrated.close();
  }
});
