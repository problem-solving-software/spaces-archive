import { describe, expect, test } from "bun:test";
import { createHash, sign, generateKeyPairSync } from "node:crypto";
import { Database } from "bun:sqlite";
import { create as message } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { SubmitPairingClaimRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import { PairingQrPayloadSchema, PurposeBoundEncryptionKeySchema, PurposeBoundSigningKeySchema, ClientKeyPurpose } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { SigningAlgorithm, PublicSigningKeySchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import { pairingClaimSigningMaterial } from "../../shared/ts/pairing-claim-signatures.ts";
import { pairingEncryptionKeyFingerprint } from "../../shared/ts/pairing-encryption-keys.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { PAIRING_RECORDS_TABLE_SQL, DurablePairingRecords } from "./durable-pairing-records.ts";
import { DurableHostPairingClaimAdmission, type HostPairingClaimContext } from "./durable-host-pairing-claims.ts";
import { PairingClaimRateLimiter } from "./pairing-claim-rate-limit.ts";

function pair() { const p = generateKeyPairSync("ed25519"); const der = p.publicKey.export({ type: "spki", format: "der" }); return { privateKey: p.privateKey, publicKey: message(PublicSigningKeySchema, { algorithm: SigningAlgorithm.ED25519, publicKey: new Uint8Array(der.subarray(-32)) }) }; }

function fixture() {
  const now = new Date(Date.now() - 1_000); const host = pair(); const phone = pair();
  const token = new Uint8Array(16).fill(7);
  const hostNoise = message(PurposeBoundEncryptionKeySchema, { suiteRef: "Noise_XX_25519_ChaChaPoly_SHA256", publicKey: new Uint8Array(32).fill(8), purpose: ClientKeyPurpose.NOISE_STATIC, fingerprintSha256: new Uint8Array(32) }); hostNoise.fingerprintSha256 = pairingEncryptionKeyFingerprint(hostNoise);
  const qr = message(PairingQrPayloadSchema, { formatVersion: 1, pairingCeremonyUid: "prc_018f0e7e2a0b72598000000000000001", hostUid: "host_018f0e7e2a0b72598000000000000001", hostDisplayName: "Host", hostSigningKey: host.publicKey, hostEphemeralKey: new Uint8Array(32).fill(1), nonce: new Uint8Array(32).fill(2), claimToken: new Uint8Array(), expiresAt: message(TimestampSchema, { seconds: BigInt(Math.floor((now.getTime() + 600_000) / 1000)) }), hostNoiseStaticKey: hostNoise });
  const claim = message(SubmitPairingClaimRequestSchema, { pairingCeremonyUid: qr.pairingCeremonyUid, claimToken: token, displayName: "Phone", platformRef: "ios", signingKeys: [message(PurposeBoundSigningKeySchema, { key: phone.publicKey, purpose: ClientKeyPurpose.AUTHENTICATION, fingerprintSha256: publicSigningKeyFingerprint(phone.publicKey) })], encryptionKeys: [hostNoise], phoneNonce: new Uint8Array(32).fill(3), phoneEphemeralKey: new Uint8Array(32).fill(4), hostUid: qr.hostUid, hostSigningKeyFingerprintSha256: publicSigningKeyFingerprint(host.publicKey) });
  const material = pairingClaimSigningMaterial(claim); claim.keyPossessionSignatures = [new Uint8Array(sign(null, material.signingPayloads[0]!, phone.privateKey))];
  const context: HostPairingClaimContext = { qrPayload: qr, claimTokenDigest: new Uint8Array(createHash("sha256").update(token).digest()), clientUid: "clt_018f0e7e2a0b72598000000000000002", principalUid: "pri_018f0e7e2a0b72598000000000000003", participantUid: "prt_018f0e7e2a0b72598000000000000004", userPresenceChallengeSha256: new Uint8Array(32).fill(5), approvalMethodRef: "local-user-presence", createdAt: now };
  return { claim, context, token, phonePrivateKey: phone.privateKey };
}

describe("durable Host pairing claim admission", () => {
  test("admits a signed claim, stores digests only, and returns exact retries", () => {
    const db = new Database(":memory:"); db.exec(PAIRING_RECORDS_TABLE_SQL); const records = new DurablePairingRecords(db, () => new Date()); const f = fixture(); const admission = new DurableHostPairingClaimAdmission(records);
    const first = db.transaction(() => admission.admit(f.claim, () => f.context, "test-channel")).immediate();
    expect(first.retry).toBe(false); expect(first.record.state).toBe("awaiting-approval"); expect(first.record.tokenDigest).toEqual(new Uint8Array(createHash("sha256").update(f.token).digest()));
    const retry = admission.admit(f.claim, () => f.context, "test-channel"); expect(retry.retry).toBe(true); expect(retry.transcript).toEqual(first.transcript);
    const raw = db.query("SELECT token_sha256, claim_sha256 FROM pairing_records").get() as { token_sha256: Uint8Array; claim_sha256: Uint8Array }; expect(raw.token_sha256).not.toEqual(f.token); expect(raw.claim_sha256).toEqual(new Uint8Array(createHash("sha256").update(canonicalProtoBytes(SubmitPairingClaimRequestSchema, f.claim)).digest()));
    db.close();
  });

  test("rejects a changed signed request without replacing the winner", () => {
    const db = new Database(":memory:"); db.exec(PAIRING_RECORDS_TABLE_SQL); const records = new DurablePairingRecords(db, () => new Date()); const f = fixture(); const admission = new DurableHostPairingClaimAdmission(records); db.transaction(() => admission.admit(f.claim, () => f.context, "test-channel")).immediate();
    const changed = { ...f.claim, displayName: "Different" };
    const changedMaterial = pairingClaimSigningMaterial(changed); changed.keyPossessionSignatures = [new Uint8Array(sign(null, changedMaterial.signingPayloads[0]!, f.phonePrivateKey))];
    expect(() => admission.admit(changed, () => f.context, "test-channel")).toThrow("pairing claim refused"); expect(records.read(f.claim.pairingCeremonyUid)?.transcript?.clientDisplayName).toBe("Phone"); db.close();
  });

  test("rejects invalid proof before creating a record", () => {
    const db = new Database(":memory:"); db.exec(PAIRING_RECORDS_TABLE_SQL); const records = new DurablePairingRecords(db, () => new Date()); const f = fixture(); const admission = new DurableHostPairingClaimAdmission(records);
    f.claim.keyPossessionSignatures[0]![0] = f.claim.keyPossessionSignatures[0]![0]! ^ 1;
    expect(() => admission.admit(f.claim, () => f.context, "test-channel")).toThrow("pairing claim refused");
    expect(records.read(f.claim.pairingCeremonyUid)).toBeUndefined(); db.close();
  });

  test("refuses expired or clock-rollback retries and reveals replay only for the token holder", () => {
    const db = new Database(":memory:"); db.exec(PAIRING_RECORDS_TABLE_SQL);
    const f = fixture(); let now = new Date(f.context.createdAt.getTime() + 1000);
    const records = new DurablePairingRecords(db, () => now);
    const admission = new DurableHostPairingClaimAdmission(records, undefined, () => now);
    const first = db.transaction(() => admission.admit(f.claim, () => f.context, "channel")).immediate();
    try {
      now = first.record.expiresAt;
      expect(() => admission.admit(f.claim, () => f.context, "channel")).toThrow("pairing claim refused");
      now = new Date(f.context.createdAt.getTime() - 1);
      expect(() => admission.admit(f.claim, () => f.context, "channel")).toThrow("pairing claim refused");
      now = new Date(f.context.createdAt.getTime() + 1000);
      db.transaction(() => {
        // Storage-only terminal transition: native approval/finalization is tested separately.
        records.approve(f.claim.pairingCeremonyUid, new Uint8Array(64));
        records.consume(f.claim.pairingCeremonyUid, new Uint8Array(64), new Uint8Array(64));
      }).immediate();
      expect(() => admission.admit(f.claim, () => f.context, "channel")).toThrow("PAIRING_TOKEN_REPLAYED");
      expect(() => admission.admit({ ...f.claim, claimToken: new Uint8Array(16).fill(99) }, () => f.context, "channel")).toThrow("pairing claim refused");
    } finally { db.close(); }
  });

  test("initial attempts are bounded while an accepted claim retains its separate polling lane", () => {
    const db = new Database(":memory:"); db.exec(PAIRING_RECORDS_TABLE_SQL);
    const f = fixture(); const records = new DurablePairingRecords(db);
    const admission = new DurableHostPairingClaimAdmission(records, new PairingClaimRateLimiter(() => 0));
    try {
      db.transaction(() => admission.admit(f.claim, () => f.context, "channel")).immediate();
      for (let i = 0; i < 20; i++) {
        expect(() => admission.admit({ ...f.claim, claimToken: new Uint8Array(16).fill(99) }, () => f.context, "channel")).toThrow("pairing claim refused");
      }
      expect(admission.admit(f.claim, () => f.context, "channel").retry).toBe(true);
      const other = fixture();
      other.claim.pairingCeremonyUid = other.context.qrPayload.pairingCeremonyUid = "prc_018f0e7e2a0b72598000000000000005";
      other.claim.keyPossessionSignatures = [new Uint8Array(sign(null, pairingClaimSigningMaterial(other.claim).signingPayloads[0]!, other.phonePrivateKey))];
      expect(() => db.transaction(() => admission.admit(other.claim, () => other.context, "channel")).immediate()).toThrow("pairing claim refused");
      expect(records.read(other.claim.pairingCeremonyUid)).toBeUndefined();
    } finally { db.close(); }
  });

  test("valid signatures cannot admit invalid encryption fingerprints or cross-role key reuse", () => {
    for (const reuse of [false, true]) {
      const db = new Database(":memory:"); db.exec(PAIRING_RECORDS_TABLE_SQL);
      const f = fixture(); const records = new DurablePairingRecords(db);
      const key = f.claim.encryptionKeys[0]!;
      if (reuse) {
        key.publicKey = f.claim.signingKeys[0]!.key!.publicKey;
        key.fingerprintSha256 = pairingEncryptionKeyFingerprint(key);
      } else key.fingerprintSha256 = new Uint8Array(32);
      f.claim.keyPossessionSignatures = [new Uint8Array(sign(null, pairingClaimSigningMaterial(f.claim).signingPayloads[0]!, f.phonePrivateKey))];
      const admission = new DurableHostPairingClaimAdmission(records);
      try {
        expect(() => db.transaction(() => admission.admit(f.claim, () => f.context, "channel")).immediate()).toThrow("pairing claim refused");
        expect(records.read(f.claim.pairingCeremonyUid)).toBeUndefined();
      } finally { db.close(); }
    }
  });
});
