import { describe, expect, test } from "bun:test";
import { SigningAlgorithm } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  encodeNativeHostBridgeDescriptorBody,
  encodeNativeHostBridgeSignatureBody,
  NativeHostBridgeError,
  NativeHostBridgeOperation,
  NativeHostSigningKeyProvider,
  type NativeHostBridgeClient,
} from "./native-host-bridge.ts";
import {
  publicKey,
  signature,
} from "./native-host-bridge-test-support.ts";

describe("native Host signing key provider", () => {
  test("rejects a CREATE_HOST_KEY_AT descriptor that does not echo its handle", () => {
    const requestedHandle = "hsk_requested_test_only";
    const returnedHandle = "hsk_mismatched_test_only";
    const body = encodeNativeHostBridgeDescriptorBody(
      returnedHandle,
      1,
      2,
      publicKey,
    );
    const bridge = {
      request(operation: NativeHostBridgeOperation): Uint8Array {
        expect(operation).toBe(NativeHostBridgeOperation.CREATE_HOST_KEY_AT);
        return body;
      },
      decodeBody<T>(value: Uint8Array, decode: (value: Uint8Array) => T): T {
        return decode(value);
      },
      protocolFailure(): never {
        throw new NativeHostBridgeError("protocol");
      },
    } as unknown as NativeHostBridgeClient;
    const provider = new NativeHostSigningKeyProvider(bridge);

    expect(() => provider.createAt(requestedHandle, [SigningAlgorithm.ED25519]))
      .toThrow(new NativeHostBridgeError("protocol"));
  });

  test("routes the exact ExecutionLease signing domain through the native provider", () => {
    const payload = new Uint8Array([
      ...new TextEncoder().encode("spaces.v1/execution-lease\0"),
      0x08, 0x01,
    ]);
    let observed: NativeHostBridgeOperation | undefined;
    const bridge = {
      request(operation: NativeHostBridgeOperation): Uint8Array {
        observed = operation;
        return encodeNativeHostBridgeSignatureBody(signature);
      },
      decodeBody<T>(value: Uint8Array, decode: (value: Uint8Array) => T): T {
        return decode(value);
      },
      protocolFailure(): never { throw new NativeHostBridgeError("protocol"); },
    } as unknown as NativeHostBridgeClient;
    const provider = new NativeHostSigningKeyProvider(bridge);
    expect(provider.sign("hsk_test", payload)).toEqual(signature);
    expect(observed).toBe(NativeHostBridgeOperation.SIGN_EXECUTION_LEASE);
  });

});
