import { describe, expect, test } from "bun:test";
import {
  encodeNativeHostLocalOwnerBootstrapKeyBody,
  NativeHostBridgeClient,
  NativeHostBridgeError,
  NativeHostBridgeOperation,
  NativeHostBridgeSigningAlgorithm,
  type NativeHostLocalOwnerBootstrapKey,
} from "./native-host-bridge.ts";

describe("native Host local-owner bootstrap key client", () => {
  test("requests only operation 18 and returns the strict public key body", () => {
    const publicKey = Uint8Array.from({ length: 32 }, (_, index) => 0xc0 + index);
    let observed: NativeHostBridgeOperation | undefined;
    const bridge = {
      request(operation: NativeHostBridgeOperation, body?: Uint8Array): Uint8Array {
        observed = operation;
        expect(body?.byteLength ?? 0).toBe(0);
        return encodeNativeHostLocalOwnerBootstrapKeyBody({
          algorithm: NativeHostBridgeSigningAlgorithm.ED25519,
          publicKey,
        });
      },
      decodeBody<T>(value: Uint8Array, decode: (value: Uint8Array) => T): T {
        try {
          return decode(value);
        } catch {
          return this.protocolFailure();
        }
      },
      protocolFailure(): never {
        throw new NativeHostBridgeError("protocol");
      },
    };

    const result = NativeHostBridgeClient.prototype.localOwnerBootstrapKey.call(
      bridge,
    ) as NativeHostLocalOwnerBootstrapKey;

    expect(observed).toBe(NativeHostBridgeOperation.LOCAL_OWNER_BOOTSTRAP_KEY);
    expect(result).toEqual({
      algorithm: NativeHostBridgeSigningAlgorithm.ED25519,
      publicKey,
    });
  });

  test("treats malformed local-owner bootstrap responses as protocol failures", () => {
    const bridge = {
      request(): Uint8Array {
        return new Uint8Array([1, ...new Uint8Array(32), 0]);
      },
      decodeBody<T>(value: Uint8Array, decode: (value: Uint8Array) => T): T {
        try {
          return decode(value);
        } catch {
          return this.protocolFailure();
        }
      },
      protocolFailure(): never {
        throw new NativeHostBridgeError("protocol");
      },
    };

    expect(() => NativeHostBridgeClient.prototype.localOwnerBootstrapKey.call(bridge))
      .toThrow(new NativeHostBridgeError("protocol"));
  });
});
