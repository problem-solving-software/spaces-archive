import { test, expect } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import { BeginPairingRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import { HostPairingBegins } from "./host-pairing-begins.ts";
import { DurableHostSecurityStore } from "./durable-host-security.ts";
import { MemoryHostKeyProvider, configuration, initialize, securityPath, signingPair } from "./durable-host-security-helpers.ts";
import { NativeHostBridgeOperation, BodyReader } from "./native-host-bridge-protocol.ts";

test("Begin derives Host authority, retains only hashed token and loads native Noise identity", async () => {
  const security = new DurableHostSecurityStore(configuration(securityPath(), new MemoryHostKeyProvider()));
  const identity = initialize(security, signingPair().publicKey);
  let now = new Date("2026-09-05T10:00:00Z");
  const cancelled: string[] = [];
  const begins = new HostPairingBegins(() => security.identity(), { request(operation, body) {
    expect(operation).toBe(NativeHostBridgeOperation.HOST_NOISE_STATIC_KEY);
    const reader = new BodyReader(body); expect(reader.uint8()).toBe(0); expect(reader.text(37)).toBe(identity.hostUid); reader.requireEnd();
    return new Uint8Array(32).fill(5);
  } }, () => now);
  try {
    const qr = await begins.beginFromNative(create(BeginPairingRequestSchema, { ttlMs: 60_000n }), {
      issueChallenge(_uid, expiry) { expect(expiry.getTime()).toBe(now.getTime() + 60_000); return new Uint8Array(32).fill(7); },
      cancelChallenge(uid) { cancelled.push(uid); },
    });
    expect(qr.hostUid).toBe(identity.hostUid); expect(qr.claimToken.length).toBe(32);
    expect(qr.hostEphemeralKey.length).toBe(32);
    const context = begins.claimContext(qr.pairingCeremonyUid);
    expect(context.principalUid).toBe(identity.localOwnerPrincipal.principalUid);
    expect(context.qrPayload.claimToken.length).toBe(0);
    expect(context.claimTokenDigest).toEqual(createHash("sha256").update(qr.claimToken).digest());
    context.qrPayload.hostUid = "tampered";
    expect(begins.claimContext(qr.pairingCeremonyUid).qrPayload.hostUid).toBe(identity.hostUid);
    now = new Date(now.getTime() + 60_000);
    expect(() => begins.claimContext(qr.pairingCeremonyUid)).toThrow();
    expect(cancelled).toEqual([qr.pairingCeremonyUid]);
  } finally { begins.close(); security.close(); }
});

test("Begin never creates a missing Noise key", async () => {
  const security = new DurableHostSecurityStore(configuration(securityPath(), new MemoryHostKeyProvider()));
  initialize(security, signingPair().publicKey);
  let calls = 0;
  const begins = new HostPairingBegins(() => security.identity(), { request() { calls++; throw new Error("missing"); } });
  try {
    await expect(begins.beginFromNative(create(BeginPairingRequestSchema), {
      issueChallenge() { throw new Error("must not reach native challenge"); }, cancelChallenge() {},
    })).rejects.toThrow();
    expect(calls).toBe(1);
  } finally { begins.close(); security.close(); }
});

test("disconnect during native challenge issuance cannot release a QR", async () => {
  const security = new DurableHostSecurityStore(configuration(securityPath(), new MemoryHostKeyProvider()));
  initialize(security, signingPair().publicKey);
  let resolve!: (value: Uint8Array) => void;
  const cancelled: string[] = [];
  const native = {
    issueChallenge() { return new Promise<Uint8Array>(r => { resolve = r; }); },
    cancelChallenge(uid: string) { cancelled.push(uid); },
  };
  const begins = new HostPairingBegins(() => security.identity(), { request() { return new Uint8Array(32).fill(5); } });
  try {
    const pending = begins.beginFromNative(create(BeginPairingRequestSchema), native);
    expect(resolve).toBeFunction();
    expect(begins.disconnectAuthority(native)).toHaveLength(1);
    resolve(new Uint8Array(32).fill(7));
    await expect(pending).rejects.toThrow();
    expect(cancelled).toHaveLength(1);
  } finally { begins.close(); security.close(); }
});

test("identity closure during native challenge issuance cannot release a QR", async () => {
  const security = new DurableHostSecurityStore(configuration(securityPath(), new MemoryHostKeyProvider()));
  initialize(security, signingPair().publicKey);
  let resolve!: (value: Uint8Array) => void;
  let closed = false;
  const native = { issueChallenge() { return new Promise<Uint8Array>(r => { resolve = r; }); }, cancelChallenge() {} };
  const begins = new HostPairingBegins(() => {
    if (closed) throw new Error("identity unavailable");
    return security.identity();
  }, { request() { return new Uint8Array(32).fill(5); } });
  try {
    const pending = begins.beginFromNative(create(BeginPairingRequestSchema), native);
    expect(resolve).toBeFunction();
    closed = true;
    resolve(new Uint8Array(32).fill(7));
    await expect(pending).rejects.toThrow();
  } finally { begins.close(); security.close(); }
});

test("Begin bounds live slots and erases failures, cancellation and closed authority", async () => {
  const security = new DurableHostSecurityStore(configuration(securityPath(), new MemoryHostKeyProvider()));
  initialize(security, signingPair().publicKey);
  const cancelled: string[] = [];
  let calls = 0;
  const begins = new HostPairingBegins(() => security.identity(), { request() { calls++; return new Uint8Array(32).fill(8); } });
  const native = { issueChallenge() { return new Uint8Array(32).fill(9); }, cancelChallenge(uid: string) { cancelled.push(uid); } };
  try {
    await expect(begins.beginFromNative(create(BeginPairingRequestSchema, { ttlMs: 600_001n }), native)).rejects.toThrow();
    expect(calls).toBe(0);
    await expect(begins.beginFromNative(create(BeginPairingRequestSchema), {
      ...native, issueChallenge() { throw new Error("native refusal"); },
    })).rejects.toThrow("native refusal");
    expect(cancelled.length).toBe(1);
    const uids: string[] = [];
    for (let i = 0; i < 128; i++) uids.push((await begins.beginFromNative(create(BeginPairingRequestSchema), native)).pairingCeremonyUid);
    const before = calls;
    await expect(begins.beginFromNative(create(BeginPairingRequestSchema), native)).rejects.toThrow();
    expect(calls).toBe(before);
    begins.cancel(uids[0]!);
    expect(() => begins.claimContext(uids[0]!)).toThrow();
    await expect(begins.beginFromNative(create(BeginPairingRequestSchema), native)).resolves.toBeDefined();
    begins.close();
    expect(() => begins.claimContext(uids[1]!)).toThrow();
    await expect(begins.beginFromNative(create(BeginPairingRequestSchema), native)).rejects.toThrow();
  } finally { begins.close(); security.close(); }
});

test("expiry teardown cannot revoke an authority and then reserve a new Begin through it", async () => {
  const security = new DurableHostSecurityStore(configuration(securityPath(), new MemoryHostKeyProvider()));
  initialize(security, signingPair().publicKey);
  let now = new Date("2026-09-05T10:00:00Z");
  let issues = 0;
  const begins = new HostPairingBegins(() => security.identity(), { request() { return new Uint8Array(32).fill(8); } }, () => now);
  const native = {
    issueChallenge() { issues++; return new Uint8Array(32).fill(7); },
    cancelChallenge() { begins.disconnectAuthority(native); },
  };
  try {
    await begins.beginFromNative(create(BeginPairingRequestSchema, { ttlMs: 1n }), native);
    now = new Date(now.getTime() + 2);
    await expect(begins.beginFromNative(create(BeginPairingRequestSchema), native)).rejects.toThrow();
    expect(issues).toBe(1);
  } finally { begins.close(); security.close(); }
});
