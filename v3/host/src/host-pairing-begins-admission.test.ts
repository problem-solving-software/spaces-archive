import { test, expect } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { generateKeyPairSync, sign } from "node:crypto";
import { BeginPairingRequestSchema, SubmitPairingClaimRequestSchema, type SubmitPairingClaimRequest } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import { PurposeBoundEncryptionKeySchema, PurposeBoundSigningKeySchema, type PairingQrPayload, ClientKeyPurpose } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { PublicSigningKeySchema, SigningAlgorithm } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { pairingTranscriptSigningMaterial } from "../../shared/ts/pairing-signatures.ts";
import { pairingClaimSigningMaterial } from "../../shared/ts/pairing-claim-signatures.ts";
import { pairingEncryptionKeyFingerprint } from "../../shared/ts/pairing-encryption-keys.ts";
import { publicSigningKeyFingerprint, verifySessionAuthSignature } from "../../sdk/ts/src/session-auth.ts";
import { DurableHostSecurityStore } from "./durable-host-security-store.ts";
import { HostPairingBegins } from "./host-pairing-begins.ts";
import { MemoryHostKeyProvider, configuration, initialize, securityPath } from "./durable-host-security-helpers.ts";
import { NativeHostBridgeOperation, BodyReader } from "./native-host-bridge-protocol.ts";

class TestStore extends DurableHostSecurityStore {
  admit(request: SubmitPairingClaimRequest, begins: HostPairingBegins) { return this._admitPairingClaimFromBegin(request, begins, "test-channel"); }
  rejectInsertion() { this._database.exec("CREATE TEMP TRIGGER refuse_pairing BEFORE INSERT ON pairing_records BEGIN SELECT RAISE(ABORT, 'injected insertion failure'); END"); }
  cancelNative(uid: string, begins: HostPairingBegins) { this._cancelPairingFromNative(uid, begins); }
  disconnectNative(native: Parameters<HostPairingBegins["disconnectAuthority"]>[0], begins: HostPairingBegins) { this._disconnectPairingFromNative(native, begins); }
  rejectDisconnect() { this._database.exec("CREATE TEMP TRIGGER reject_pairing_disconnect BEFORE UPDATE ON pairing_records WHEN NEW.state = 'cancelled' BEGIN SELECT RAISE(ABORT, 'injected disconnect failure'); END"); }
  record(uid: string) { return this._pairingRecords().read(uid); }
  // Storage projection fixture only: real Host signature, no native presence claim.
  approveProjection(uid: string) {
    const material = pairingTranscriptSigningMaterial(this.record(uid)!.transcript!);
    this._database.transaction(() => this._pairingRecords().approve(uid,
      this.signWithHostIdentity(material.hostApprovalSigningPayload))).immediate();
  }
  // Storage-only terminal fixture; this does not simulate verified approval/finalization.
  consume(uid: string) { this._database.transaction(() => { this._pairingRecords().approve(uid, new Uint8Array(64)); this._pairingRecords().consume(uid, new Uint8Array(64), new Uint8Array(64)); }).immediate(); }
}

function pair() {
  const value = generateKeyPairSync("ed25519");
  const der = value.publicKey.export({ type: "spki", format: "der" });
  return { privateKey: value.privateKey, publicKey: create(PublicSigningKeySchema, {
    algorithm: SigningAlgorithm.ED25519, publicKey: new Uint8Array(der.subarray(-32)),
  }) };
}

function x25519Public() {
  const value = generateKeyPairSync("x25519");
  const jwk = value.publicKey.export({ format: "jwk" }) as { x: string };
  return { privateKey: value.privateKey, publicKey: Buffer.from(jwk.x, "base64url") };
}

function setup() {
  let now = new Date("2026-09-05T10:00:00Z");
  let onClock: (() => void) | undefined;
  const store = new TestStore(configuration(securityPath(), new MemoryHostKeyProvider(), { clock: () => { onClock?.(); return now; } }));
  const identity = initialize(store, pair().publicKey);
  const begins = new HostPairingBegins(() => store.identity(), { request(operation, body) {
    expect(operation).toBe(NativeHostBridgeOperation.HOST_NOISE_STATIC_KEY);
    const reader = new BodyReader(body); expect(reader.uint8()).toBe(0); expect(reader.text(37)).toBe(identity.hostUid); reader.requireEnd();
    return new Uint8Array(32).fill(8);
  } }, () => now);
  const cancelled: string[] = [];
  const native = { issueChallenge: () => new Uint8Array(32).fill(7), cancelChallenge: (uid: string) => cancelled.push(uid) };
  return { store, begins, native, cancelled, onNextStoreClock(action: () => void) { onClock = () => { onClock = undefined; action(); }; }, get now() { return now; }, set now(value: Date) { now = value; } };
}

function claim(qr: PairingQrPayload, phone: ReturnType<typeof pair>) {
  const noise = x25519Public();
  const encryption = create(PurposeBoundEncryptionKeySchema, { purpose: ClientKeyPurpose.NOISE_STATIC,
    suiteRef: "Noise_XX_25519_ChaChaPoly_SHA256", publicKey: new Uint8Array(noise.publicKey) });
  encryption.fingerprintSha256 = pairingEncryptionKeyFingerprint(encryption);
  const key = create(PurposeBoundSigningKeySchema, { purpose: ClientKeyPurpose.AUTHENTICATION,
    key: create(PublicSigningKeySchema, { ...phone.publicKey }), fingerprintSha256: publicSigningKeyFingerprint(phone.publicKey) });
  const request = create(SubmitPairingClaimRequestSchema, { pairingCeremonyUid: qr.pairingCeremonyUid, claimToken: qr.claimToken,
    displayName: "Phone", platformRef: "ios", signingKeys: [key], encryptionKeys: [encryption], phoneNonce: new Uint8Array(32).fill(3),
    phoneEphemeralKey: new Uint8Array(32).fill(4), hostUid: qr.hostUid, hostSigningKeyFingerprintSha256: publicSigningKeyFingerprint(qr.hostSigningKey!) });
  const material = pairingClaimSigningMaterial(request);
  request.keyPossessionSignatures = [new Uint8Array(sign(null, material.signingPayloads[0]!, phone.privateKey))];
  return request;
}

test("Begin admission resolves live authority and supports exact retry", async () => {
  const f = setup();
  try {
    const qr = await f.begins.beginFromNative(create(BeginPairingRequestSchema, { ttlMs: 60_000n }), f.native);
    const request = claim(qr, pair());
    const first = f.store.admit(request, f.begins);
    expect(first.retry).toBe(false);
    expect(f.store.admit(request, f.begins).retry).toBe(true);
    const pending = f.store._submitPairingClaimFromBegin(request, f.begins, "test-channel");
    expect(pending.transcript).toEqual(first.transcript);
    expect(pending.hostApprovalSignature).toBeUndefined();
    f.store.approveProjection(qr.pairingCeremonyUid);
    const approved = f.store._submitPairingClaimFromBegin(request, f.begins, "test-channel");
    expect(approved.transcript).toEqual(pending.transcript);
    expect(approved.ceremony?.tentativeClientUid).toBe(first.transcript.clientUid);
    expect(verifySessionAuthSignature(qr.hostSigningKey!,
      pairingTranscriptSigningMaterial(first.transcript).hostApprovalSigningPayload,
      approved.hostApprovalSignature!)).toBe(true);
    expect(f.store._submitPairingClaimFromBegin(request, f.begins, "test-channel")).toEqual(approved);
  } finally { f.begins.close(); f.store.close(); }
});

test("cancelled and expired Begin authority cannot insert a claim", async () => {
  for (const expired of [false, true]) {
    const f = setup();
    try {
      const qr = await f.begins.beginFromNative(create(BeginPairingRequestSchema, { ttlMs: 60_000n }), f.native);
      const request = claim(qr, pair());
      if (expired) f.now = new Date(f.now.getTime() + 60_000); else f.begins.cancel(qr.pairingCeremonyUid);
      expect(() => f.store.admit(request, f.begins)).toThrow();
      expect(f.store.record(qr.pairingCeremonyUid)).toBeUndefined();
    } finally { f.begins.close(); f.store.close(); }
  }
});

test("disconnect revokes only that authority before cancellation callbacks", async () => {
  const f = setup();
  const other = { issueChallenge: () => new Uint8Array(32).fill(9), cancelChallenge: () => {} };
  let reentry: Promise<unknown> | undefined;
  const reentrant = { issueChallenge: () => new Uint8Array(32).fill(7), cancelChallenge: () => {
    reentry = f.begins.beginFromNative(create(BeginPairingRequestSchema), reentrant);
    reentry.catch(() => {});
  } };
  try {
    const first = await f.begins.beginFromNative(create(BeginPairingRequestSchema), reentrant);
    const second = await f.begins.beginFromNative(create(BeginPairingRequestSchema), reentrant);
    const retained = await f.begins.beginFromNative(create(BeginPairingRequestSchema), other);
    expect(f.begins.disconnectAuthority(reentrant)).toEqual([first.pairingCeremonyUid, second.pairingCeremonyUid]);
    await expect(reentry!).rejects.toThrow();
    await expect(f.begins.beginFromNative(create(BeginPairingRequestSchema), reentrant)).rejects.toThrow();
    expect(f.begins.claimContext(retained.pairingCeremonyUid)).toBeDefined();
  } finally { f.begins.close(); f.store.close(); }
});

test("disconnect blocks durable reentry through nested disconnect callbacks", async () => {
  const f = setup();
  const other = { issueChallenge: () => new Uint8Array(32).fill(9), cancelChallenge: () => {} };
  try {
    const first = await f.begins.beginFromNative(create(BeginPairingRequestSchema), f.native);
    const second = await f.begins.beginFromNative(create(BeginPairingRequestSchema), f.native);
    const retained = await f.begins.beginFromNative(create(BeginPairingRequestSchema), other);
    f.store.admit(claim(first, pair()), f.begins);
    f.store.admit(claim(second, pair()), f.begins);
    const retainedClaim = claim(retained, pair());
    let callbacks = 0;
    const reentryRefused: boolean[] = [];
    const contextsErased: boolean[] = [];
    f.native.cancelChallenge = () => {
      callbacks++;
      for (const uid of [first.pairingCeremonyUid, second.pairingCeremonyUid]) {
        try { f.begins.claimContext(uid); contextsErased.push(false); }
        catch { contextsErased.push(true); }
      }
      f.store.disconnectNative(f.native, f.begins);
      try { f.store.admit(retainedClaim, f.begins); reentryRefused.push(false); }
      catch { reentryRefused.push(true); }
      return 0;
    };
    f.store.disconnectNative(f.native, f.begins);
    expect(callbacks).toBe(2);
    expect(contextsErased).toEqual([true, true, true, true]);
    expect(reentryRefused).toEqual([true, true]);
    expect(f.store.record(first.pairingCeremonyUid)?.state).toBe("cancelled");
    expect(f.store.record(second.pairingCeremonyUid)?.state).toBe("cancelled");
    expect(f.store.admit(retainedClaim, f.begins)).toBeDefined();
  } finally { f.begins.close(); f.store.close(); }
});

test("disconnect erases all volatile entries even after security store closure", async () => {
  const f = setup();
  const first = await f.begins.beginFromNative(create(BeginPairingRequestSchema), f.native);
  const second = await f.begins.beginFromNative(create(BeginPairingRequestSchema), f.native);
  f.store.close();
  try {
    expect(() => f.store.disconnectNative(f.native, f.begins)).toThrow();
    expect(() => f.begins.claimContext(first.pairingCeremonyUid)).toThrow();
    expect(() => f.begins.claimContext(second.pairingCeremonyUid)).toThrow();
  } finally { f.begins.close(); }
});

test("durable disconnect closes on cancellation failure after volatile erasure", async () => {
  const f = setup();
  try {
    const qr = await f.begins.beginFromNative(create(BeginPairingRequestSchema), f.native);
    f.store.admit(claim(qr, pair()), f.begins);
    f.store.rejectDisconnect();
    let closed = false;
    f.store.observeClosure(() => { closed = true; });
    expect(() => f.store.disconnectNative(f.native, f.begins)).toThrow();
    expect(closed).toBe(true);
    expect(() => f.store.identity()).toThrow();
    expect(() => f.begins.claimContext(qr.pairingCeremonyUid)).toThrow();
  } finally { try { f.begins.close(); } catch {} try { f.store.close(); } catch {} }
});

test("cancelling after admission refuses retry without mutating durable claim", async () => {
  const f = setup();
  try {
    const qr = await f.begins.beginFromNative(create(BeginPairingRequestSchema), f.native);
    const request = claim(qr, pair());
    const first = f.store.admit(request, f.begins);
    f.begins.cancel(qr.pairingCeremonyUid);
    expect(() => f.store.admit(request, f.begins)).toThrow();
    expect(f.store.record(qr.pairingCeremonyUid)?.transcript).toEqual(first.transcript);
  } finally { f.begins.close(); f.store.close(); }
});

test("consumed token remains a replay after Begin authority is cancelled", async () => {
  const f = setup();
  try {
    const qr = await f.begins.beginFromNative(create(BeginPairingRequestSchema), f.native);
    const request = claim(qr, pair());
    f.store.admit(request, f.begins);
    f.store.consume(qr.pairingCeremonyUid);
    f.begins.cancel(qr.pairingCeremonyUid);
    expect(() => f.store.admit(request, f.begins)).toThrow("PAIRING_TOKEN_REPLAYED");
    expect(f.store.record(qr.pairingCeremonyUid)?.state).toBe("consumed");
  } finally { f.begins.close(); f.store.close(); }
});


test("failed insertion and cancellation during admission roll back the accepted claim", async () => {
  for (const cancelDuringInsert of [false, true]) {
    const f = setup();
    try {
      const qr = await f.begins.beginFromNative(create(BeginPairingRequestSchema), f.native);
      const request = claim(qr, pair());
      if (cancelDuringInsert) f.onNextStoreClock(() => f.begins.cancel(qr.pairingCeremonyUid));
      else f.store.rejectInsertion();
      expect(() => f.store.admit(request, f.begins)).toThrow("pairing claim refused");
      expect(f.store.record(qr.pairingCeremonyUid)).toBeUndefined();
    } finally { f.begins.close(); f.store.close(); }
  }
});


test("native cancellation erases live Begin and blocks reentrant admission before durable termination", async () => {
  const f = setup();
  try {
    const qr = await f.begins.beginFromNative(create(BeginPairingRequestSchema), f.native);
    const request = claim(qr, pair());
    f.store.admit(request, f.begins);
    let callback = false;
    let contextRefused = false;
    let admissionRefused = false;
    f.native.cancelChallenge = () => {
      callback = true;
      try { f.begins.claimContext(qr.pairingCeremonyUid); } catch { contextRefused = true; }
      try { f.store.admit(request, f.begins); } catch { admissionRefused = true; }
      return 0;
    };
    f.store.cancelNative(qr.pairingCeremonyUid, f.begins);
    expect(callback).toBe(true);
    expect(contextRefused).toBe(true);
    expect(admissionRefused).toBe(true);
    expect(f.store.record(qr.pairingCeremonyUid)?.state).toBe("cancelled");
    expect(f.store.record(qr.pairingCeremonyUid)?.transcript).toBeUndefined();
  } finally { f.begins.close(); f.store.close(); }
});
