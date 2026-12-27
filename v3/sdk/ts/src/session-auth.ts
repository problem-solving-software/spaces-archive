import {
  createPublicKey,
  createHash,
  verify as verifySignature,
} from "node:crypto";

import type {
  Capability,
  CapabilityRequest,
  ClientHello,
  ClientInfo,
  KeyProof,
  Limits,
  PublicSigningKey,
  ServerHello,
  SessionAuthTranscript,
} from "./gen/spaces/v1/session_pb.ts";
import { SigningAlgorithm } from "./gen/spaces/v1/session_pb.ts";
import type {
  StreamCapability,
  StreamRetentionFloor,
} from "./gen/spaces/v1/stream_metadata_pb.ts";

const SESSION_AUTH_DOMAIN = new TextEncoder().encode(
  "spaces.v1/session-auth-transcript/1",
);
const ED25519_SPKI_PREFIX = Uint8Array.fromHex("302a300506032b6570032100");
const P256_SPKI_PREFIX = Uint8Array.fromHex(
  "3059301306072a8648ce3d020106082a8648ce3d030107034200",
);

export type SessionAuthSigningMaterial = Readonly<{
  canonicalTranscript: Uint8Array;
  transcriptDigest: Uint8Array;
  signingPayload: Uint8Array;
}>;

export function canonicalPublicSigningKey(key: PublicSigningKey): Uint8Array {
  rejectUnknown(key);
  return encodePublicSigningKey(key);
}

export function publicSigningKeyFingerprint(key: PublicSigningKey): Uint8Array {
  return new Uint8Array(
    createHash("sha256").update(canonicalPublicSigningKey(key)).digest(),
  );
}

/**
 * Builds the exact spec-01 signing material without using a runtime's
 * unspecified deterministic serializer. Signature fields are intentionally
 * never emitted by the dedicated canonical transcript encoder below.
 */
export function sessionAuthSigningMaterial(
  transcript: SessionAuthTranscript,
): SessionAuthSigningMaterial {
  const canonicalTranscript = canonicalSessionAuthTranscript(transcript);
  const transcriptDigest = new Uint8Array(
    createHash("sha256").update(canonicalTranscript).digest(),
  );
  const signingPayload = concatBytes(
    SESSION_AUTH_DOMAIN,
    Uint8Array.of(0),
    transcriptDigest,
  );
  return { canonicalTranscript, transcriptDigest, signingPayload };
}

export function canonicalSessionAuthTranscript(
  transcript: SessionAuthTranscript,
): Uint8Array {
  rejectSessionAuthUnknownFields(transcript);
  const writer = new CanonicalWriter();
  if (transcript.serverHello !== undefined) {
    writer.message(1, encodeServerHello(transcript.serverHello));
  }
  if (transcript.clientHello !== undefined) {
    writer.message(2, encodeClientHello(transcript.clientHello));
  }
  return writer.finish();
}

function rejectSessionAuthUnknownFields(transcript: SessionAuthTranscript): void {
  rejectUnknown(transcript);
  if (transcript.serverHello !== undefined) {
    const server = transcript.serverHello;
    rejectUnknown(server);
    server.capabilities.forEach((capability) => {
      rejectUnknown(capability);
      capability.streams.forEach((stream) => {
        rejectUnknown(stream);
        if (stream.retentionFloor !== undefined) {
          rejectUnknown(stream.retentionFloor);
          if (stream.retentionFloor.minimumAge !== undefined) {
            rejectUnknown(stream.retentionFloor.minimumAge);
          }
        }
      });
    });
    if (server.limits !== undefined) {
      rejectUnknown(server.limits);
      if (server.limits.pingInterval !== undefined) rejectUnknown(server.limits.pingInterval);
      if (server.limits.handshakeDeadline !== undefined) {
        rejectUnknown(server.limits.handshakeDeadline);
      }
    }
    if (server.hostSigningKey !== undefined) rejectUnknown(server.hostSigningKey);
  }
  if (transcript.clientHello !== undefined) {
    const client = transcript.clientHello;
    rejectUnknown(client);
    if (client.client !== undefined) rejectUnknown(client.client);
    client.requestedCapabilities.forEach(rejectUnknown);
    if (client.auth !== undefined) {
      rejectUnknown(client.auth);
      if (client.auth.credential.case === "keyProof") {
        const proof = client.auth.credential.value;
        rejectUnknown(proof);
        if (proof.principalKey !== undefined) rejectUnknown(proof.principalKey);
        if (proof.clientKey !== undefined) rejectUnknown(proof.clientKey);
      }
    }
  }
}

function rejectUnknown(value: { $unknown?: readonly unknown[] | undefined }): void {
  if ((value.$unknown?.length ?? 0) !== 0) {
    throw new TypeError("session-auth transcript contains unknown fields");
  }
}

export function verifySessionAuthSignature(
  key: PublicSigningKey,
  signingPayload: Uint8Array,
  signature: Uint8Array,
): boolean {
  try {
    switch (key.algorithm) {
      case SigningAlgorithm.ED25519: {
        if (key.publicKey.length !== 32 || signature.length !== 64) {
          return false;
        }
        const publicKey = createPublicKey({
          key: concatBytes(ED25519_SPKI_PREFIX, key.publicKey),
          format: "der",
          type: "spki",
        });
        return verifySignature(
          null,
          signingPayload,
          publicKey,
          signature,
        );
      }
      case SigningAlgorithm.P256_SHA256: {
        if (
          key.publicKey.length !== 65 ||
          key.publicKey[0] !== 0x04 ||
          signature.length !== 64
        ) {
          return false;
        }
        const publicKey = createPublicKey({
          key: concatBytes(P256_SPKI_PREFIX, key.publicKey),
          format: "der",
          type: "spki",
        });
        return verifySignature(
          "sha256",
          signingPayload,
          { key: publicKey, dsaEncoding: "ieee-p1363" },
          signature,
        );
      }
      default:
        return false;
    }
  } catch {
    return false;
  }
}

export function verifySessionAuthTranscript(
  transcript: SessionAuthTranscript,
  requireClientIdentity = false,
): boolean {
  if (
    transcript.serverHello === undefined ||
    transcript.clientHello === undefined ||
    transcript.serverHello.authChallenge.length < 32
  ) {
    return false;
  }
  const proof = transcript.clientHello?.auth?.credential;
  if (
    proof?.case !== "keyProof" ||
    proof.value.principalKey === undefined ||
    proof.value.signature.length !== 64
  ) {
    return false;
  }
  if (
    !transcript.serverHello.authSigningAlgorithms.includes(
      proof.value.principalKey.algorithm,
    )
  ) {
    return false;
  }
  let material: SessionAuthSigningMaterial;
  try {
    material = sessionAuthSigningMaterial(transcript);
  } catch {
    return false;
  }
  if (
    !verifySessionAuthSignature(
      proof.value.principalKey,
      material.signingPayload,
      proof.value.signature,
    )
  ) {
    return false;
  }

  const hasClientUid = proof.value.clientUid !== undefined;
  const hasClientKey = proof.value.clientKey !== undefined;
  const hasClientSignature = proof.value.clientSignature !== undefined;
  const hasAnyClientIdentity = hasClientUid || hasClientKey || hasClientSignature;
  if (!hasAnyClientIdentity) return !requireClientIdentity;
  if (!hasClientUid || !hasClientKey || !hasClientSignature) return false;
  if (proof.value.clientUid === "" || proof.value.clientSignature!.length !== 64) {
    return false;
  }
  if (
    !transcript.serverHello.authSigningAlgorithms.includes(
      proof.value.clientKey!.algorithm,
    )
  ) {
    return false;
  }
  return verifySessionAuthSignature(
    proof.value.clientKey!,
    material.signingPayload,
    proof.value.clientSignature!,
  );
}

function encodeServerHello(value: ServerHello): Uint8Array {
  const writer = new CanonicalWriter();
  writer.string(1, value.hostUid);
  writer.string(2, value.hostDisplayName);
  writer.uint(3, value.maxRevision);
  writer.uint(4, value.minRevision);
  for (const capability of value.capabilities) {
    writer.message(5, encodeCapability(capability));
  }
  writer.bytes(6, value.authChallenge);
  if (value.limits !== undefined) {
    writer.message(7, encodeLimits(value.limits));
  }
  for (const algorithm of value.authSigningAlgorithms) {
    writer.uint(8, algorithm);
  }
  if (value.hostSigningKey !== undefined) {
    writer.message(9, encodePublicSigningKey(value.hostSigningKey));
  }
  return writer.finish();
}

function encodeClientHello(value: ClientHello): Uint8Array {
  const writer = new CanonicalWriter();
  writer.uint(1, value.revision);
  if (value.client !== undefined) {
    writer.message(2, encodeClientInfo(value.client));
  }
  for (const capability of value.requestedCapabilities) {
    writer.message(3, encodeCapabilityRequest(capability));
  }
  if (value.auth !== undefined && value.auth.credential.case === "keyProof") {
    const auth = new CanonicalWriter();
    auth.message(1, encodeKeyProofWithClearedSignatures(value.auth.credential.value));
    writer.message(4, auth.finish());
  }
  return writer.finish();
}

function encodeClientInfo(value: ClientInfo): Uint8Array {
  const writer = new CanonicalWriter();
  writer.string(1, value.clientType);
  writer.string(2, value.clientVersion);
  return writer.finish();
}

function encodeCapability(value: Capability): Uint8Array {
  const writer = new CanonicalWriter();
  writer.string(1, value.name);
  writer.uint(2, value.version);
  for (const stream of value.streams) {
    writer.message(3, encodeStreamCapability(stream));
  }
  for (const [key, limit] of Object.entries(value.limits).sort(([left], [right]) =>
    compareBytes(new TextEncoder().encode(left), new TextEncoder().encode(right)),
  )) {
    const entry = new CanonicalWriter();
    entry.string(1, key);
    entry.uint(2, limit);
    writer.message(4, entry.finish());
  }
  return writer.finish();
}

function encodeCapabilityRequest(value: CapabilityRequest): Uint8Array {
  const writer = new CanonicalWriter();
  writer.string(1, value.name);
  writer.uint(2, value.version);
  return writer.finish();
}

function encodeStreamCapability(value: StreamCapability): Uint8Array {
  const writer = new CanonicalWriter();
  writer.uint(1, value.kind);
  writer.uint(2, value.deliveryClass);
  if (value.retentionFloor !== undefined) {
    writer.message(3, encodeRetentionFloor(value.retentionFloor));
  }
  writer.uint(4, value.maxQueueEvents);
  writer.uint(5, value.maxQueueBytes);
  return writer.finish();
}

function encodeRetentionFloor(value: StreamRetentionFloor): Uint8Array {
  const writer = new CanonicalWriter();
  writer.uint(1, value.mode);
  writer.uint(2, value.minimumEvents);
  writer.uint(3, value.minimumBytes);
  if (value.minimumAge !== undefined) {
    writer.message(4, encodeDuration(value.minimumAge.seconds, value.minimumAge.nanos));
  }
  return writer.finish();
}

function encodeLimits(value: Limits): Uint8Array {
  const writer = new CanonicalWriter();
  writer.uint(1, value.maxFrameBytes);
  if (value.pingInterval !== undefined) {
    writer.message(2, encodeDuration(value.pingInterval.seconds, value.pingInterval.nanos));
  }
  if (value.handshakeDeadline !== undefined) {
    writer.message(
      3,
      encodeDuration(value.handshakeDeadline.seconds, value.handshakeDeadline.nanos),
    );
  }
  writer.uint(4, value.maxInflightRequests);
  writer.uint(5, value.maxSubscriptions);
  return writer.finish();
}

function encodeDuration(seconds: bigint, nanos: number): Uint8Array {
  const writer = new CanonicalWriter();
  writer.int64(1, seconds);
  writer.int32(2, nanos);
  return writer.finish();
}

function encodePublicSigningKey(value: PublicSigningKey): Uint8Array {
  const writer = new CanonicalWriter();
  writer.uint(1, value.algorithm);
  writer.bytes(2, value.publicKey);
  return writer.finish();
}

function encodeKeyProofWithClearedSignatures(value: KeyProof): Uint8Array {
  const writer = new CanonicalWriter();
  if (value.principalKey !== undefined) {
    writer.message(1, encodePublicSigningKey(value.principalKey));
  }
  // Fields 2 and 5 are cleared to empty bytes and omitted by canonical law.
  if (value.clientUid !== undefined) {
    writer.string(3, value.clientUid);
  }
  if (value.clientKey !== undefined) {
    writer.message(4, encodePublicSigningKey(value.clientKey));
  }
  return writer.finish();
}

class CanonicalWriter {
  private readonly chunks: Uint8Array[] = [];

  uint(fieldNumber: number, value: number | bigint): void {
    const bigintValue = typeof value === "number" ? BigInt(value) : value;
    if (bigintValue === 0n) return;
    this.tag(fieldNumber, 0);
    this.chunks.push(encodeVarint(bigintValue));
  }

  int32(fieldNumber: number, value: number): void {
    if (value === 0) return;
    this.tag(fieldNumber, 0);
    this.chunks.push(encodeVarint(BigInt.asUintN(64, BigInt(value))));
  }

  int64(fieldNumber: number, value: bigint): void {
    if (value === 0n) return;
    this.tag(fieldNumber, 0);
    this.chunks.push(encodeVarint(BigInt.asUintN(64, value)));
  }

  string(fieldNumber: number, value: string): void {
    if (value === "") return;
    this.bytes(fieldNumber, new TextEncoder().encode(value));
  }

  bytes(fieldNumber: number, value: Uint8Array): void {
    if (value.length === 0) return;
    this.tag(fieldNumber, 2);
    this.chunks.push(encodeVarint(BigInt(value.length)), value);
  }

  message(fieldNumber: number, value: Uint8Array): void {
    this.tag(fieldNumber, 2);
    this.chunks.push(encodeVarint(BigInt(value.length)), value);
  }

  finish(): Uint8Array {
    return concatBytes(...this.chunks);
  }

  private tag(fieldNumber: number, wireType: number): void {
    this.chunks.push(encodeVarint(BigInt((fieldNumber << 3) | wireType)));
  }
}

function encodeVarint(value: bigint): Uint8Array {
  if (value < 0n) throw new RangeError("canonical varint cannot be negative");
  const bytes: number[] = [];
  let remaining = value;
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining !== 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining !== 0n);
  return Uint8Array.from(bytes);
}

function concatBytes(...values: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(
    values.reduce((total, value) => total + value.length, 0),
  );
  let offset = 0;
  for (const value of values) {
    result.set(value, offset);
    offset += value.length;
  }
  return result;
}

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const difference = left[index]! - right[index]!;
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}
