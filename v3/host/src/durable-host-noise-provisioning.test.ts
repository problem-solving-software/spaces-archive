import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { ClientKind, ClientSchema, PurposeBoundSigningKeySchema, ClientKeyPurpose } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import { DurableHostSecurityStore } from "./durable-host-security.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import { MemoryHostKeyProvider, approved, configuration, initialize, securityPath, signingPair, transportTestTimestamp, transportTestUid } from "./durable-host-security-helpers.ts";
import { TRANSPORT_TEST_DATE } from "./transport-test-fixture.ts";

class TestStore extends DurableHostSecurityStore {
  prepare(bridge: Bridge): void { this._prepareHostNoiseFromNative(bridge); }
  loadPinned(bridge: Bridge, uid: string): Uint8Array { return this._loadPinnedHostNoiseFromNative(bridge, uid).publicKey; }
  addCancelledRecord(uid: string): void {
    this.databaseForTest().query(
      "INSERT INTO pairing_records(pairing_ceremony_uid, token_sha256, claim_sha256, transcript, transcript_sha256, created_at_ms, expires_at_ms, state_ref, host_approval_signature, client_signature, host_countersignature) VALUES (?, ?, ?, NULL, ?, ?, ?, 'cancelled', NULL, NULL, NULL)",
    ).run(uid, new Uint8Array(32).fill(1), new Uint8Array(32).fill(2), new Uint8Array(32).fill(3), TRANSPORT_TEST_DATE.getTime() - 2_000, TRANSPORT_TEST_DATE.getTime() + 60_000);
  }
  // Keep the test focused on the protected seam without widening production visibility.
  databaseForTest() { return this._database; }
}

type Bridge = { request(operation: number, body: Uint8Array): Uint8Array };

function fixture() {
  const path = securityPath();
  const provider = new MemoryHostKeyProvider();
  const config = configuration(path, provider, { clock: () => TRANSPORT_TEST_DATE });
  const store = new TestStore(config);
  const identity = initialize(store, signingPair().publicKey);
  return { path, provider, config, store, identity };
}

function bridge(keys: { current: Uint8Array }, calls: Array<{ mode: number; uid: string }>, failLoad = false, failCreate = false): Bridge {
  return { request(operation, body) {
    expect(operation).toBe(38);
    const mode = body[0]!;
    const uid = new TextDecoder().decode(body.slice(3));
    calls.push({ mode, uid });
    if (mode === 1 && failCreate) throw new NativeHostBridgeError("unavailable");
    if (mode === 0 && failLoad) throw new NativeHostBridgeError("unavailable");
    return keys.current;
  } };
}

describe("durable Host Noise provisioning", () => {
  test("explicit create then matching load commits a pin and survives reopen", () => {
    const f = fixture();
    const key = new Uint8Array(32).fill(7);
    const calls: Array<{ mode: number; uid: string }> = [];
    try {
      f.store.prepare(bridge({ current: key }, calls));
      expect(calls.map((x) => x.mode)).toEqual([1, 0]);
      expect(f.store.loadPinned(bridge({ current: key }, calls), f.identity.hostUid)).toEqual(key);
      f.store.close();
      const reopened = new TestStore(f.config);
      try { expect(reopened.loadPinned(bridge({ current: key }, calls), f.identity.hostUid)).toEqual(key); }
      finally { reopened.close(); }
    } finally {
      try { f.store.close(); } catch {}
    }
  });

  test("a committed pin never creates again", () => {
    const f = fixture();
    const key = new Uint8Array(32).fill(8);
    const calls: Array<{ mode: number; uid: string }> = [];
    try {
      f.store.prepare(bridge({ current: key }, calls));
      const before = calls.length;
      f.store.prepare(bridge({ current: key }, calls));
      expect(calls.slice(before).map((x) => x.mode)).toEqual([0]);
    } finally { f.store.close(); }
  });

  test("uncertain creation or reload keeps the attempt and retry cannot replace it", () => {
    for (const failure of ["create", "load"] as const) {
    const f = fixture();
    const key = new Uint8Array(32).fill(9);
    const calls: Array<{ mode: number; uid: string }> = [];
    try {
      expect(() => f.store.prepare(bridge({ current: key }, calls, failure === "load", failure === "create"))).toThrow(NativeHostBridgeError);
      expect(calls.map((x) => x.mode)).toEqual(failure === "create" ? [1] : [1, 0]);
      f.store.close();
      const reopened = new TestStore(f.config);
      try {
        const retryCalls: Array<{ mode: number; uid: string }> = [];
        expect(() => reopened.prepare(bridge({ current: new Uint8Array(32).fill(10) }, retryCalls))).toThrow(NativeHostBridgeError);
        expect(retryCalls).toEqual([]);
      } finally { reopened.close(); }
    } finally { try { f.store.close(); } catch {} }
    }
  });

  test("changed or missing native keys refuse without changing the pin", () => {
    const f = fixture();
    const key = new Uint8Array(32).fill(11);
    const calls: Array<{ mode: number; uid: string }> = [];
    try {
      f.store.prepare(bridge({ current: key }, calls));
      expect(() => f.store.loadPinned(bridge({ current: new Uint8Array(32).fill(12) }, calls), f.identity.hostUid)).toThrow(NativeHostBridgeError);
      expect(() => f.store.loadPinned(bridge({ current: key }, calls, true), f.identity.hostUid)).toThrow(NativeHostBridgeError);
      expect(() => f.store.prepare(bridge({ current: new Uint8Array(32).fill(12) }, calls))).toThrow(NativeHostBridgeError);
      expect(f.store.loadPinned(bridge({ current: key }, calls), f.identity.hostUid)).toEqual(key);
    } finally { f.store.close(); }
  });

  test("any prior client or pairing record forbids first provisioning", () => {
    for (const kind of ["client", "pairing"] as const) {
      const f = fixture();
      const calls: Array<{ mode: number; uid: string }> = [];
      try {
        if (kind === "pairing") {
          const tx = f.store.databaseForTest().transaction(() => f.store.addCancelledRecord(transportTestUid("prc", 990)));
          tx.immediate();
        } else {
          const key = signingPair();
          const client = create(ClientSchema, {
            clientUid: transportTestUid("clt", 992), hostUid: f.identity.hostUid,
            displayName: "History client", platformRef: "ios", principalUid: f.identity.localOwnerPrincipal.principalUid,
            participantUid: f.identity.localOwnerParticipant.participantUid, kind: ClientKind.IPHONE,
            pairedAt: transportTestTimestamp(), pairingTranscriptSha256: new Uint8Array(32).fill(4),
            signingKeys: [create(PurposeBoundSigningKeySchema, { key: key.publicKey, purpose: ClientKeyPurpose.AUTHENTICATION, fingerprintSha256: publicSigningKeyFingerprint(key.publicKey) })],
          });
          f.store.registerApprovedClient(client, approved);
          f.store.revokeApprovedClient(client.clientUid, approved);
          const reopened = new TestStore(f.config);
          reopened.close();
        }
        expect(() => f.store.prepare(bridge({ current: new Uint8Array(32).fill(13) }, calls))).toThrow(NativeHostBridgeError);
        expect(calls).toEqual([]);
      } finally { f.store.close(); }
    }
  });
});
