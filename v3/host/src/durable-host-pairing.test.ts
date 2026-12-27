import { HostPairingBegins } from "./host-pairing-begins.ts";
import { describe, expect, test } from "bun:test";
import { clone, create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { ApprovePairingRequestSchema, FinalizePairingRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import { LocalHostUserPresenceProofSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { PublicSigningKeySchema, SigningAlgorithm } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { pairingLocalApprovalDigest } from "../../shared/ts/pairing-local-approval.ts";
import { PAIRING_NATIVE_APPROVAL_METHOD, pairingLocalAttestationPayload } from "../../shared/ts/pairing-local-attestation.ts";
import { ClientKeyPurpose, PairingTranscriptSchema, PurposeBoundEncryptionKeySchema, PurposeBoundSigningKeySchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import type { Client, PairingTranscript } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { pairingEncryptionKeyFingerprint } from "../../shared/ts/pairing-encryption-keys.ts";
import { pairingHostCountersigningPayload, pairingTranscriptSigningMaterial } from "../../shared/ts/pairing-signatures.ts";
import { publicSigningKeyFingerprint, verifySessionAuthSignature } from "../../sdk/ts/src/session-auth.ts";
import { DurableHostSecurityStore } from "./durable-host-security.ts";
import { MemoryHostKeyProvider, approved, configuration, initialize, securityPath, signingPair, transportTestUid } from "./durable-host-security-helpers.ts";
import { TRANSPORT_TEST_DATE } from "./transport-test-fixture.ts";

class TestStore extends DurableHostSecurityStore {
  failRegistration = false;
  seed(transcript: PairingTranscript, approved = true): void {
    const tx = this._database.transaction(() => {
      this._pairingRecords().insertAccepted({ tokenDigest: new Uint8Array(32).fill(1), claimDigest: new Uint8Array(32).fill(2), transcript });
      const material = pairingTranscriptSigningMaterial(transcript);
      if (approved) this._pairingRecords().approve(transcript.pairingCeremonyUid, this.signWithHostIdentity(material.hostApprovalSigningPayload));
    });
    tx.immediate();
  }
  cancelNative(uid: string, begins: HostPairingBegins) { this._cancelPairingFromNative(uid, begins); }
  records() { return this._pairingRecords(); }
  changes() { return (this._database.query("SELECT total_changes() AS count").get() as { count: number }).count; }
  rejectReceiptWrites() {
    this._database.exec("CREATE TEMP TRIGGER reject_receipt BEFORE INSERT ON pairing_finalization_receipts BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END");
  }
  corruptReceipt(uid: string) {
    this._database.query("UPDATE pairing_finalization_receipts SET response = ? WHERE pairing_ceremony_uid = ?").run(new Uint8Array([0xff]), uid);
  }
  rejectApprovalWrite(reject: boolean): void {
    this._database.exec(reject
      ? "CREATE TEMP TRIGGER reject_approval BEFORE UPDATE ON pairing_records BEGIN SELECT RAISE(ABORT, 'injected approval write failure'); END"
      : "DROP TRIGGER reject_approval");
  }
  approveNative(...args: Parameters<TestStore["_approvePairingFromNative"]>) { return this._approvePairingFromNative(...args); }
  tamperApproval(uid: string): void { this._database.query("UPDATE pairing_records SET host_approval_signature = ? WHERE pairing_ceremony_uid = ?").run(new Uint8Array(64).fill(0xEE), uid); }
  protected override _registerClientInsideTransaction(client: Client, now: Date): void {
    super._registerClientInsideTransaction(client, now);
    if (this.failRegistration) throw new Error("injected registration failure");
  }
}

function noise(fill: number) {
  const key = create(PurposeBoundEncryptionKeySchema, { suiteRef: "Noise_XX_25519_ChaChaPoly_SHA256", publicKey: new Uint8Array(32).fill(fill), purpose: ClientKeyPurpose.NOISE_STATIC });
  key.fingerprintSha256 = pairingEncryptionKeyFingerprint(key);
  return key;
}

function fixture(configure?: (transcript: PairingTranscript) => void, approved = true) {
  const path = securityPath();
  const provider = new MemoryHostKeyProvider();
  let now = TRANSPORT_TEST_DATE;
  const store = new TestStore(configuration(path, provider, { clock: () => now }));
  const identity = initialize(store, signingPair().publicKey);
  const clientKey = signingPair();
  const uid = transportTestUid("prc", 940);
  const transcript = create(PairingTranscriptSchema, {
    formatVersion: 1, protocolRevision: 1, pairingCeremonyUid: uid, hostUid: identity.hostUid,
    clientUid: transportTestUid("clt", 941), principalUid: identity.localOwnerPrincipal.principalUid,
    participantUid: identity.localOwnerParticipant.participantUid, hostSigningKey: identity.activeSigningKey,
    clientSigningKeys: [create(PurposeBoundSigningKeySchema, { key: clientKey.publicKey, purpose: ClientKeyPurpose.AUTHENTICATION, fingerprintSha256: publicSigningKeyFingerprint(clientKey.publicKey) })],
    clientEncryptionKeys: [noise(9)], hostNoiseStaticKey: noise(8),
    hostEphemeralKey: new Uint8Array(32).fill(3), clientEphemeralKey: new Uint8Array(32).fill(4), hostNonce: new Uint8Array(32).fill(5), clientNonce: new Uint8Array(32).fill(6),
    clientDisplayName: "Test phone", clientPlatformRef: "ios",
    createdAt: create(TimestampSchema, { seconds: BigInt(Math.floor((TRANSPORT_TEST_DATE.getTime() - 1_000) / 1_000)) }),
    expiresAt: create(TimestampSchema, { seconds: BigInt(Math.floor((TRANSPORT_TEST_DATE.getTime() + 60_000) / 1_000)) }),
    encryptionSuiteRef: "Noise_XX_25519_ChaChaPoly_SHA256", approvalMethodRef: "local-user-presence", userPresenceChallengeSha256: new Uint8Array(32).fill(7),
  });
  configure?.(transcript);
  store.seed(transcript, approved);
  const material = pairingTranscriptSigningMaterial(transcript);
  const request = create(FinalizePairingRequestSchema, { pairingCeremonyUid: uid, clientUid: transcript.clientUid, transcriptSha256: material.transcriptDigest, clientTranscriptSignature: new Uint8Array(sign(null, material.clientSigningPayload, clientKey.privateKey)) });
  return { path, provider, store, identity, clientKey, transcript, material, request, setNow: (value: Date) => { now = value; } };
}

describe("durable Host pairing finalization", () => {
  test("native attestation approves only the exact stored challenge and creates no Client", () => {
    const nonce = new Uint8Array(32).fill(31);
    const f = fixture((t) => {
      t.approvalMethodRef = PAIRING_NATIVE_APPROVAL_METHOD;
      t.userPresenceChallengeSha256 = createHash("sha256").update(nonce).digest();
    }, false);
    try {
      const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const jwk = pair.publicKey.export({ format: "jwk" });
      const context = {
        ceremonyUid: f.transcript.pairingCeremonyUid, uiPeerDigest: new Uint8Array(32).fill(32),
        pinnedApprovalKey: create(PublicSigningKeySchema, { algorithm: SigningAlgorithm.P256_SHA256,
          publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]) }),
      };
      const proof = create(LocalHostUserPresenceProofSchema, {
        challengeNonce: nonce, methodRef: PAIRING_NATIVE_APPROVAL_METHOD,
        issuedAt: create(TimestampSchema, { seconds: BigInt(TRANSPORT_TEST_DATE.getTime() / 1000) }),
        expiresAt: create(TimestampSchema, { seconds: BigInt(TRANSPORT_TEST_DATE.getTime() / 1000 + 30) }),
      });
      proof.approvalDigestSha256 = pairingLocalApprovalDigest({ displayedTranscriptDigest: f.material.transcriptDigest,
        challengeNonce: nonce, issuedAt: proof.issuedAt!, expiresAt: proof.expiresAt! });
      proof.hostAttestation = sign("sha256", pairingLocalAttestationPayload(context.ceremonyUid, context.uiPeerDigest, proof.approvalDigestSha256),
        { key: pair.privateKey, dsaEncoding: "ieee-p1363" });
      const request = create(ApprovePairingRequestSchema, { pairingCeremonyUid: context.ceremonyUid,
        displayedTranscriptSha256: f.material.transcriptDigest, userPresence: proof });
      expect(() => f.store.approveNative(request, { ...context, uiPeerDigest: new Uint8Array(32) })).toThrow("pairing approval refused");
      const changed = clone(ApprovePairingRequestSchema, request);
      changed.userPresence!.challengeNonce = new Uint8Array(32).fill(33);
      changed.userPresence!.approvalDigestSha256 = pairingLocalApprovalDigest({
        displayedTranscriptDigest: f.material.transcriptDigest, challengeNonce: changed.userPresence!.challengeNonce,
        issuedAt: proof.issuedAt!, expiresAt: proof.expiresAt!,
      });
      changed.userPresence!.hostAttestation = sign("sha256", pairingLocalAttestationPayload(context.ceremonyUid,
        context.uiPeerDigest, changed.userPresence!.approvalDigestSha256), { key: pair.privateKey, dsaEncoding: "ieee-p1363" });
      expect(() => f.store.approveNative(changed, context)).toThrow("pairing approval refused");
      const overlong = clone(ApprovePairingRequestSchema, request);
      overlong.userPresence!.issuedAt!.seconds -= 2n;
      overlong.userPresence!.approvalDigestSha256 = pairingLocalApprovalDigest({
        displayedTranscriptDigest: f.material.transcriptDigest, challengeNonce: nonce,
        issuedAt: overlong.userPresence!.issuedAt!, expiresAt: proof.expiresAt!,
      });
      overlong.userPresence!.hostAttestation = sign("sha256", pairingLocalAttestationPayload(context.ceremonyUid,
        context.uiPeerDigest, overlong.userPresence!.approvalDigestSha256), { key: pair.privateKey, dsaEncoding: "ieee-p1363" });
      expect(() => f.store.approveNative(overlong, context)).toThrow("pairing approval refused");
      f.store.rejectApprovalWrite(true);
      expect(() => f.store.approveNative(request, context)).toThrow("pairing approval refused");
      expect(f.store.records().read(context.ceremonyUid)?.state).toBe("awaiting-approval");
      expect(f.store.records().read(context.ceremonyUid)?.hostApprovalSignature).toBeUndefined();
      f.store.rejectApprovalWrite(false);
      // This fixture exercises only durable verification, with no native challenge store. A real
      // controller must cancel/start over after a write failure; it cannot reuse consumed presence.
      f.store.approveNative(request, context);
      const record = f.store.records().read(context.ceremonyUid)!;
      expect(record.state).toBe("approved");
      expect(verifySessionAuthSignature(f.identity.activeSigningKey, f.material.hostApprovalSigningPayload, record.hostApprovalSignature!)).toBe(true);
      expect(f.store.client(f.transcript.clientUid)).toBeUndefined();
      expect(() => f.store.approveNative(request, context)).toThrow("pairing approval refused");
      expect(f.store.finalizeApprovedPairing(f.request).client?.clientUid).toBe(f.transcript.clientUid);
    } finally { f.store.close(); }
  });
  test("a valid signed approval cannot finalize after Host restart loses its native challenge", () => {
    const f = fixture();
    f.store.close();
    const reopened = new TestStore(configuration(f.path, f.provider));
    try {
      expect(reopened.records().read(f.transcript.pairingCeremonyUid)?.state).toBe("cancelled");
      expect(() => reopened.finalizeApprovedPairing(f.request)).toThrow("pairing finalization refused");
      expect(reopened.client(f.transcript.clientUid)).toBeUndefined();
      expect(reopened.principalByAuthenticationFingerprint(
        Buffer.from(publicSigningKeyFingerprint(f.clientKey.publicKey)).toString("hex"),
      )).toBeUndefined();
    } finally { reopened.close(); }
  });

  test("commits independent Client trust and verifies Host countersignature", () => {
    const f = fixture();
    var closed = false;
    try {
      const response = f.store.finalizeApprovedPairing(f.request);
      expect(response.client?.clientUid).toBe(f.transcript.clientUid);
      expect(f.store.records().read(f.transcript.pairingCeremonyUid)?.state).toBe("consumed");
      const record = f.store.records().read(f.transcript.pairingCeremonyUid);
      expect(record?.transcript).toBeUndefined();
      expect(record?.transcriptDigest).toEqual(f.material.transcriptDigest);
      expect(verifySessionAuthSignature(f.identity.activeSigningKey, pairingHostCountersigningPayload(f.material.transcriptDigest, f.request.clientTranscriptSignature), response.hostTranscriptSignature)).toBe(true);
      expect(f.store.client(f.transcript.clientUid)?.clientUid).toBe(f.transcript.clientUid);
      const changes = f.store.changes();
      expect(f.store.finalizeApprovedPairing(f.request)).toEqual(response);
      expect(f.store.changes()).toBe(changes);
      f.setNow(new Date(TRANSPORT_TEST_DATE.getTime() + 120_000));
      expect(f.store.finalizeApprovedPairing(f.request)).toEqual(response);
      f.store.close();
      closed = true;
      const reopened = new TestStore(configuration(f.path, f.provider));
      try {
        expect(reopened.records().read(f.transcript.pairingCeremonyUid)?.state).toBe("consumed");
        expect(reopened.client(f.transcript.clientUid)?.clientUid).toBe(f.transcript.clientUid);
        expect(reopened.finalizeApprovedPairing(f.request)).toEqual(response);
        expect(reopened.principalByAuthenticationFingerprint(
          Buffer.from(publicSigningKeyFingerprint(f.clientKey.publicKey)).toString("hex"),
        )?.principal.principalUid).toBe(f.identity.localOwnerPrincipal.principalUid);
      } finally { reopened.close(); }
    } finally { if (!closed) f.store.close(); }
  });

  test("rejects wrong proof without trust, and rolls back both facts on registration failure", () => {
    const f = fixture();
    try {
      const wrong = create(FinalizePairingRequestSchema, { ...f.request, clientTranscriptSignature: new Uint8Array(64).fill(1) });
      expect(() => f.store.finalizeApprovedPairing(wrong)).toThrow("pairing finalization refused");
      expect(f.store.records().read(f.transcript.pairingCeremonyUid)?.state).toBe("approved");
      f.store.failRegistration = true;
      expect(() => f.store.finalizeApprovedPairing(f.request)).toThrow("pairing finalization refused");
      expect(f.store.records().read(f.transcript.pairingCeremonyUid)?.state).toBe("approved");
      expect(f.store.client(f.transcript.clientUid)).toBeUndefined();
      expect(f.store.principalByAuthenticationFingerprint(
        Buffer.from(publicSigningKeyFingerprint(f.clientKey.publicKey)).toString("hex"),
      )).toBeUndefined();
    } finally { f.store.close(); }
  });

  test("rejects changed digest, bad Host approval, and expired ceremony", () => {
    const digestFixture = fixture();
    try {
      const wrongDigest = create(FinalizePairingRequestSchema, { ...digestFixture.request, transcriptSha256: new Uint8Array(32).fill(0xFD) });
      expect(() => digestFixture.store.finalizeApprovedPairing(wrongDigest)).toThrow("pairing finalization refused");
    } finally { digestFixture.store.close(); }

    const approvalFixture = fixture();
    try {
      approvalFixture.store.tamperApproval(approvalFixture.transcript.pairingCeremonyUid);
      expect(() => approvalFixture.store.finalizeApprovedPairing(approvalFixture.request)).toThrow("pairing finalization refused");
    } finally { approvalFixture.store.close(); }

    const expiredFixture = fixture();
    try {
      expiredFixture.setNow(new Date(TRANSPORT_TEST_DATE.getTime() + 120_000));
      expect(() => expiredFixture.store.finalizeApprovedPairing(expiredFixture.request)).toThrow("pairing finalization refused");
    } finally { expiredFixture.store.close(); }
  });

  test("refuses invalid declarations even when both transcript signatures are valid", () => {
    const changes: Array<(transcript: PairingTranscript) => void> = [
      (transcript) => { delete transcript.hostNoiseStaticKey; },
      (transcript) => { transcript.clientDisplayName = "é".repeat(129); },
      (transcript) => { transcript.clientDisplayName = "Phone\nApprove"; },
      (transcript) => {
        transcript.clientEncryptionKeys[0]!.publicKey = transcript.clientSigningKeys[0]!.key!.publicKey;
        transcript.clientEncryptionKeys[0]!.fingerprintSha256 = pairingEncryptionKeyFingerprint(transcript.clientEncryptionKeys[0]!);
      },
    ];
    for (const configure of changes) {
      const f = fixture(configure);
      try {
        expect(() => f.store.finalizeApprovedPairing(f.request)).toThrow("pairing finalization refused");
        expect(f.store.records().read(f.transcript.pairingCeremonyUid)?.state).toBe("approved");
        expect(f.store.client(f.transcript.clientUid)).toBeUndefined();
      } finally { f.store.close(); }
    }
  });
});


test("native cancellation prevents a correctly signed finalize and preserves terminal audit", () => {
  const f = fixture();
  const begins = new HostPairingBegins(() => f.store.identity(), { request() { throw new Error("unused"); } });
  try {
    const before = f.store.records().read(f.transcript.pairingCeremonyUid)!;
    f.store.cancelNative(f.transcript.pairingCeremonyUid, begins);
    const cancelled = f.store.records().read(f.transcript.pairingCeremonyUid)!;
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.transcript).toBeUndefined();
    expect(cancelled.transcriptDigest).toEqual(before.transcriptDigest);
    expect(cancelled.hostApprovalSignature).toEqual(before.hostApprovalSignature);
    expect(() => f.store.finalizeApprovedPairing(f.request)).toThrow("pairing finalization refused");
    expect(() => f.store.cancelNative(f.transcript.pairingCeremonyUid, begins)).not.toThrow();
    expect(() => f.store.cancelNative(transportTestUid("prc", 999), begins)).not.toThrow();
  } finally { begins.close(); f.store.close(); }
});

test("failed durable cancellation closes authority; restart cancels the rolled-back approval", () => {
  const f = fixture();
  const begins = new HostPairingBegins(() => f.store.identity(), { request() { throw new Error("unused"); } });
  try {
    f.store.rejectApprovalWrite(true);
    expect(() => f.store.cancelNative(f.transcript.pairingCeremonyUid, begins)).toThrow("pairing cancellation refused");
    expect(() => f.store.identity()).toThrow();
    expect(() => f.store.finalizeApprovedPairing(f.request)).toThrow("pairing finalization refused");
    const recovered = new TestStore(configuration(f.path, f.provider, { clock: () => TRANSPORT_TEST_DATE }));
    try {
      expect(recovered.records().read(f.transcript.pairingCeremonyUid)?.state).toBe("cancelled");
      expect(() => recovered.finalizeApprovedPairing(f.request)).toThrow("pairing finalization refused");
    } finally { recovered.close(); }
  } finally { begins.close(); f.store.close(); }
});


test("cancellation after consumption preserves paired Client and signature audit", () => {
  const f = fixture();
  const begins = new HostPairingBegins(() => f.store.identity(), { request() { throw new Error("unused"); } });
  try {
    const response = f.store.finalizeApprovedPairing(f.request);
    const before = f.store.records().read(f.transcript.pairingCeremonyUid);
    const clientBefore = f.store.client(response.client!.clientUid);
    f.store.cancelNative(f.transcript.pairingCeremonyUid, begins);
    expect(f.store.records().read(f.transcript.pairingCeremonyUid)).toEqual(before);
    expect(f.store.client(response.client!.clientUid)).toEqual(clientBefore);
  } finally { begins.close(); f.store.close(); }
});

test("finalization receipt refuses altered requests and revoked bindings without mutation", () => {
  const f = fixture();
  try {
    f.store.finalizeApprovedPairing(f.request);
    const before = f.store.changes();
    for (const mutate of [
      (r: typeof f.request) => { r.clientTranscriptSignature[0] = r.clientTranscriptSignature[0]! ^ 1; },
      (r: typeof f.request) => { r.transcriptSha256[0] = r.transcriptSha256[0]! ^ 1; },
      (r: typeof f.request) => { r.clientUid = transportTestUid("clt", 942); },
    ]) {
      const altered = clone(FinalizePairingRequestSchema, f.request); mutate(altered);
      expect(() => f.store.finalizeApprovedPairing(altered)).toThrow("pairing finalization refused");
    }
    expect(f.store.changes()).toBe(before);
    f.store.revokeApprovedClient(f.request.clientUid, approved);
    const revoked = f.store.changes();
    expect(() => f.store.finalizeApprovedPairing(f.request)).toThrow("pairing finalization refused");
    expect(f.store.client(f.request.clientUid)?.revoked).toBe(true);
    expect(f.store.changes()).toBe(revoked);
    f.store.close();
    const reopened = new TestStore(configuration(f.path, f.provider));
    try {
      expect(reopened.client(f.request.clientUid)?.revoked).toBe(true);
      expect(() => reopened.finalizeApprovedPairing(f.request)).toThrow("pairing finalization refused");
    } finally { reopened.close(); }
  } finally { f.store.close(); }
});

test("receipt persistence failure rolls back Client trust and ceremony consumption", () => {
  const f = fixture();
  try {
    f.store.rejectReceiptWrites();
    expect(() => f.store.finalizeApprovedPairing(f.request)).toThrow("pairing finalization refused");
    expect(f.store.client(f.request.clientUid)).toBeUndefined();
    expect(f.store.records().read(f.request.pairingCeremonyUid)?.state).toBe("approved");
  } finally { f.store.close(); }
});

test("corrupt completion receipt refuses recovery and blocks reopening without erasing evidence", () => {
  const f = fixture();
  f.store.finalizeApprovedPairing(f.request);
  f.store.corruptReceipt(f.request.pairingCeremonyUid);
  expect(() => f.store.finalizeApprovedPairing(f.request)).toThrow("pairing finalization refused");
  f.store.close();
  expect(() => new TestStore(configuration(f.path, f.provider))).toThrow();
});
