import { describe, expect, test } from "bun:test";
import { create, toBinary } from "@bufbuild/protobuf";
import { Database } from "bun:sqlite";
import {
  ClientKeyPurpose,
  ClientKind,
  ClientSchema,
  PurposeBoundSigningKeySchema,
} from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import { PublicSigningKeySchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  MemoryHostKeyProvider,
  approved,
  configuration,
  createTransportTestFixture,
  initialize,
  securityPath,
  signingPair,
  signedClientHello,
  transportTestTimestamp,
  transportTestUid,
} from "./durable-host-security-helpers.ts";
import { DurableHostSecurityStore } from "./durable-host-security.ts";
import { DurableHostRouter } from "./host-router.ts";

function clientFor(identity: ReturnType<typeof initialize>, key: ReturnType<typeof signingPair>, clientUid = transportTestUid("clt", 1701)) {
  return create(ClientSchema, {
    clientUid,
    hostUid: identity.hostUid,
    displayName: "Paired phone",
    platformRef: "ios",
    principalUid: identity.localOwnerPrincipal.principalUid,
    participantUid: identity.localOwnerParticipant.participantUid,
    kind: ClientKind.IPHONE,
    pairedAt: transportTestTimestamp(),
    pairingTranscriptSha256: new Uint8Array(32).fill(0x51),
    signingKeys: [create(PurposeBoundSigningKeySchema, {
      key: key.publicKey,
      purpose: ClientKeyPurpose.AUTHENTICATION,
      fingerprintSha256: publicSigningKeyFingerprint(key.publicKey),
    })],
  });
}

describe("Client-derived Principal authentication provenance", () => {
  test("register, rotate, and revoke project only the Client key", () => {
    const path = securityPath();
    const provider = new MemoryHostKeyProvider();
    let store = new DurableHostSecurityStore(configuration(path, provider));
    const owner = signingPair();
    const first = signingPair();
    const replacement = signingPair();
    try {
      const identity = initialize(store, owner.publicKey);
      const client = clientFor(identity, first);
      store.registerApprovedClient(client, approved);
      const firstFingerprint = Buffer.from(publicSigningKeyFingerprint(first.publicKey)).toString("hex");
      expect(store.principalByAuthenticationFingerprint(firstFingerprint)?.principal.principalUid)
        .toBe(identity.localOwnerPrincipal.principalUid);
      expect(store.findPrincipal(identity.localOwnerPrincipal.principalUid)?.keys.some((key) =>
        Buffer.from(key.fingerprintSha256).toString("hex") === firstFingerprint && key.removedAt === undefined
      )).toBe(true);
      store.close();
      store = new DurableHostSecurityStore(configuration(path, provider));
      expect(store.principalByAuthenticationFingerprint(firstFingerprint)?.principal.principalUid)
        .toBe(identity.localOwnerPrincipal.principalUid);

      expect(() => store.rotateApprovedClientAuthenticationKey(
        client.clientUid, owner.publicKey, approved,
      )).toThrow("authentication key fingerprint already exists");
      expect(store.principalByAuthenticationFingerprint(firstFingerprint)).toBeDefined();
      store.rotateApprovedClientAuthenticationKey(client.clientUid, replacement.publicKey, approved);
      expect(store.principalByAuthenticationFingerprint(firstFingerprint)).toBeUndefined();
      const replacementFingerprint = Buffer.from(publicSigningKeyFingerprint(replacement.publicKey)).toString("hex");
      expect(store.principalByAuthenticationFingerprint(replacementFingerprint)?.principal.principalUid)
        .toBe(identity.localOwnerPrincipal.principalUid);

      store.revokeApprovedClient(client.clientUid, approved);
      store.close();
      store = new DurableHostSecurityStore(configuration(path, provider));
      expect(store.principalByAuthenticationFingerprint(replacementFingerprint)).toBeUndefined();
      expect(store.principalByAuthenticationFingerprint(Buffer.from(publicSigningKeyFingerprint(owner.publicKey)).toString("hex")))
        .toBeDefined();
    } finally {
      store.close();
    }
  });

  test("rejects an authentication-key collision without partial Client trust", () => {
    const path = securityPath();
    const store = new DurableHostSecurityStore(configuration(path, new MemoryHostKeyProvider()));
    const owner = signingPair();
    try {
      const identity = initialize(store, owner.publicKey);
      expect(() => store.registerApprovedClient(clientFor(identity, owner), approved)).toThrow();
      expect(store.client(transportTestUid("clt", 1701))).toBeUndefined();
      expect(store.findPrincipal(identity.localOwnerPrincipal.principalUid)?.keys).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  test("upgrades legacy Clients without backfilling and keeps legacy lifecycle safe", () => {
    const path = securityPath();
    const provider = new MemoryHostKeyProvider();
    let store = new DurableHostSecurityStore(configuration(path, provider));
    const owner = signingPair();
    const legacyKey = signingPair();
    const absentKey = signingPair();
    const replacement = signingPair();
    try {
      const identity = initialize(store, owner.publicKey);
      store.addPrincipalAuthenticationKey(identity.localOwnerPrincipal.principalUid, legacyKey.publicKey, approved);
      const first = clientFor(identity, legacyKey, transportTestUid("clt", 1751));
      const second = clientFor(identity, absentKey, transportTestUid("clt", 1752));
      store.close();
      const database = new Database(path, { strict: true });
      for (const client of [first, second]) {
        const auth = client.signingKeys[0]!.key!;
        database.query(
          "INSERT INTO clients(client_uid, principal_uid, participant_uid, message, authentication_key, authentication_fingerprint_hex, revoked_at_ms) VALUES (?, ?, ?, ?, ?, ?, NULL)",
        ).run(
          client.clientUid,
          client.principalUid,
          client.participantUid,
          toBinary(ClientSchema, client),
          toBinary(PublicSigningKeySchema, auth),
          Buffer.from(publicSigningKeyFingerprint(auth)).toString("hex"),
        );
      }
      database.query("DROP INDEX principal_authentication_keys_client").run();
      database.query("ALTER TABLE principal_authentication_keys DROP COLUMN client_uid").run();
      // Restore the complete v8 shape, including absence of later security tables.
      database.exec("DROP TABLE pairing_finalization_receipts; DROP TABLE host_noise_provisioning; DROP TABLE pairing_records; PRAGMA user_version = 8");
      database.close(false);

      store = new DurableHostSecurityStore(configuration(path, provider));
      const legacyFingerprint = Buffer.from(publicSigningKeyFingerprint(legacyKey.publicKey)).toString("hex");
      expect(store.principalByAuthenticationFingerprint(legacyFingerprint)).toBeDefined();
      expect(store.principalByAuthenticationFingerprint(Buffer.from(publicSigningKeyFingerprint(absentKey.publicKey)).toString("hex"))).toBeUndefined();
      store.revokeApprovedClient(first.clientUid, approved);
      expect(store.principalByAuthenticationFingerprint(legacyFingerprint)).toBeDefined();
      store.rotateApprovedClientAuthenticationKey(second.clientUid, replacement.publicKey, approved);
      const replacementFingerprint = Buffer.from(publicSigningKeyFingerprint(replacement.publicKey)).toString("hex");
      expect(store.principalByAuthenticationFingerprint(replacementFingerprint)).toBeDefined();
      store.close();
      store = new DurableHostSecurityStore(configuration(path, provider));
      expect(store.principalByAuthenticationFingerprint(replacementFingerprint)).toBeDefined();
    } finally {
      store.close();
    }
  });

  test("uses the independent Client key for remote auth and closes loopback sessions on revoke", () => {
    const path = securityPath();
    const fixture = createTransportTestFixture();
    const store = new DurableHostSecurityStore(configuration(path, new MemoryHostKeyProvider()));
    const ownerKey = signingPair();
    const clientKey = signingPair();
    try {
      const identity = initialize(store, ownerKey.publicKey);
      const client = clientFor(identity, clientKey);
      store.registerApprovedClient(client, approved);
      const router = new DurableHostRouter({
        ...fixture.configuration,
        serverHello: store.serverHello(fixture.configuration.serverHello),
        trustStore: store,
      });
      const remote = router.openConnection("non-loopback");
      expect("welcome" in remote.acceptClientHello(signedClientHello(
        remote.serverHello(), clientKey, { uid: client.clientUid, key: clientKey },
      ))).toBe(true);
      const loopback = router.openConnection("loopback");
      let closeCode: number | undefined;
      loopback.attachTerminationSink((code) => { closeCode = code; });
      expect("welcome" in loopback.acceptClientHello(
        signedClientHello(loopback.serverHello(), clientKey),
      )).toBe(true);
      store.revokeApprovedClient(client.clientUid, approved);
      expect(closeCode).toBe(4004);
    } finally {
      store.close();
      fixture.cleanup();
    }
  });

  test("rejects generic removal of a Client-derived key", () => {
    const path = securityPath();
    const store = new DurableHostSecurityStore(configuration(path, new MemoryHostKeyProvider()));
    const ownerKey = signingPair();
    const clientKey = signingPair();
    try {
      const identity = initialize(store, ownerKey.publicKey);
      const client = clientFor(identity, clientKey);
      store.registerApprovedClient(client, approved);
      const fingerprint = Buffer.from(publicSigningKeyFingerprint(clientKey.publicKey)).toString("hex");
      expect(() => store.removePrincipalAuthenticationKey(fingerprint, approved)).toThrow(
        "Client-derived key must be revoked through its Client",
      );
      const ownerFingerprint = Buffer.from(publicSigningKeyFingerprint(ownerKey.publicKey)).toString("hex");
      expect(() => store.removePrincipalAuthenticationKey(ownerFingerprint, approved)).toThrow(
        "the sole local-owner Principal must retain an authentication key",
      );
    } finally {
      store.close();
    }
  });

  test("fails closed on a tampered non-null Client provenance binding after reopen", () => {
    const path = securityPath();
    const provider = new MemoryHostKeyProvider();
    const store = new DurableHostSecurityStore(configuration(path, provider));
    const ownerKey = signingPair();
    const clientKey = signingPair();
    try {
      const identity = initialize(store, ownerKey.publicKey);
      const client = clientFor(identity, clientKey);
      store.registerApprovedClient(client, approved);
      const fingerprint = Buffer.from(publicSigningKeyFingerprint(clientKey.publicKey)).toString("hex");
      store.close();
      const database = new Database(path, { strict: true });
      database.query(
        "UPDATE principal_authentication_keys SET client_uid = ? WHERE fingerprint_hex = ?",
      ).run(transportTestUid("clt", 1999), fingerprint);
      database.close(false);
      expect(() => new DurableHostSecurityStore(configuration(path, provider)))
        .toThrow("authoritative Principal key projection is inconsistent");
      const restored = new Database(path, { strict: true });
      restored.query(
        "UPDATE principal_authentication_keys SET client_uid = ? WHERE fingerprint_hex = ?",
      ).run(client.clientUid, fingerprint);
      restored.query("UPDATE clients SET revoked_at_ms = ? WHERE client_uid = ?")
        .run(123, client.clientUid);
      restored.close(false);
      expect(() => new DurableHostSecurityStore(configuration(path, provider)))
        .toThrow("stored Client signing-key projection is invalid");
    } finally {
      try { store.close(); } catch { /* already closed after tamper setup */ }
    }
  });
});
