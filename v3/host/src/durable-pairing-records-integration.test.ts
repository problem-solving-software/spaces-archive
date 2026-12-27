import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { Database } from "bun:sqlite";
import {
  ClientKeyPurpose,
  ClientKind,
  ClientSchema,
  PairingTranscriptSchema,
  PurposeBoundSigningKeySchema,
} from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import type { Client, PairingTranscript } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import {
  DurableHostSecurityStore,
} from "./durable-host-security.ts";
import {
  MemoryHostKeyProvider,
  configuration,
  initialize,
  securityPath,
  signingPair,
  transportTestTimestamp,
  transportTestUid,
} from "./durable-host-security-helpers.ts";
import { TRANSPORT_TEST_DATE } from "./transport-test-fixture.ts";

class IntegrationStore extends DurableHostSecurityStore {
  pairingRecords() { return this._pairingRecords(); }
  insertAccepted(input: { tokenDigest: Uint8Array; claimDigest: Uint8Array; transcript: PairingTranscript }): void {
    const transaction = this._database.transaction(() => this._pairingRecords().insertAccepted(input));
    transaction.immediate();
  }
  approve(pairingUID: string, signature: Uint8Array): void {
    const transaction = this._database.transaction(() => this._pairingRecords().approve(pairingUID, signature));
    transaction.immediate();
  }
  schemaVersion(): number {
    return (this._database.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  }
  pairingRecordCount(): number {
    return (this._database.query("SELECT COUNT(*) AS count FROM pairing_records").get() as { count: number }).count;
  }
  registerDirect(client: Client): void {
    this._registerClientInsideTransaction(client, this._clock());
  }

  finalize(
    pairingUID: string,
    client: Client,
    clientSignature: Uint8Array,
    hostCountersignature: Uint8Array,
    shouldFail = false,
  ): void {
    const transaction = this._database.transaction(() => {
      this._pairingRecords().consume(pairingUID, clientSignature, hostCountersignature);
      this._registerClientInsideTransaction(client, this._clock());
      if (shouldFail) throw new Error("finalization failed");
    });
    transaction.immediate();
  }

}

function transcript(identity: ReturnType<typeof initialize>, uid: string, key: ReturnType<typeof signingPair>) {
  return create(PairingTranscriptSchema, {
    formatVersion: 1,
    protocolRevision: 1,
    pairingCeremonyUid: uid,
    hostUid: identity.hostUid,
    clientUid: transportTestUid("clt", 701),
    principalUid: identity.localOwnerPrincipal.principalUid,
    participantUid: identity.localOwnerParticipant.participantUid,
    clientSigningKeys: [create(PurposeBoundSigningKeySchema, {
      key: key.publicKey,
      purpose: ClientKeyPurpose.AUTHENTICATION,
      fingerprintSha256: publicSigningKeyFingerprint(key.publicKey),
    })],
    clientDisplayName: "Integration phone",
    clientPlatformRef: "ios",
    createdAt: create(TimestampSchema, {
      seconds: BigInt(Math.floor((TRANSPORT_TEST_DATE.getTime() - 1_000) / 1_000)),
    }),
    expiresAt: create(TimestampSchema, {
      seconds: BigInt(Math.floor((TRANSPORT_TEST_DATE.getTime() + 60_000) / 1_000)),
    }),
    encryptionSuiteRef: "Noise_XX_25519_ChaChaPoly_SHA256",
    approvalMethodRef: "local-user-presence",
  });
}

function client(identity: ReturnType<typeof initialize>, key: ReturnType<typeof signingPair>, transcriptDigest: Uint8Array) {
  return create(ClientSchema, {
    clientUid: transportTestUid("clt", 701),
    hostUid: identity.hostUid,
    displayName: "Integration phone",
    platformRef: "ios",
    principalUid: identity.localOwnerPrincipal.principalUid,
    participantUid: identity.localOwnerParticipant.participantUid,
    kind: ClientKind.IPHONE,
    pairedAt: transportTestTimestamp(),
    pairingTranscriptSha256: transcriptDigest,
    signingKeys: [create(PurposeBoundSigningKeySchema, {
      key: key.publicKey,
      purpose: ClientKeyPurpose.AUTHENTICATION,
      fingerprintSha256: publicSigningKeyFingerprint(key.publicKey),
    })],
  });
}

function accepted(store: IntegrationStore, identity: ReturnType<typeof initialize>, uid: string, key: ReturnType<typeof signingPair>) {
  const value = transcript(identity, uid, key);
  store.insertAccepted({
    tokenDigest: new Uint8Array(32).fill(1),
    claimDigest: new Uint8Array(32).fill(2),
    transcript: value,
  });
  return value;
}

describe("durable pairing finalization integration", () => {
  test("restart cancels pending challenges without creating trust or erasing audit digests", () => {
    const path = securityPath();
    const provider = new MemoryHostKeyProvider();
    let store = new IntegrationStore(configuration(path, provider));
    const identity = initialize(store, signingPair().publicKey);
    const key = signingPair();
    const pending = transportTestUid("prc", 710);
    const approved = transportTestUid("prc", 711);
    accepted(store, identity, pending, key);
    accepted(store, identity, approved, key);
    store.approve(approved, new Uint8Array(64).fill(9));
    const before = [pending, approved].map((uid) => store.pairingRecords().read(uid)!);
    store.close();
    store = new IntegrationStore(configuration(path, provider));
    try {
      for (const previous of before) {
        const recovered = store.pairingRecords().read(previous.pairingCeremonyUid)!;
        expect(recovered.state).toBe("cancelled");
        expect(recovered.transcript).toBeUndefined();
        expect(recovered.tokenDigest).toEqual(previous.tokenDigest);
        expect(recovered.claimDigest).toEqual(previous.claimDigest);
        expect(recovered.transcriptDigest).toEqual(previous.transcriptDigest);
        expect(recovered.hostApprovalSignature).toEqual(previous.hostApprovalSignature);
        expect(store.client(previous.transcript!.clientUid)).toBeUndefined();
      }
      expect(store.principalByAuthenticationFingerprint(
        Buffer.from(publicSigningKeyFingerprint(key.publicKey)).toString("hex"),
      )).toBeUndefined();
      expect(store.pairingRecordCount()).toBe(2);
      expect(store.identity().hostUid).toBe(identity.hostUid);
    } finally { store.close(); }
  });

  test("restores approved ceremony and removes Client trust when finalization rolls back", () => {
    const path = securityPath();
    const store = new IntegrationStore(configuration(path, new MemoryHostKeyProvider()));
    const identity = initialize(store, signingPair().publicKey);
    const clientKey = signingPair();
    const uid = transportTestUid("prc", 700);
    try {
      const value = accepted(store, identity, uid, clientKey);
      store.approve(uid, new Uint8Array(64).fill(3));
      const digest = store.pairingRecords().read(uid)?.transcriptDigest;
      expect(digest).toBeDefined();
      expect(() => store.registerDirect(client(identity, clientKey, digest!))).toThrow("transaction");
      expect(() => store.finalize(
        uid,
        client(identity, clientKey, digest!),
        new Uint8Array(64).fill(4),
        new Uint8Array(64).fill(5),
        true,
      )).toThrow("finalization failed");
      expect(store.pairingRecords().read(uid)?.state).toBe("approved");
      expect(store.client(value.clientUid)).toBeUndefined();
      expect(store.principalByAuthenticationFingerprint(
        Buffer.from(publicSigningKeyFingerprint(clientKey.publicKey)).toString("hex"),
      )).toBeUndefined();
    } finally {
      store.close();
    }
  });

  test("commits consumed ceremony, Client, and trusted key across reopen", () => {
    const path = securityPath();
    const provider = new MemoryHostKeyProvider();
    let store = new IntegrationStore(configuration(path, provider));
    const identity = initialize(store, signingPair().publicKey);
    const clientKey = signingPair();
    const uid = transportTestUid("prc", 702);
    const value = accepted(store, identity, uid, clientKey);
    store.approve(uid, new Uint8Array(64).fill(6));
    const digest = store.pairingRecords().read(uid)?.transcriptDigest;
    expect(digest).toBeDefined();
    store.finalize(uid, client(identity, clientKey, digest!), new Uint8Array(64).fill(7), new Uint8Array(64).fill(8));
    const consumed = store.pairingRecords().read(uid);
    expect(consumed?.state).toBe("consumed");
    expect(consumed?.transcript).toBeUndefined();
    expect(consumed?.transcriptDigest).toEqual(digest);
    expect(store.client(value.clientUid)?.clientUid).toBe(value.clientUid);
    store.close();
    store = new IntegrationStore(configuration(path, provider));
    try {
      expect(store.pairingRecords().read(uid)?.state).toBe("consumed");
      expect(store.client(value.clientUid)?.clientUid).toBe(value.clientUid);
      expect(store.principalByAuthenticationFingerprint(
        Buffer.from(publicSigningKeyFingerprint(clientKey.publicKey)).toString("hex"),
      )).toBeDefined();
    } finally {
      store.close();
    }
  });

  test("migration from schema 9 creates an empty pairing table and preserves identity", () => {
    const path = securityPath();
    const provider = new MemoryHostKeyProvider();
    let store = new IntegrationStore(configuration(path, provider));
    const identity = initialize(store, signingPair().publicKey);
    store.close();
    const database = new Database(path);
    // Restore the complete v9 shape before exercising every subsequent migration.
    database.exec("DROP TABLE pairing_finalization_receipts; DROP TABLE host_noise_provisioning; DROP TABLE pairing_records; PRAGMA user_version = 9;");
    database.close(false);
    store = new IntegrationStore(configuration(path, provider));
    try {
      expect(store.identity().hostUid).toBe(identity.hostUid);
      expect(store.pairingRecords().validateStored()).toBeUndefined();
      expect(store.pairingRecordCount()).toBe(0);
      expect(store.schemaVersion()).toBe(12);
    } finally {
      store.close();
    }
  });
});
