import { describe, expect, test } from "bun:test";
import { NativeHostBridgeOperation } from "./native-host-bridge-operation.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import { NativeHostBridgeKind, NativeHostBridgeStatus, decodeNativeHostBridgeFrame, encodeNativeHostBridgeFrame } from "./native-host-bridge-protocol.ts";
import {
  NativeHostNoiseSessionClient,
  decodeNativeNoiseSessionBytesResponse,
  decodeNativeNoiseSessionOpenResponse,
  encodeNativeNoiseSessionClose,
  encodeNativeNoiseSessionDecrypt,
  encodeNativeNoiseSessionEncrypt,
  encodeNativeNoiseSessionFinish,
  encodeNativeNoiseSessionOpen,
} from "./native-host-noise-session.ts";

const hostUid = "host_018f1e2d3c4b7a69b887766554433221";
const clientUid = "clt_018f1e2d3c4b7a69b887766554433222";
const bytes = (length: number, value: number): Uint8Array => new Uint8Array(length).fill(value);
const hex = (value: Uint8Array): string => Buffer.from(value).toString("hex");
const expectMalformed = (action: () => unknown): void => expect(action).toThrow(NativeHostBridgeError);

describe("native Noise session operation 47 codec", () => {
  test("encodes fixed action layouts and validates exact responses", () => {
    expect(hex(encodeNativeNoiseSessionFinish(7n, bytes(64, 0xaa)))).toBe(`010000000000000007${"aa".repeat(64)}`);
    expect(hex(encodeNativeNoiseSessionEncrypt(7n, new Uint8Array([1, 2])))).toBe("02000000000000000700020102");
    expect(hex(encodeNativeNoiseSessionDecrypt(7n, bytes(16, 0xbb)))).toBe(`0300000000000000070010${"bb".repeat(16)}`);
    expect(hex(encodeNativeNoiseSessionClose(7n))).toBe("040000000000000007");
    expect(decodeNativeNoiseSessionOpenResponse(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 7, ...bytes(96, 0xcc)])).handle).toBe(7n);
    expect(decodeNativeNoiseSessionBytesResponse(new Uint8Array([0, 2, 9, 8]), 65_535)).toEqual(new Uint8Array([9, 8]));
  });

  test("rejects malformed action fields, handles, lengths, and trailing bytes", () => {
    const open = { hostUid, clientUid, clientStaticKey: bytes(32, 1), prologue: new Uint8Array(), firstRecord: bytes(32, 2) };
    expectMalformed(() => encodeNativeNoiseSessionOpen({ ...open, hostUid: "host_bad" }));
    expectMalformed(() => encodeNativeNoiseSessionOpen({ ...open, clientStaticKey: bytes(31, 1) }));
    expectMalformed(() => encodeNativeNoiseSessionOpen({ ...open, firstRecord: bytes(33, 2) }));
    expectMalformed(() => encodeNativeNoiseSessionFinish(0n, bytes(64, 1)));
    expectMalformed(() => encodeNativeNoiseSessionEncrypt(1n, bytes(65_520, 1)));
    expectMalformed(() => encodeNativeNoiseSessionDecrypt(1n, bytes(15, 1)));
    expectMalformed(() => decodeNativeNoiseSessionOpenResponse(new Uint8Array(104).fill(0)));
    expectMalformed(() => decodeNativeNoiseSessionOpenResponse(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1, ...bytes(96, 1), 9])));
    expectMalformed(() => decodeNativeNoiseSessionBytesResponse(new Uint8Array([0, 2, 1]), 65_535));
    expectMalformed(() => decodeNativeNoiseSessionBytesResponse(new Uint8Array([0, 0, 9]), 65_535));
  });

  test("client uses operation 47 and rejects nonempty completion responses", async () => {
    const calls: Array<{ operation: NativeHostBridgeOperation; body: Uint8Array }> = [];
    let response = new Uint8Array();
    const bridge = { controlRequest: async (operation: NativeHostBridgeOperation, body: Uint8Array): Promise<Uint8Array> => { calls.push({ operation, body }); return response; } };
    const client = new NativeHostNoiseSessionClient(bridge);
    await client.close(7n);
    expect(calls[0]!.operation).toBe(NativeHostBridgeOperation.HOST_NOISE_SESSION);
    expect(hex(calls[0]!.body)).toBe("040000000000000007");
    response = new Uint8Array([1]);
    await expect(client.finish(7n, bytes(64, 3))).rejects.toThrow(NativeHostBridgeError);
  });

  test("bridge framing admits the full operation 47 body limit", () => {
    const frame = {
      kind: NativeHostBridgeKind.REQUEST,
      launchNonce: bytes(16, 7),
      requestId: 9n,
      operation: NativeHostBridgeOperation.HOST_NOISE_SESSION,
      status: NativeHostBridgeStatus.OK,
      body: bytes(65_546, 4),
    };
    const decoded = decodeNativeHostBridgeFrame(encodeNativeHostBridgeFrame(frame));
    expect(decoded.body.byteLength).toBe(65_546);
    expectMalformed(() => encodeNativeHostBridgeFrame({ ...frame, body: bytes(65_547, 4) }));
  });
});
