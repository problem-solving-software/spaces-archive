import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { ApprovePairingRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_service_pb.ts";
import { decodePairingNextEvent, encodePairingNextEvent, encodePairingApprovalCompletion, decodePairingApprovalCompletion } from "./native-pairing-protocol.ts";
import { encodeNativeHostBridgeFrame, decodeNativeHostBridgeFrame, NativeHostBridgeKind, NativeHostBridgeOperation, NativeHostBridgeStatus } from "./native-host-bridge-protocol.ts";

test("native approval event and completion use fixed canonical bytes", () => {
  const event = { tag: "approval" as const, connection: 7n, request: 9n,
    approval: create(ApprovePairingRequestSchema, { pairingCeremonyUid: "a" }) };
  const bytes = encodePairingNextEvent(event);
  expect(Buffer.from(bytes).toString("hex")).toBe("030000000000000007000000000000000900030a0161");
  expect(decodePairingNextEvent(bytes)).toEqual(event);
  for (const approved of [false, true]) {
    const completion = { connection: 7n, request: 9n, approved };
    expect(decodePairingApprovalCompletion(encodePairingApprovalCompletion(completion))).toEqual(completion);
  }
  expect(Buffer.from(encodePairingApprovalCompletion({ connection: 7n, request: 9n, approved: true })).toString("hex"))
    .toBe("0000000000000007000000000000000901");
});

test("native approval refuses noncanonical payloads and malformed completion", () => {
  for (const payload of ["", "0a01610a0161", "0a810061", "0a01617801"]) {
    const bytes = Buffer.from(payload, "hex");
    const prefix = Buffer.from("0300000000000000070000000000000009", "hex");
    const size = Buffer.alloc(2); size.writeUInt16BE(bytes.length);
    expect(() => decodePairingNextEvent(Buffer.concat([prefix, size, bytes]))).toThrow();
  }
  for (const bytes of ["0000000000000007000000000000000902", "0000000000000000000000000000000901",
    "000000000000000700000000000000090100"]) {
    expect(() => decodePairingApprovalCompletion(Buffer.from(bytes, "hex"))).toThrow();
  }
});

test("approval NEXT frame admits its exact bound and rejects overflow", () => {
  const event = { tag: "approval" as const, connection: 7n, request: 9n,
    approval: create(ApprovePairingRequestSchema, { displayedTranscriptSha256: new Uint8Array(4093) }) };
  const body = encodePairingNextEvent(event);
  expect(body.length).toBe(4115);
  const frame = { kind: NativeHostBridgeKind.RESPONSE, launchNonce: new Uint8Array(16).fill(1),
    requestId: 1n, operation: NativeHostBridgeOperation.PAIRING_NEXT, status: NativeHostBridgeStatus.OK, body };
  expect(decodeNativeHostBridgeFrame(encodeNativeHostBridgeFrame(frame))).toEqual(frame);
  event.approval.displayedTranscriptSha256 = new Uint8Array(4094);
  expect(() => encodePairingNextEvent(event)).toThrow();
});


test("native approval rejects invalid proof timestamps before native handoff", () => {
  for (const issuedAt of [{ seconds: 0n, nanos: 1_000_000_000 }, { seconds: 253_402_300_800n }]) {
    expect(() => encodePairingNextEvent({ tag: "approval", connection: 7n, request: 9n,
      approval: create(ApprovePairingRequestSchema, { userPresence: { issuedAt } }) })).toThrow();
  }
});
