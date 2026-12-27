import { create } from "@bufbuild/protobuf";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  PublicSigningKeySchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type {
  DurableHostSecurityConfiguration,
  HostSigningKeyProvider,
} from "./durable-host-security-types.ts";
import { INTERNAL_INTELLIGENCE_RUNTIME_BINDING_REF } from "./durable-host-security-types.ts";
import { DurableHostSecurityStore } from "./durable-host-security-store.ts";
import { HostSecurityInvariantError } from "./durable-host-security-utils.ts";
import { transportTestUid } from "./transport-test-fixture.ts";

const directories: string[] = [];
const fixedDate = new Date("2026-08-23T12:00:00.000Z");

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function securityPath(): string {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-hosted-agent-"));
  directories.push(directory);
  return join(directory, "security.sqlite3");
}

function provider(): HostSigningKeyProvider {
  const publicKey = create(PublicSigningKeySchema, {
    algorithm: SigningAlgorithm.ED25519,
    publicKey: new Uint8Array(32).fill(0x44),
  });
  return {
    reserveHandle: () => "host-key",
    createAt: () => ({ handle: "host-key", publicKey, protection: "test-only-memory" }),
    publicKey: () => publicKey,
    sign: () => new Uint8Array(64),
    destroy: () => {},
  };
}

function configuration(path: string): DurableHostSecurityConfiguration {
  let counter = 1;
  return {
    path,
    keyProvider: provider(),
    assertExclusiveHostOwnership: () => {},
    uid: (prefix) => transportTestUid(prefix, 8_000 + counter++),
    verifyBootstrapEvidence: () => true,
    authorizeTrustMutation: () => false,
    preferredHostSigningAlgorithms: [SigningAlgorithm.ED25519],
    clock: () => fixedDate,
  };
}

function openInitialized(path: string): DurableHostSecurityStore {
  const store = new DurableHostSecurityStore(configuration(path));
  store.initialize({
    principalDisplayName: "Owner",
    participantDisplayName: "Owner",
    authenticationKey: create(PublicSigningKeySchema, {
      algorithm: SigningAlgorithm.ED25519,
      publicKey: new Uint8Array(32).fill(0x55),
    }),
    evidence: { case: "local-user-approval", approvalReference: "test" },
  });
  return store;
}

test("creates exactly one keyless hosted Principal, Participant, binding, and authorization record", () => {
  const path = securityPath();
  const store = openInitialized(path);
  const identity = store.ensureInternalHostedAgent();

  expect(identity.runtimeBindingRef).toBe("spaces.native-hosted-codex/1");
  expect(identity.principal.principalUid).toBe(identity.principalUid);
  expect(identity.principal.keys).toHaveLength(0);
  expect(identity.principal.localOwner).toBe(false);
  expect(identity.participant.participantUid).toBe(identity.participantUid);
  expect(identity.participant.agentUid).toBe(identity.agentUid);
  expect(store.findPrincipal(identity.principalUid)?.keys).toHaveLength(0);
  expect(store.readPrincipalAuthorizationChanges(0)).toHaveLength(2);
  expect(store.readPrincipalAuthorizationChanges(0).at(-1)?.principalUid).toBe(identity.principalUid);
  store.close();
});

test("reads an existing hosted identity without creating one", () => {
  const store = openInitialized(securityPath());
  expect(store.internalHostedAgent()).toBeUndefined();
  const created = store.ensureInternalHostedAgent();
  expect(store.internalHostedAgent()).toEqual(created);
  store.close();
});

test("is idempotent in-process and across reopen", () => {
  const path = securityPath();
  const store = openInitialized(path);
  const first = store.ensureInternalHostedAgent();
  expect(store.ensureInternalHostedAgent()).toEqual(first);
  store.close();

  const reopened = new DurableHostSecurityStore(configuration(path));
  expect(reopened.ensureInternalHostedAgent()).toEqual(first);
  expect(reopened.readPrincipalAuthorizationChanges(0)).toHaveLength(2);
  reopened.close();
});

test("supports distinct durable Codex and Apple Intelligence identities", () => {
  const path = securityPath();
  const store = openInitialized(path);
  const codex = store.ensureInternalHostedAgent();
  const intelligence = store.ensureInternalHostedAgent(INTERNAL_INTELLIGENCE_RUNTIME_BINDING_REF);
  expect(intelligence.runtimeBindingRef).toBe(INTERNAL_INTELLIGENCE_RUNTIME_BINDING_REF);
  expect(intelligence.principal.displayName).toBe("Apple Intelligence");
  expect(intelligence.participant.displayName).toBe("Apple Intelligence");
  expect(store.internalHostedAgents()).toHaveLength(2);
  expect(new Set(store.internalHostedAgents().map(({ agentUid }) => agentUid)).size).toBe(2);
  expect(store.ensureInternalHostedAgent(INTERNAL_INTELLIGENCE_RUNTIME_BINDING_REF)).toEqual(intelligence);
  expect(store.ensureInternalHostedAgent()).toEqual(codex);
  store.close();
  const reopened = new DurableHostSecurityStore(configuration(path));
  expect(reopened.ensureInternalHostedAgent(INTERNAL_INTELLIGENCE_RUNTIME_BINDING_REF)).toEqual(intelligence);
  expect(reopened.ensureInternalHostedAgent()).toEqual(codex);
  expect(reopened.internalHostedAgents()).toHaveLength(2);
  reopened.close();
});

test("migrates the singleton table without changing the Codex identity", () => {
  const path = securityPath();
  const store = openInitialized(path);
  const codex = store.ensureInternalHostedAgent();
  store.close();
  const database = new Database(path);
  database.exec("DROP INDEX principal_authentication_keys_client; ALTER TABLE principal_authentication_keys DROP COLUMN client_uid;");
  database.exec("DROP TRIGGER internal_hosted_agents_update; DROP TRIGGER internal_hosted_agents_delete; DROP TABLE internal_hosted_agents;");
  database.exec(`CREATE TABLE internal_hosted_agents (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    agent_uid TEXT NOT NULL UNIQUE,
    principal_uid TEXT NOT NULL UNIQUE,
    participant_uid TEXT NOT NULL UNIQUE,
    runtime_binding_ref TEXT NOT NULL UNIQUE,
    created_at_ms INTEGER NOT NULL
  ) STRICT`);
  database.query("INSERT INTO internal_hosted_agents VALUES (1, ?, ?, ?, ?, ?)").run(codex.agentUid, codex.principalUid, codex.participantUid, codex.runtimeBindingRef, fixedDate.getTime());
  database.exec("DROP TABLE pairing_finalization_receipts; DROP TABLE pairing_records; DROP TABLE host_noise_provisioning; PRAGMA user_version = 7");
  database.close();
  const reopened = new DurableHostSecurityStore(configuration(path));
  expect(reopened.internalHostedAgent()).toEqual(codex);
  expect(reopened.ensureInternalHostedAgent(INTERNAL_INTELLIGENCE_RUNTIME_BINDING_REF, {
    agentUid: transportTestUid("agt", 8_201),
    principalUid: transportTestUid("pri", 8_201),
    participantUid: transportTestUid("prt", 8_201),
  }).participant.displayName).toBe("Apple Intelligence");
  reopened.close();
});

test("concurrent stores converge on the one durable identity", () => {
  const path = securityPath();
  const first = openInitialized(path);
  const second = new DurableHostSecurityStore(configuration(path));
  const firstIdentity = first.ensureInternalHostedAgent({
    agentUid: transportTestUid("agt", 8_101),
    principalUid: transportTestUid("pri", 8_101),
    participantUid: transportTestUid("prt", 8_101),
  });
  const secondIdentity = second.ensureInternalHostedAgent({
    agentUid: transportTestUid("agt", 8_102),
    principalUid: transportTestUid("pri", 8_102),
    participantUid: transportTestUid("prt", 8_102),
  });
  expect(secondIdentity).toEqual(firstIdentity);
  expect(second.readPrincipalAuthorizationChanges(0)).toHaveLength(2);
  first.close();
  second.close();
});

test("ignores fresh valid candidates after the fixed binding exists", () => {
  const path = securityPath();
  const store = openInitialized(path);
  const identity = store.ensureInternalHostedAgent();
  const before = store.readPrincipalAuthorizationChanges(0);
  const reopened = store.ensureInternalHostedAgent({
    agentUid: transportTestUid("agt", 9_001),
    principalUid: transportTestUid("pri", 9_001),
    participantUid: transportTestUid("prt", 9_001),
  });
  expect(reopened).toEqual(identity);
  expect(store.readPrincipalAuthorizationChanges(0)).toEqual(before);
  store.close();
  const reopenedStore = new DurableHostSecurityStore(configuration(path));
  expect(reopenedStore.ensureInternalHostedAgent({
    agentUid: transportTestUid("agt", 9_002),
    principalUid: transportTestUid("pri", 9_002),
    participantUid: transportTestUid("prt", 9_002),
  })).toEqual(identity);
  expect(reopenedStore.readPrincipalAuthorizationChanges(0)).toEqual(before);
  reopenedStore.close();
});

test("rejects malformed explicit candidates both before and after creation", () => {
  const path = securityPath();
  const store = openInitialized(path);
  const malformed = {
    agentUid: "agt_not-a-uuid",
    principalUid: transportTestUid("pri", 9_101),
    participantUid: transportTestUid("prt", 9_101),
  };
  expect(() => store.ensureInternalHostedAgent(malformed)).toThrow(HostSecurityInvariantError);
  const identity = store.ensureInternalHostedAgent();
  expect(() => store.ensureInternalHostedAgent(malformed)).toThrow(HostSecurityInvariantError);
  expect(store.ensureInternalHostedAgent()).toEqual(identity);
  store.close();
});

test("fails closed when the durable identity is partial", () => {
  const path = securityPath();
  const store = openInitialized(path);
  store.ensureInternalHostedAgent();
  store.close();
  const database = new Database(path);
  database.exec("DROP TRIGGER internal_hosted_agents_update");
  database.query("UPDATE internal_hosted_agents SET runtime_binding_ref = 'wrong'").run();
  database.close();
  expect(() => new DurableHostSecurityStore(configuration(path))).toThrow(HostSecurityInvariantError);
});

test("fails closed when the immutable binding trigger is removed", () => {
  const path = securityPath();
  const store = openInitialized(path);
  store.ensureInternalHostedAgent();
  store.close();
  const database = new Database(path);
  database.exec("DROP TRIGGER internal_hosted_agents_update");
  database.close();
  expect(() => new DurableHostSecurityStore(configuration(path))).toThrow(HostSecurityInvariantError);
});

test("fails closed when the legacy singleton carries a tampered runtime binding", () => {
  const path = securityPath();
  const store = openInitialized(path);
  const codex = store.ensureInternalHostedAgent();
  store.close();
  const database = new Database(path);
  database.exec("DROP TRIGGER internal_hosted_agents_update; DROP TRIGGER internal_hosted_agents_delete; DROP TABLE internal_hosted_agents;");
  database.exec(`CREATE TABLE internal_hosted_agents (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    agent_uid TEXT NOT NULL UNIQUE,
    principal_uid TEXT NOT NULL UNIQUE,
    participant_uid TEXT NOT NULL UNIQUE,
    runtime_binding_ref TEXT NOT NULL UNIQUE,
    created_at_ms INTEGER NOT NULL
  ) STRICT`);
  database.query("INSERT INTO internal_hosted_agents VALUES (1, ?, ?, ?, ?, ?)").run(codex.agentUid, codex.principalUid, codex.participantUid, "spaces.native-hosted-tampered/1", 1);
  database.exec("DROP TABLE pairing_finalization_receipts; DROP TABLE pairing_records; DROP TABLE host_noise_provisioning; PRAGMA user_version = 7");
  database.close();
  expect(() => new DurableHostSecurityStore(configuration(path))).toThrow(HostSecurityInvariantError);
});

test("fails closed for a precreated non-canonical schema-v7 table", () => {
  const path = securityPath();
  const store = openInitialized(path);
  store.close();
  const database = new Database(path);
  database.exec("DROP TRIGGER internal_hosted_agents_update");
  database.exec("DROP TRIGGER internal_hosted_agents_delete");
  database.exec("DROP TABLE internal_hosted_agents");
  database.exec("CREATE TABLE internal_hosted_agents (singleton INTEGER PRIMARY KEY) STRICT");
  database.exec("DROP TABLE pairing_records; PRAGMA user_version = 6");
  database.close();
  expect(() => new DurableHostSecurityStore(configuration(path))).toThrow(HostSecurityInvariantError);
});

test("fails closed when the hosted Principal survives without the singleton binding", () => {
  const path = securityPath();
  const store = openInitialized(path);
  store.ensureInternalHostedAgent();
  store.close();
  const database = new Database(path);
  database.exec("DROP TRIGGER internal_hosted_agents_update");
  database.exec("DROP TRIGGER internal_hosted_agents_delete");
  database.exec("DROP TABLE internal_hosted_agents");
  database.exec("DROP TABLE pairing_records; PRAGMA user_version = 6");
  database.close();
  expect(() => new DurableHostSecurityStore(configuration(path))).toThrow(HostSecurityInvariantError);
});

test("fails closed when the stored Participant bytes are non-canonical", () => {
  const path = securityPath();
  const store = openInitialized(path);
  const identity = store.ensureInternalHostedAgent();
  store.close();
  const database = new Database(path);
  const row = database.query(
    "SELECT message FROM participants WHERE participant_uid = ?",
  ).get(identity.participantUid) as { message: Uint8Array };
  database.query(
    "UPDATE participants SET message = ? WHERE participant_uid = ?",
  ).run(Uint8Array.from([...row.message, 0x78, 0x00]), identity.participantUid);
  database.close();
  expect(() => new DurableHostSecurityStore(configuration(path))).toThrow(HostSecurityInvariantError);
});
