import { create } from "@bufbuild/protobuf";
import { PairingTranscriptSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { encodePairingTranscriptBinding, decodePairingTranscriptBinding } from "./native-pairing-protocol.ts";
import { expect, test } from "bun:test";
import {
  encodePairingNextEvent, decodePairingNextEvent, encodePairingIssueRequest, decodePairingIssueRequest,
  encodePairingQrDelivery, decodePairingQrDelivery, encodePairingConnectionHandle,
  decodePairingConnectionHandle, decodePairingChallengeDigest,
} from "./native-pairing-protocol.ts";
import { encodeNativeHostBridgeFrame, decodeNativeHostBridgeFrame, NativeHostBridgeKind,
  NativeHostBridgeOperation, NativeHostBridgeStatus } from "./native-host-bridge-protocol.ts";

const begin = { tag: "begin" as const, connection: 7n, request: 9n, ttlMs: 600_000,
  peerDigest: new Uint8Array(32).fill(0x11), approvalPublicKey: new Uint8Array([4, ...new Uint8Array(64).fill(0x22)]) };
const issue = { connection: 7n, request: 9n, ceremonyUid: "prc_0198a8612a0b72598000000000000001", expiresAtMs: 1n };

test("pairing Begin and issue match the fixed Swift byte vectors", () => {
  const body = encodePairingNextEvent(begin);
  expect(Buffer.from(body).toString("hex")).toBe("01" + "0000000000000007" + "0000000000000009" +
    "000927c0" + "0020" + "11".repeat(32) + "0041" + "04" + "22".repeat(64));
  expect(body.length).toBe(122);
  expect(decodePairingNextEvent(body)).toEqual(begin);
  expect(Buffer.from(encodePairingIssueRequest(issue)).toString("hex")).toBe(
    "0000000000000007000000000000000900247072635f30313938613836313261306237323539383030303030303030303030303030310000000000000001");
  expect(decodePairingIssueRequest(encodePairingIssueRequest(issue))).toEqual(issue);
});

test("pairing QR maximum crosses the bridge frame codec and retains exact payload", () => {
  const value = { connection: 7n, request: 9n, payload: new Uint8Array(65_535).fill(0x5a) };
  const body = encodePairingQrDelivery(value);
  expect(body.length).toBe(65_553);
  const frame = { kind: NativeHostBridgeKind.REQUEST, launchNonce: new Uint8Array(16).fill(1),
    requestId: 1n, operation: NativeHostBridgeOperation.PAIRING_DELIVER_QR, status: NativeHostBridgeStatus.OK, body };
  expect(decodeNativeHostBridgeFrame(encodeNativeHostBridgeFrame(frame))).toEqual(frame);
  expect(decodePairingQrDelivery(body)).toEqual(value);
  expect(() => encodePairingQrDelivery({ ...value, payload: new Uint8Array(65_536) })).toThrow();
  expect(() => encodePairingQrDelivery({ ...value, payload: new Uint8Array() })).toThrow();
});

test("pairing rejects malformed tags, handles, identity fields, expiry and trailing data", () => {
  for (const bytes of [new Uint8Array(), new Uint8Array([3]), new Uint8Array([0, 1]), new Uint8Array([2, ...new Uint8Array(8)])]) {
    expect(() => decodePairingNextEvent(bytes)).toThrow();
  }
  for (const value of [0n, -1n, 0x1_0000_0000_0000_0000n]) expect(() => encodePairingConnectionHandle(value)).toThrow();
  expect(() => decodePairingConnectionHandle(new Uint8Array([1, ...encodePairingConnectionHandle(7n)]))).toThrow();
  for (const ttlMs of [0, 600_001]) expect(() => encodePairingNextEvent({ ...begin, ttlMs })).toThrow();
  expect(() => encodePairingNextEvent({ ...begin, peerDigest: new Uint8Array(31) })).toThrow();
  expect(() => encodePairingNextEvent({ ...begin, approvalPublicKey: new Uint8Array(65) })).toThrow();
  for (const expiresAtMs of [0n, 253_402_300_800_000n]) expect(() => encodePairingIssueRequest({ ...issue, expiresAtMs })).toThrow();
  expect(() => encodePairingIssueRequest({ ...issue, ceremonyUid: "prc_invalid" })).toThrow();
  expect(() => decodePairingIssueRequest(new Uint8Array([...encodePairingIssueRequest(issue), 1]))).toThrow();
  expect(() => decodePairingChallengeDigest(new Uint8Array(31))).toThrow();
  expect(decodePairingChallengeDigest(new Uint8Array(32))).toHaveLength(32);
  expect(decodePairingNextEvent(encodePairingNextEvent({ tag: "none" }))).toEqual({ tag: "none" });
  expect(decodePairingNextEvent(encodePairingNextEvent({ tag: "closed", connection: 7n }))).toEqual({ tag: "closed", connection: 7n });
});


test("transcript binding has canonical cross-language bytes and rejects alternate encodings", () => {
  const value = { connection: 7n, transcript: create(PairingTranscriptSchema, { formatVersion: 1 }) };
  const body = encodePairingTranscriptBinding(value);
  expect(Buffer.from(body).toString("hex")).toBe("000000000000000700020801");
  expect(decodePairingTranscriptBinding(body)).toEqual(value);
  const frame = { kind: NativeHostBridgeKind.REQUEST, launchNonce: new Uint8Array(16).fill(1),
    requestId: 2n, operation: NativeHostBridgeOperation.PAIRING_BIND_TRANSCRIPT,
    status: NativeHostBridgeStatus.OK, body };
  expect(decodeNativeHostBridgeFrame(encodeNativeHostBridgeFrame(frame))).toEqual(frame);
  for (const hex of ["000000000000000000020801", "00000000000000070000",
    "00000000000000070003088100", "0000000000000007000408010801",
    "0000000000000007000408017801", "00000000000000070002080100"]) {
    expect(() => decodePairingTranscriptBinding(Buffer.from(hex, "hex"))).toThrow();
  }
  expect(() => encodePairingTranscriptBinding({ ...value, transcript: create(PairingTranscriptSchema) })).toThrow();
  expect(() => encodePairingTranscriptBinding({ ...value, transcript: create(PairingTranscriptSchema, { hostNonce: new Uint8Array(16384) }) })).toThrow();
});


test("transcript frame admits its bounded payload beyond ordinary control frames", () => {
  const body = encodePairingTranscriptBinding({ connection: 7n,
    transcript: create(PairingTranscriptSchema, { hostNonce: new Uint8Array(8192) }) });
  const frame = { kind: NativeHostBridgeKind.REQUEST, launchNonce: new Uint8Array(16).fill(1),
    requestId: 3n, operation: NativeHostBridgeOperation.PAIRING_BIND_TRANSCRIPT,
    status: NativeHostBridgeStatus.OK, body };
  expect(decodeNativeHostBridgeFrame(encodeNativeHostBridgeFrame(frame))).toEqual(frame);
});
