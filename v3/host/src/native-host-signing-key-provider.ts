import { create } from "@bufbuild/protobuf";
import {
  PublicSigningKeySchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type { PublicSigningKey } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type {
  HostKeyProtection,
  HostSigningKeyDescriptor,
  HostSigningKeyProvider,
} from "./durable-host-security.ts";
import type { NativeHostBridgeClient } from "./native-host-bridge-client.ts";
import {
  BodyReader,
  BodyWriter,
  equalBytes,
  NativeHostBridgeError,
  NativeHostBridgeOperation,
} from "./native-host-bridge-protocol.ts";

const BUNDLE_SIGNING_DOMAIN = new TextEncoder().encode("spaces.v1/bundle\0");
const BUNDLE_SIGNING_PAYLOAD_SIZE = BUNDLE_SIGNING_DOMAIN.byteLength + 32;
const EXECUTION_LEASE_SIGNING_DOMAIN = new TextEncoder().encode(
  "spaces.v1/execution-lease\0",
);
const MAX_HANDLE_BYTES = 128;

export class NativeHostSigningKeyProvider implements HostSigningKeyProvider {
  constructor(readonly bridge: NativeHostBridgeClient) {}

  reserveHandle(): string {
    const body = this.bridge.request(NativeHostBridgeOperation.RESERVE_HOST_HANDLE);
    return this.bridge.decodeBody(body, (value) => {
      const reader = new BodyReader(value);
      const handle = reader.text(MAX_HANDLE_BYTES);
      reader.requireEnd();
      return handle;
    });
  }

  createAt(
    handle: string,
    preferredAlgorithms: readonly SigningAlgorithm[],
  ): HostSigningKeyDescriptor {
    const writer = new BodyWriter();
    writer.text(handle, MAX_HANDLE_BYTES);
    if (preferredAlgorithms.length === 0 || preferredAlgorithms.length > 2) {
      throw new NativeHostBridgeError("invalid");
    }
    writer.uint8(preferredAlgorithms.length);
    for (const algorithm of preferredAlgorithms) writer.uint8(nativeAlgorithm(algorithm));
    const body = this.bridge.request(
      NativeHostBridgeOperation.CREATE_HOST_KEY_AT,
      writer.finish(),
    );
    const descriptor = this.bridge.decodeBody(body, decodeDescriptor);
    if (descriptor.handle !== handle) this.bridge.protocolFailure();
    return descriptor;
  }

  publicKey(handle: string): PublicSigningKey | undefined {
    const writer = new BodyWriter();
    writer.text(handle, MAX_HANDLE_BYTES);
    try {
      const body = this.bridge.request(
        NativeHostBridgeOperation.HOST_PUBLIC_KEY,
        writer.finish(),
      );
      const descriptor = this.bridge.decodeBody(body, decodeDescriptor);
      if (descriptor.handle !== handle) this.bridge.protocolFailure();
      return descriptor.publicKey;
    } catch (error) {
      if (error instanceof NativeHostBridgeError && error.kind === "not-found") return undefined;
      throw error;
    }
  }

  sign(handle: string, payload: Uint8Array): Uint8Array {
    const bundle = payload.byteLength === BUNDLE_SIGNING_PAYLOAD_SIZE &&
      equalBytes(payload.subarray(0, BUNDLE_SIGNING_DOMAIN.byteLength), BUNDLE_SIGNING_DOMAIN);
    const executionLease = payload.byteLength <= 4_000 &&
      equalBytes(
        payload.subarray(0, EXECUTION_LEASE_SIGNING_DOMAIN.byteLength),
        EXECUTION_LEASE_SIGNING_DOMAIN,
      );
    if (!bundle && !executionLease) {
      throw new NativeHostBridgeError("invalid");
    }
    const writer = new BodyWriter();
    writer.text(handle, MAX_HANDLE_BYTES);
    writer.bytes(payload, executionLease ? 4_000 : BUNDLE_SIGNING_PAYLOAD_SIZE);
    const body = this.bridge.request(
      executionLease
        ? NativeHostBridgeOperation.SIGN_EXECUTION_LEASE
        : NativeHostBridgeOperation.SIGN_BUNDLE,
      writer.finish(),
    );
    return this.bridge.decodeBody(body, (value) => {
      const reader = new BodyReader(value);
      const signature = reader.bytes(64);
      reader.requireEnd();
      if (signature.byteLength !== 64) throw new NativeHostBridgeError("protocol");
      return signature;
    });
  }

  destroy(handle: string): void {
    const writer = new BodyWriter();
    writer.text(handle, MAX_HANDLE_BYTES);
    const body = this.bridge.request(
      NativeHostBridgeOperation.DESTROY_HOST_KEY,
      writer.finish(),
    );
    if (body.byteLength !== 0) this.bridge.protocolFailure();
  }
}

function decodeDescriptor(body: Uint8Array): HostSigningKeyDescriptor {
  const reader = new BodyReader(body);
  const handle = reader.text(MAX_HANDLE_BYTES);
  const algorithmCode = reader.uint8();
  const protectionCode = reader.uint8();
  const publicKeyBytes = reader.bytes(65);
  reader.requireEnd();
  const algorithm = protocolAlgorithm(algorithmCode);
  if (
    (algorithm === SigningAlgorithm.ED25519 && publicKeyBytes.byteLength !== 32) ||
    (algorithm === SigningAlgorithm.P256_SHA256 &&
      (publicKeyBytes.byteLength !== 65 || publicKeyBytes[0] !== 0x04))
  ) {
    throw new NativeHostBridgeError("protocol");
  }
  const protection: HostKeyProtection = protectionCode === 1
    ? "secure-enclave"
    : protectionCode === 2
      ? "keychain"
      : (() => { throw new NativeHostBridgeError("protocol"); })();
  if (algorithm === SigningAlgorithm.ED25519 && protection === "secure-enclave") {
    throw new NativeHostBridgeError("protocol");
  }
  return {
    handle,
    publicKey: create(PublicSigningKeySchema, {
      algorithm,
      publicKey: publicKeyBytes,
    }),
    protection,
  };
}

function nativeAlgorithm(algorithm: SigningAlgorithm): number {
  switch (algorithm) {
  case SigningAlgorithm.ED25519: return 1;
  case SigningAlgorithm.P256_SHA256: return 2;
  default: throw new NativeHostBridgeError("invalid");
  }
}

function protocolAlgorithm(value: number): SigningAlgorithm {
  switch (value) {
  case 1: return SigningAlgorithm.ED25519;
  case 2: return SigningAlgorithm.P256_SHA256;
  default: throw new NativeHostBridgeError("protocol");
  }
}
