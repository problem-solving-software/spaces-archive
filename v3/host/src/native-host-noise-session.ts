import { NativeHostBridgeOperation } from "./native-host-bridge-operation.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import { validUid } from "./host-router-helpers-misc.ts";

const MAX_PLAINTEXT = 65_519;
const MAX_CIPHERTEXT = 65_535;
const fail = (): never => { throw new NativeHostBridgeError("malformed"); };
const handle = (value: bigint): bigint => value === 0n ? fail() : value;

import { BodyReader, BodyWriter } from "./native-host-bridge-body-codec.ts";

export type NativeNoiseSessionOpen = {
  readonly hostUid: string; readonly clientUid: string; readonly clientStaticKey: Uint8Array;
  readonly prologue: Uint8Array; readonly firstRecord: Uint8Array;
};
export type NativeNoiseSessionOpenResult = { readonly handle: bigint; readonly secondRecord: Uint8Array };

export function encodeNativeNoiseSessionOpen(value: NativeNoiseSessionOpen): Uint8Array {
  if (!validUid(value.hostUid, "host") || !validUid(value.clientUid, "clt") || value.clientStaticKey.length !== 32 || value.firstRecord.length !== 32) fail();
  const writer = new BodyWriter(); writer.uint8(0); writer.text(value.hostUid, 37); writer.text(value.clientUid, 36);
  writer.raw(value.clientStaticKey); writer.bytes(value.prologue, 4096); writer.raw(value.firstRecord); return writer.finish();
}
export function decodeNativeNoiseSessionOpenResponse(body: Uint8Array): NativeNoiseSessionOpenResult {
  const reader = new BodyReader(body); const value = { handle: handle(reader.uint64()), secondRecord: reader.raw(96) }; reader.requireEnd(); return value;
}

export function encodeNativeNoiseSessionFinish(handleValue: bigint, thirdRecord: Uint8Array): Uint8Array {
  if (thirdRecord.length !== 64) fail(); const writer = new BodyWriter(); writer.uint8(1); writer.uint64(handle(handleValue)); writer.raw(thirdRecord); return writer.finish();
}
export function encodeNativeNoiseSessionEncrypt(handleValue: bigint, plaintext: Uint8Array): Uint8Array {
  const writer = new BodyWriter(); writer.uint8(2); writer.uint64(handle(handleValue)); writer.bytes(plaintext, MAX_PLAINTEXT); return writer.finish();
}
export function encodeNativeNoiseSessionDecrypt(handleValue: bigint, ciphertext: Uint8Array): Uint8Array {
  if (ciphertext.length < 16) fail(); const writer = new BodyWriter(); writer.uint8(3); writer.uint64(handle(handleValue)); writer.bytes(ciphertext, MAX_CIPHERTEXT); return writer.finish();
}
export function encodeNativeNoiseSessionClose(handleValue: bigint): Uint8Array {
  const writer = new BodyWriter(); writer.uint8(4); writer.uint64(handle(handleValue)); return writer.finish();
}
export function decodeNativeNoiseSessionBytesResponse(body: Uint8Array, maximum: number): Uint8Array {
  const reader = new BodyReader(body); const value = reader.bytes(maximum); reader.requireEnd(); return value;
}
const requireEmptyResponse = (body: Uint8Array): void => { if (body.length !== 0) fail(); };

export interface NativeNoiseSessionControlRequest { controlRequest(operation: NativeHostBridgeOperation, body: Uint8Array): Promise<Uint8Array>; }
export class NativeHostNoiseSessionClient {
  constructor(private readonly bridge: NativeNoiseSessionControlRequest) {}
  async open(value: NativeNoiseSessionOpen): Promise<NativeNoiseSessionOpenResult> { return decodeNativeNoiseSessionOpenResponse(await this.bridge.controlRequest(NativeHostBridgeOperation.HOST_NOISE_SESSION, encodeNativeNoiseSessionOpen(value))); }
  async finish(handleValue: bigint, thirdRecord: Uint8Array): Promise<void> { requireEmptyResponse(await this.bridge.controlRequest(NativeHostBridgeOperation.HOST_NOISE_SESSION, encodeNativeNoiseSessionFinish(handleValue, thirdRecord))); }
  async encrypt(handleValue: bigint, plaintext: Uint8Array): Promise<Uint8Array> { return decodeNativeNoiseSessionBytesResponse(await this.bridge.controlRequest(NativeHostBridgeOperation.HOST_NOISE_SESSION, encodeNativeNoiseSessionEncrypt(handleValue, plaintext)), MAX_CIPHERTEXT); }
  async decrypt(handleValue: bigint, ciphertext: Uint8Array): Promise<Uint8Array> { return decodeNativeNoiseSessionBytesResponse(await this.bridge.controlRequest(NativeHostBridgeOperation.HOST_NOISE_SESSION, encodeNativeNoiseSessionDecrypt(handleValue, ciphertext)), MAX_PLAINTEXT); }
  async close(handleValue: bigint): Promise<void> { requireEmptyResponse(await this.bridge.controlRequest(NativeHostBridgeOperation.HOST_NOISE_SESSION, encodeNativeNoiseSessionClose(handleValue))); }
}
