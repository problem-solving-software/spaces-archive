import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { create, fromJsonString, toJsonString } from "@bufbuild/protobuf";
import { initialize, configuration, MemoryHostKeyProvider, securityPath, signingPair } from "./durable-host-security-helpers.ts";
import { DurableHostSecurityStore } from "./durable-host-security.ts";
import { decodePairingIssueRequest, decodePairingQrDelivery, decodePairingTranscriptBinding, decodePairingApprovalCompletion, encodePairingNextEvent, type PairingNextEvent } from "./native-pairing-protocol.ts";
import { NativePairingRuntime } from "./native-pairing-runtime.ts";
import { NativeHostBridgeOperation as Op } from "./native-host-bridge-operation.ts";
import { SubmitPairingClaimRequestSchema, SubmitPairingClaimResponseSchema, ApprovePairingRequestSchema, type SubmitPairingClaimRequest, type FinalizePairingRequest, type ApprovePairingRequest } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import { PairingQrPayloadSchema, PurposeBoundEncryptionKeySchema, PurposeBoundSigningKeySchema, ClientKeyPurpose, PairingState } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { PublicSigningKeySchema, type PublicSigningKey } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { SigningAlgorithm } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { publicSigningKeyFingerprint } from "../../sdk/ts/src/session-auth.ts";
import { pairingClaimSigningMaterial } from "../../shared/ts/pairing-claim-signatures.ts";
import { pairingEncryptionKeyFingerprint } from "../../shared/ts/pairing-encryption-keys.ts";
import { verifyPairingClaimSignatures } from "../../shared/ts/pairing-claim-signatures.ts";
import { pairingTranscriptSigningMaterial } from "../../shared/ts/pairing-signatures.ts";
import type { HostPairingBegins } from "./host-pairing-begins.ts";

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function eventually(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!check()) { if (Date.now() >= deadline) throw new Error("condition timeout"); await sleep(10); }
}

function setup(events: PairingNextEvent[], withHTTP = false, bindDigest: "correct" | "wrong" = "correct",
  bindGate?: Promise<void>, approveClaim?: (request: ApprovePairingRequest, context: { ceremonyUid: string; uiPeerDigest: Uint8Array; pinnedApprovalKey: PublicSigningKey }) => void,
  canBegin?: () => boolean) {
  const store = new DurableHostSecurityStore(configuration(securityPath(), new MemoryHostKeyProvider(), { clock: () => new Date() }));
  const identity = initialize(store, signingPair().publicKey);
  const calls: string[] = [];
  const issueBodies: Uint8Array[] = [];
  const deliveryBodies: Uint8Array[] = [];
  const approvalBodies: Uint8Array[] = [];
  let issue: Promise<Uint8Array> | undefined;
  let resolveIssue: ((value: Uint8Array) => void) | undefined;
  let failed = 0;
  const bridge = {
    request(operation: Op) { expect(operation).toBe(Op.HOST_NOISE_STATIC_KEY); return new Uint8Array(32).fill(8); },
    observeClose() { return () => {}; },
    async controlRequest(operation: Op, body: Uint8Array) {
      calls.push(Op[operation]);
      if (operation === Op.PAIRING_NEXT) return encodePairingNextEvent(events.shift() ?? { tag: "none" });
      if (operation === Op.PAIRING_ISSUE) {
        issueBodies.push(body.slice());
        issue ??= new Promise<Uint8Array>(resolve => { resolveIssue = resolve; });
        return issue;
      }
      if (operation === Op.PAIRING_DELIVER_QR) deliveryBodies.push(body.slice());
      if (operation === Op.PAIRING_BIND_TRANSCRIPT) {
        const binding = decodePairingTranscriptBinding(body);
        if (bindGate) await bindGate;
        const digest = pairingTranscriptSigningMaterial(binding.transcript).transcriptDigest;
        return bindDigest === "correct" ? digest : new Uint8Array(32).fill(0xFA);
      }
      if (operation === Op.PAIRING_COMPLETE_APPROVAL) { approvalBodies.push(body.slice()); return new Uint8Array(); }
      return new Uint8Array();
    },
  };
  const runtime = new NativePairingRuntime({ bridge, identity: () => store.identity(),
    ...(canBegin ? { canBegin } : {}),
    stopped: () => { calls.push("LISTENER_STOP"); },
    prepareNoiseKey: () => store._prepareHostNoiseFromNative(bridge),
    loadNoiseKey: uid => store._loadPinnedHostNoiseFromNative(bridge, uid),
    ...(withHTTP ? { submitClaim: (request: SubmitPairingClaimRequest, begins: HostPairingBegins, channelRef: string) => store._submitPairingClaimFromBegin(request, begins, channelRef), finalizeClaim: (request: FinalizePairingRequest) => store.finalizeApprovedPairing(request) } : {}),
    ...(approveClaim ? { approveClaim } : {}),
    disconnect: (authority, begins) => { calls.push("DISCONNECT"); store._disconnectPairingFromNative(authority, begins); calls.push("CANCELLED"); }, failed: () => { failed++; } });
  return { store, runtime, calls, issueBodies, deliveryBodies, approvalBodies, identity, resolveIssue: (value: Uint8Array) => resolveIssue?.(value), get failed() { return failed; } };
}

const beginEvent = (request = 9n): PairingNextEvent => ({ tag: "begin", connection: 7n, request, ttlMs: 600_000,
  peerDigest: new Uint8Array(32).fill(0x11), approvalPublicKey: new Uint8Array([4, ...new Uint8Array(64).fill(0x22)]) });

function signedClaim(qrText: string): SubmitPairingClaimRequest {
  const qr = fromJsonString(PairingQrPayloadSchema, qrText);
  const phone = signingPair();
  const noise = generateKeyPairSync("x25519");
  const ephemeral = generateKeyPairSync("x25519");
  const publicJwk = noise.publicKey.export({ format: "jwk" }) as { x: string };
  const ephemeralJwk = ephemeral.publicKey.export({ format: "jwk" }) as { x: string };
  const encryptionKey = create(PurposeBoundEncryptionKeySchema, {
    suiteRef: "Noise_XX_25519_ChaChaPoly_SHA256", publicKey: Buffer.from(publicJwk.x, "base64url"),
    purpose: ClientKeyPurpose.NOISE_STATIC,
  });
  encryptionKey.fingerprintSha256 = pairingEncryptionKeyFingerprint(encryptionKey);
  const signingKey = create(PurposeBoundSigningKeySchema, {
    key: create(PublicSigningKeySchema, { algorithm: SigningAlgorithm.ED25519, publicKey: phone.publicKey.publicKey }),
    purpose: ClientKeyPurpose.AUTHENTICATION, fingerprintSha256: publicSigningKeyFingerprint(phone.publicKey),
  });
  const claim = create(SubmitPairingClaimRequestSchema, {
    pairingCeremonyUid: qr.pairingCeremonyUid, claimToken: qr.claimToken, displayName: "Test Phone", platformRef: "ios",
    signingKeys: [signingKey], encryptionKeys: [encryptionKey], phoneNonce: new Uint8Array(32).fill(3),
    phoneEphemeralKey: Buffer.from(ephemeralJwk.x, "base64url"), hostUid: qr.hostUid,
    hostSigningKeyFingerprintSha256: publicSigningKeyFingerprint(qr.hostSigningKey!),
  });
  claim.keyPossessionSignatures = [new Uint8Array(sign(null, pairingClaimSigningMaterial(claim).signingPayloads[0]!, phone.privateKey))];
  return claim;
}

describe("native pairing runtime", () => {
  test("unavailable HTTPS refuses Begin before challenge issuance and stops transport with custody", async () => {
    const f = setup([beginEvent()], false, "correct", undefined, undefined, () => false);
    try {
      f.runtime.start();
      await eventually(() => f.calls.includes("PAIRING_CLOSE"));
      expect(f.calls).not.toContain("PAIRING_ISSUE");
      expect(f.calls).not.toContain("PAIRING_DELIVER_QR");
      expect(f.failed).toBe(0);
      f.runtime.stop();
      f.runtime.stop();
      expect(f.calls.filter(call => call === "LISTENER_STOP")).toHaveLength(1);
    } finally { f.runtime.stop(); f.store.close(); }
  });

  test("routes native approval through live Begin custody and commits before completion", async () => {
    const events: PairingNextEvent[] = [beginEvent()];
    const callbackOrder: string[] = [];
    const f = setup(events, false, "correct", undefined, (request, context) => {
      callbackOrder.push(`approve:${request.pairingCeremonyUid}`);
      expect(context.ceremonyUid).toBe(request.pairingCeremonyUid);
      expect(context.uiPeerDigest).toEqual(new Uint8Array(32).fill(0x11));
      expect(context.pinnedApprovalKey.publicKey).toEqual(new Uint8Array([4, ...new Uint8Array(64).fill(0x22)]));
    });
    try {
      f.runtime.start();
      await eventually(() => f.calls.includes("PAIRING_ISSUE"));
      f.resolveIssue(new Uint8Array(32).fill(7));
      await eventually(() => f.calls.includes("PAIRING_DELIVER_QR"));
      const issued = decodePairingIssueRequest(f.issueBodies[0]!);
      const approval = { tag: "approval" as const, connection: 7n, request: 12n,
        approval: create(ApprovePairingRequestSchema, { pairingCeremonyUid: issued.ceremonyUid }) };
      events.push(approval, approval);
      await eventually(() => callbackOrder.length === 1 && f.calls.includes("PAIRING_COMPLETE_APPROVAL"));
      expect(callbackOrder[0]).toBe(`approve:${issued.ceremonyUid}`);
      await eventually(() => f.calls.filter(call => call === "PAIRING_NEXT").length >= 4);
      expect(callbackOrder).toHaveLength(1);
      expect(f.calls.filter(call => call === "PAIRING_COMPLETE_APPROVAL")).toHaveLength(1);
      expect(decodePairingApprovalCompletion(f.approvalBodies[0]!).approved).toBe(true);
      expect(f.calls.indexOf("PAIRING_COMPLETE_APPROVAL")).toBeGreaterThan(0);
    } finally { f.runtime.stop(); f.store.close(); }
  });

  test("refuses approval whose ceremony belongs to another connection", async () => {
    const events: PairingNextEvent[] = [beginEvent()];
    const f = setup(events);
    try {
      f.runtime.start();
      await eventually(() => f.calls.includes("PAIRING_ISSUE"));
      f.resolveIssue(new Uint8Array(32).fill(7));
      await eventually(() => f.calls.includes("PAIRING_DELIVER_QR"));
      events.push({ tag: "approval", connection: 7n, request: 12n,
        approval: create(ApprovePairingRequestSchema, { pairingCeremonyUid: "prc_01999f24-7b3c-7abc-8def-0123456789ab" }) });
      await eventually(() => f.calls.includes("PAIRING_COMPLETE_APPROVAL"));
      expect(f.calls).toContain("PAIRING_CLOSE");
      expect(f.failed).toBe(0);
    } finally { f.runtime.stop(); f.store.close(); }
  });

  test("maps durable approval refusal to one native false completion and close", async () => {
    const events: PairingNextEvent[] = [beginEvent()];
    const f = setup(events, false, "correct", undefined, () => { throw new Error("attestation refused"); });
    try {
      f.runtime.start();
      await eventually(() => f.calls.includes("PAIRING_ISSUE"));
      f.resolveIssue(new Uint8Array(32).fill(7));
      await eventually(() => f.calls.includes("PAIRING_DELIVER_QR"));
      const issued = decodePairingIssueRequest(f.issueBodies[0]!);
      events.push({ tag: "approval", connection: 7n, request: 12n,
        approval: create(ApprovePairingRequestSchema, { pairingCeremonyUid: issued.ceremonyUid }) });
      await eventually(() => f.calls.includes("PAIRING_CLOSE"));
      expect(f.calls.filter(call => call === "PAIRING_COMPLETE_APPROVAL")).toHaveLength(1);
      expect(decodePairingApprovalCompletion(f.approvalBodies[0]!).approved).toBe(false);
      expect(f.failed).toBe(0);
    } finally { f.runtime.stop(); f.store.close(); }
  });

  test("closure revokes before acknowledgement and late issue cannot deliver QR", async () => {
    const f = setup([beginEvent(), { tag: "closed", connection: 7n }]);
    try {
      f.runtime.start();
      await eventually(() => f.calls.includes("PAIRING_ISSUE"));
      await eventually(() => f.calls.includes("PAIRING_ACKNOWLEDGE_CLOSURE"));
      expect(f.calls).toContain("CANCELLED");
      expect(f.calls.indexOf("CANCELLED")).toBeLessThan(f.calls.indexOf("PAIRING_ACKNOWLEDGE_CLOSURE"));
      f.resolveIssue(new Uint8Array(32).fill(7));
      await eventually(() => f.calls.filter(call => call === "PAIRING_NEXT").length >= 3);
      expect(f.calls).not.toContain("PAIRING_DELIVER_QR");
    } finally { f.runtime.stop(); f.store.close(); }
  });

  test("duplicate Begin request issues once and delivers one matching QR", async () => {
    const f = setup([beginEvent(), beginEvent(), { tag: "closed", connection: 7n }]);
    try {
      f.runtime.start();
      await eventually(() => f.calls.filter(call => call === "PAIRING_ISSUE").length === 1);
      await eventually(() => f.calls.filter(call => call === "PAIRING_NEXT").length >= 2);
      f.resolveIssue(new Uint8Array(32).fill(7));
      await eventually(() => f.calls.includes("PAIRING_DELIVER_QR"));
      expect(f.calls.filter(call => call === "PAIRING_ISSUE")).toHaveLength(1);
      expect(f.calls.filter(call => call === "PAIRING_DELIVER_QR")).toHaveLength(1);
      const issued = decodePairingIssueRequest(f.issueBodies[0]!);
      const delivered = decodePairingQrDelivery(f.deliveryBodies[0]!);
      expect(delivered.connection).toBe(issued.connection);
      expect(delivered.request).toBe(issued.request);
      const qr = JSON.parse(new TextDecoder().decode(delivered.payload)) as { pairingCeremonyUid: string; hostUid: string };
      expect(qr.pairingCeremonyUid).toBe(issued.ceremonyUid);
      expect(qr.hostUid).toBe(f.identity.hostUid);
    } finally { f.runtime.stop(); f.store.close(); }
  });

  test("malformed native issue response reports one failure", async () => {
    const f = setup([beginEvent()]);
    try {
      f.runtime.start();
      await eventually(() => f.calls.includes("PAIRING_ISSUE"));
      f.resolveIssue(new Uint8Array([1]));
      await eventually(() => f.failed === 1);
      expect(f.failed).toBe(1);
    } finally { f.runtime.stop(); f.store.close(); }
  });
});

test("runtime HTTP pairing handler is refused before activation", async () => {
  const f = setup([]);
  try {
    const handler = f.runtime.createHTTPHandler("https://pairing.example.invalid");
    const response = await handler.handle(new Request("https://pairing.example.invalid/pairing/claim", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    }), "test-channel");
    expect(response.status).toBe(400);
    f.runtime.stop();
    const stopped = await handler.handle(new Request("https://pairing.example.invalid/pairing/claim", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    }), "test-channel");
    expect(stopped.status).toBe(400);
  } finally { f.runtime.stop(); f.store.close(); }
});

test("runtime HTTP claim uses live Begin custody and refuses after native closure", async () => {
  const events: PairingNextEvent[] = [beginEvent()];
  const f = setup(events, true);
  try {
    f.runtime.start();
    await eventually(() => f.calls.includes("PAIRING_ISSUE"));
    f.resolveIssue(new Uint8Array(32).fill(7));
    await eventually(() => f.calls.includes("PAIRING_DELIVER_QR"));
    const delivery = decodePairingQrDelivery(f.deliveryBodies[0]!);
    const qrText = new TextDecoder().decode(delivery.payload);
    const claim = signedClaim(qrText);
    expect(verifyPairingClaimSignatures(claim)).toBe(true);
    const handler = f.runtime.createHTTPHandler("https://pairing.example.invalid");
    const request = () => new Request("https://pairing.example.invalid/pairing/claim", {
      method: "POST", headers: { "content-type": "application/json" }, body: toJsonString(SubmitPairingClaimRequestSchema, claim),
    });
    const first = await handler.handle(request(), "tailnet-peer");
    expect(first.status).toBe(200);
    expect(f.calls).toContain("PAIRING_BIND_TRANSCRIPT");
    const firstBody = await first.text();
    const firstResponse = fromJsonString(SubmitPairingClaimResponseSchema, firstBody);
    expect(firstResponse.ceremony?.pairingCeremonyUid).toBe(claim.pairingCeremonyUid);
    expect(firstResponse.ceremony?.state).toBe(PairingState.AWAITING_HOST_APPROVAL);
    expect(firstResponse.transcript).toBeDefined();
    expect(firstResponse.hostApprovalSignature).toBeUndefined();
    const retry = await handler.handle(request(), "tailnet-peer");
    expect(retry.status).toBe(200);
    expect(await retry.text()).toBe(firstBody);
    const tampered = { ...claim, claimToken: new Uint8Array(claim.claimToken) };
    tampered.claimToken[0] = tampered.claimToken[0]! ^ 1;
    const bad = await handler.handle(new Request("https://pairing.example.invalid/pairing/claim", {
      method: "POST", headers: { "content-type": "application/json" }, body: toJsonString(SubmitPairingClaimRequestSchema, tampered),
    }), "tailnet-peer");
    expect(bad.status).toBe(400);
    events.push({ tag: "closed", connection: 7n });
    await eventually(() => f.calls.includes("PAIRING_ACKNOWLEDGE_CLOSURE"));
    const closed = await handler.handle(request(), "tailnet-peer");
    expect(closed.status).toBe(400);
    expect(await closed.text()).toBe("");
  } finally { f.runtime.stop(); f.store.close(); }
});

test("runtime refuses a claim when native transcript digest disagrees", async () => {
  const f = setup([beginEvent()], true, "wrong");
  try {
    f.runtime.start();
    await eventually(() => f.calls.includes("PAIRING_ISSUE"));
    f.resolveIssue(new Uint8Array(32).fill(7));
    await eventually(() => f.calls.includes("PAIRING_DELIVER_QR"));
    const delivery = decodePairingQrDelivery(f.deliveryBodies[0]!);
    const claim = signedClaim(new TextDecoder().decode(delivery.payload));
    const handler = f.runtime.createHTTPHandler("https://pairing.example.invalid");
    const response = await handler.handle(new Request("https://pairing.example.invalid/pairing/claim", {
      method: "POST", headers: { "content-type": "application/json" },
      body: toJsonString(SubmitPairingClaimRequestSchema, claim),
    }), "tailnet-peer");
    expect(response.status).toBe(400);
    await eventually(() => f.calls.includes("DISCONNECT"));
    expect(f.failed).toBe(1);
  } finally { f.runtime.stop(); f.store.close(); }
});

test("runtime refuses an HTTP claim if the native bind closes while delivery is pending", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = setup([beginEvent()], true, "correct", gate);
  try {
    f.runtime.start();
    await eventually(() => f.calls.includes("PAIRING_ISSUE"));
    f.resolveIssue(new Uint8Array(32).fill(7));
    await eventually(() => f.calls.includes("PAIRING_DELIVER_QR"));
    const delivery = decodePairingQrDelivery(f.deliveryBodies[0]!);
    const claim = signedClaim(new TextDecoder().decode(delivery.payload));
    const handler = f.runtime.createHTTPHandler("https://pairing.example.invalid");
    const pending = handler.handle(new Request("https://pairing.example.invalid/pairing/claim", {
      method: "POST", headers: { "content-type": "application/json" },
      body: toJsonString(SubmitPairingClaimRequestSchema, claim),
    }), "tailnet-peer");
    await eventually(() => f.calls.includes("PAIRING_BIND_TRANSCRIPT"));
    f.runtime.stop();
    release();
    expect((await pending).status).toBe(400);
    expect(f.failed).toBe(0);
  } finally { release(); f.runtime.stop(); f.store.close(); }
});
