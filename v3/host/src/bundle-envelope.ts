import { clone, create, fromBinary } from "@bufbuild/protobuf";
import { createHash, timingSafeEqual } from "node:crypto";

import {
  BundleEncryptionHeaderSchema,
  type BundleEncryptionHeader,
  type BundleRecipient,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import type { BundleEnvelopeKeyProvider } from "./bundle-envelope-key-provider.ts";
import type { BundleStagingStore } from "./bundle-staging.ts";
import {
  BASELINE_BUNDLE_HPKE_SUITE,
  BundleSecurityInvariantError,
  BundleSecurityUnsupportedVersionError,
  bundleRecipientFingerprint,
  type LocalBundleRecipientKeyDescriptor,
} from "./durable-bundle-security.ts";

const MAGIC = new TextEncoder().encode("SPCE");
const VERSION = 1;
const CONTENT_KEY_INFO_DOMAIN = new TextEncoder().encode("spaces.v1/bundle-content-key\0");
const CHUNK_AAD_DOMAIN = new TextEncoder().encode("spaces.v1/bundle-chunk\0");
const MIN_CHUNK_SIZE = 65_536;
const MAX_CHUNK_SIZE = 4_194_304;
const MAX_HEADER_BYTES = 4_096;

export interface EncryptBundleEnvelopeInput {
  readonly staging: BundleStagingStore;
  readonly plaintextStageRef: string;
  readonly plaintextSizeBytes: bigint;
  readonly plaintextSha256: Uint8Array;
  readonly outputStageRef: string;
  readonly recipient: BundleRecipient;
  readonly keys: BundleEnvelopeKeyProvider;
  readonly plaintextChunkSizeBytes?: number;
}

export interface DecryptBundleEnvelopeInput {
  readonly staging: BundleStagingStore;
  readonly encryptedStageRef: string;
  readonly encryptedSizeBytes: bigint;
  readonly encryptedSha256: Uint8Array;
  readonly plaintextOutputStageRef: string;
  readonly maxPlaintextBytes: bigint;
  readonly keys: BundleEnvelopeKeyProvider;
  readonly resolveRecipientPrivateKey: (
    suiteRef: string,
    fingerprintSha256: Uint8Array,
  ) => LocalBundleRecipientKeyDescriptor | undefined;
}

export interface BundleEnvelopeResult {
  readonly header: BundleEncryptionHeader;
  readonly sizeBytes: bigint;
  readonly sha256: Uint8Array;
}

export function encryptBundleEnvelope(input: EncryptBundleEnvelopeInput): BundleEnvelopeResult {
  if (input.staging.isSealed(input.outputStageRef) || input.staging.size(input.outputStageRef) !== 0n) {
    throw new BundleEnvelopeError("encrypted Bundle output stage must be empty and writable");
  }
  let contentKey: ReturnType<BundleEnvelopeKeyProvider["createContentKey"]> | undefined;
  try {
    validateDigest(input.plaintextSha256, "plaintext digest");
    validateRecipient(input.recipient);
    const chunkSize = input.plaintextChunkSizeBytes ?? MIN_CHUNK_SIZE;
    validateChunkSize(chunkSize);
    validatePositiveSafeSize(input.plaintextSizeBytes, "plaintext size");
    if (!input.staging.isSealed(input.plaintextStageRef)) {
      throw new BundleEnvelopeError("signed Bundle plaintext stage is not sealed");
    }
    input.staging.seal(input.plaintextStageRef, input.plaintextSizeBytes, input.plaintextSha256);
    const noncePrefix = input.keys.randomNoncePrefix();
    if (noncePrefix.byteLength !== 4) throw new BundleEnvelopeError("Bundle nonce prefix must be 4 bytes");
    const clearedHeader = create(BundleEncryptionHeaderSchema, {
      envelopeVersion: VERSION,
      hpkeSuiteRef: input.recipient.hpkeSuiteRef,
      recipientKeyFingerprintSha256: input.recipient.recipientKeyFingerprintSha256,
      noncePrefix,
      plaintextChunkSizeBytes: chunkSize,
      plaintextSizeBytes: input.plaintextSizeBytes,
    });
    const clearedHeaderBytes = canonicalProtoBytes(BundleEncryptionHeaderSchema, clearedHeader);
    const info = Buffer.concat([
      CONTENT_KEY_INFO_DOMAIN,
      input.recipient.recipientKeyFingerprintSha256,
    ]);
    contentKey = input.keys.createContentKey();
    const wrapped = input.keys.wrapContentKey(
      contentKey,
      input.recipient.recipientPublicKey,
      info,
      clearedHeaderBytes,
    );
    if (wrapped.encapsulatedKey.byteLength !== 32 || wrapped.wrappedContentKey.byteLength !== 48) {
      throw new BundleEnvelopeError("HPKE provider returned a non-canonical wrapped key");
    }
    const header = create(BundleEncryptionHeaderSchema, {
      ...clearedHeader,
      encapsulatedKey: wrapped.encapsulatedKey,
      wrappedContentKey: wrapped.wrappedContentKey,
    });
    const headerBytes = canonicalProtoBytes(BundleEncryptionHeaderSchema, header);
    if (headerBytes.byteLength > MAX_HEADER_BYTES) throw new BundleEnvelopeError("Bundle header exceeds its bound");
    const headerHash = sha256(headerBytes);
    const outputHash = createHash("sha256");
    let outputOffset = 0n;
    const append = (bytes: Uint8Array) => {
      outputOffset = input.staging.append(input.outputStageRef, outputOffset, bytes);
      outputHash.update(bytes);
    };
    append(MAGIC);
    append(Uint8Array.of(VERSION));
    append(encodeVarint(BigInt(headerBytes.byteLength)));
    append(headerBytes);
    for (let index = 0n, offset = 0n; offset < input.plaintextSizeBytes; index += 1n) {
      const length = Number(minBigInt(BigInt(chunkSize), input.plaintextSizeBytes - offset));
      const plaintext = input.staging.read(input.plaintextStageRef, offset, length);
      const indexBytes = uint64(index);
      const ciphertext = input.keys.sealChunk(
        contentKey,
        Buffer.concat([noncePrefix, indexBytes]),
        Buffer.concat([CHUNK_AAD_DOMAIN, headerHash, indexBytes]),
        plaintext,
      );
      if (ciphertext.byteLength !== length + 16) {
        throw new BundleEnvelopeError("Bundle AEAD provider returned the wrong chunk extent");
      }
      append(encodeVarint(BigInt(ciphertext.byteLength)));
      append(ciphertext);
      offset += BigInt(length);
    }
    const digest = new Uint8Array(outputHash.digest());
    input.staging.seal(input.outputStageRef, outputOffset, digest);
    return { header: clone(BundleEncryptionHeaderSchema, header), sizeBytes: outputOffset, sha256: digest };
  } catch (error) {
    input.staging.destroy(input.outputStageRef);
    throw normalizeEnvelopeError(error);
  } finally {
    if (contentKey !== undefined) input.keys.destroyContentKey(contentKey);
  }
}

export function decryptBundleEnvelope(input: DecryptBundleEnvelopeInput): BundleEnvelopeResult {
  if (
    input.staging.isSealed(input.plaintextOutputStageRef) ||
    input.staging.size(input.plaintextOutputStageRef) !== 0n
  ) throw new BundleEnvelopeError("plaintext output stage must be empty and writable");

  let contentKey: ReturnType<BundleEnvelopeKeyProvider["createContentKey"]> | undefined;
  try {
    validateDigest(input.encryptedSha256, "encrypted digest");
    validatePositiveSafeSize(input.encryptedSizeBytes, "encrypted size");
    validatePositiveSafeSize(input.maxPlaintextBytes, "plaintext policy bound");
    if (!input.staging.isSealed(input.encryptedStageRef)) {
      throw new BundleEnvelopeError("encrypted Bundle stage is not sealed");
    }
    input.staging.seal(input.encryptedStageRef, input.encryptedSizeBytes, input.encryptedSha256);
    const cursor = new StageCursor(input.staging, input.encryptedStageRef, input.encryptedSizeBytes);
    if (!safeEqual(cursor.take(4), MAGIC)) throw new BundleEnvelopeError("invalid encrypted Bundle magic");
    const outerVersion = cursor.byte();
    if (outerVersion !== VERSION) throw new BundleSecurityUnsupportedVersionError("unsupported Bundle envelope version");
    const headerLength = cursor.varint();
    if (headerLength > BigInt(MAX_HEADER_BYTES)) throw new BundleEnvelopeError("Bundle header exceeds its bound");
    const headerBytes = cursor.take(Number(headerLength));
    const header = canonicalHeader(headerBytes);
    validateHeaderBeforeKeyLookup(header, outerVersion, input.maxPlaintextBytes);
    const recipient = input.resolveRecipientPrivateKey(
      header.hpkeSuiteRef,
      new Uint8Array(header.recipientKeyFingerprintSha256),
    );
    if (recipient === undefined) throw new BundleEnvelopeError("matching local Bundle recipient key is unavailable");
    validateResolvedRecipient(recipient, header);
    const cleared = clone(BundleEncryptionHeaderSchema, header);
    cleared.encapsulatedKey = new Uint8Array();
    cleared.wrappedContentKey = new Uint8Array();
    const clearedBytes = canonicalProtoBytes(BundleEncryptionHeaderSchema, cleared);
    const info = Buffer.concat([CONTENT_KEY_INFO_DOMAIN, header.recipientKeyFingerprintSha256]);
    contentKey = input.keys.unwrapContentKey(
      recipient.handle,
      header.encapsulatedKey,
      header.wrappedContentKey,
      info,
      clearedBytes,
    );
    const headerHash = sha256(headerBytes);
    const plaintextHash = createHash("sha256");
    let plaintextOffset = 0n;
    for (let index = 0n; plaintextOffset < header.plaintextSizeBytes; index += 1n) {
      const expectedPlaintextLength = Number(minBigInt(
        BigInt(header.plaintextChunkSizeBytes),
        header.plaintextSizeBytes - plaintextOffset,
      ));
      const encodedLength = cursor.varint();
      if (encodedLength !== BigInt(expectedPlaintextLength + 16)) {
        throw new BundleEnvelopeError("encrypted Bundle chunk has the wrong extent");
      }
      const ciphertext = cursor.take(Number(encodedLength));
      const indexBytes = uint64(index);
      const plaintext = input.keys.openChunk(
        contentKey,
        Buffer.concat([header.noncePrefix, indexBytes]),
        Buffer.concat([CHUNK_AAD_DOMAIN, headerHash, indexBytes]),
        ciphertext,
      );
      if (plaintext.byteLength !== expectedPlaintextLength) {
        throw new BundleEnvelopeError("decrypted Bundle chunk has the wrong extent");
      }
      plaintextOffset = input.staging.append(
        input.plaintextOutputStageRef,
        plaintextOffset,
        plaintext,
      );
      plaintextHash.update(plaintext);
    }
    if (!cursor.done) throw new BundleEnvelopeError("encrypted Bundle has trailing chunks or bytes");
    const digest = new Uint8Array(plaintextHash.digest());
    input.staging.seal(input.plaintextOutputStageRef, plaintextOffset, digest);
    return { header: clone(BundleEncryptionHeaderSchema, header), sizeBytes: plaintextOffset, sha256: digest };
  } catch (error) {
    input.staging.destroy(input.plaintextOutputStageRef);
    throw normalizeEnvelopeError(error);
  } finally {
    if (contentKey !== undefined) input.keys.destroyContentKey(contentKey);
  }
}

export class BundleEnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BundleEnvelopeError";
  }
}

function validateRecipient(recipient: BundleRecipient): void {
  if (recipient.hpkeSuiteRef !== BASELINE_BUNDLE_HPKE_SUITE) {
    throw new BundleSecurityUnsupportedVersionError("unsupported Bundle HPKE suite");
  }
  const expected = bundleRecipientFingerprint(recipient.hpkeSuiteRef, recipient.recipientPublicKey);
  validateDigest(recipient.recipientKeyFingerprintSha256, "recipient fingerprint");
  if (!safeEqual(expected, recipient.recipientKeyFingerprintSha256)) {
    throw new BundleEnvelopeError("Bundle recipient fingerprint is invalid");
  }
}

function validateHeaderBeforeKeyLookup(
  header: BundleEncryptionHeader,
  outerVersion: number,
  maxPlaintextBytes: bigint,
): void {
  if (header.envelopeVersion !== outerVersion || header.envelopeVersion !== VERSION) {
    throw new BundleSecurityUnsupportedVersionError("unsupported Bundle header version");
  }
  if (header.hpkeSuiteRef !== BASELINE_BUNDLE_HPKE_SUITE) {
    throw new BundleSecurityUnsupportedVersionError("unsupported Bundle HPKE suite");
  }
  validateDigest(header.recipientKeyFingerprintSha256, "recipient fingerprint");
  if (
    header.encapsulatedKey.byteLength !== 32 || header.wrappedContentKey.byteLength !== 48 ||
    header.noncePrefix.byteLength !== 4
  ) throw new BundleEnvelopeError("Bundle encryption header key material has invalid lengths");
  validateChunkSize(header.plaintextChunkSizeBytes);
  validatePositiveSafeSize(header.plaintextSizeBytes, "plaintext size");
  if (header.plaintextSizeBytes > maxPlaintextBytes) {
    throw new BundleEnvelopeError("Bundle plaintext exceeds the configured policy bound");
  }
}

function canonicalHeader(bytes: Uint8Array): BundleEncryptionHeader {
  try {
    const header = fromBinary(BundleEncryptionHeaderSchema, bytes, { readUnknownFields: true });
    if (!safeEqual(bytes, canonicalProtoBytes(BundleEncryptionHeaderSchema, header))) {
      throw new Error("noncanonical");
    }
    return header;
  } catch {
    throw new BundleEnvelopeError("Bundle encryption header is not canonical");
  }
}

function validateChunkSize(value: number): void {
  if (
    !Number.isSafeInteger(value) || value < MIN_CHUNK_SIZE || value > MAX_CHUNK_SIZE ||
    (value & (value - 1)) !== 0
  ) throw new BundleEnvelopeError("Bundle plaintext chunk size is invalid");
}

function validatePositiveSafeSize(value: bigint, label: string): void {
  if (value < 1n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new BundleEnvelopeError(`${label} exceeds the supported range`);
  }
}

function validateResolvedRecipient(
  recipient: LocalBundleRecipientKeyDescriptor,
  header: BundleEncryptionHeader,
): void {
  if (
    recipient.handle.trim().length === 0 || recipient.suiteRef !== header.hpkeSuiteRef ||
    recipient.publicKey.byteLength !== 32 ||
    !safeEqual(
      bundleRecipientFingerprint(recipient.suiteRef, recipient.publicKey),
      header.recipientKeyFingerprintSha256,
    )
  ) throw new BundleEnvelopeError("resolved Bundle recipient key does not match the header");
}

function validateDigest(value: Uint8Array, label: string): void {
  if (value.byteLength !== 32) throw new BundleEnvelopeError(`${label} must be 32 bytes`);
}

function encodeVarint(value: bigint): Uint8Array {
  if (value < 0n) throw new BundleEnvelopeError("negative Bundle frame length");
  const result: number[] = [];
  do {
    let byte = Number(value & 0x7fn);
    value >>= 7n;
    if (value !== 0n) byte |= 0x80;
    result.push(byte);
  } while (value !== 0n);
  return Uint8Array.from(result);
}

function uint64(value: bigint): Uint8Array {
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) {
    throw new BundleEnvelopeError("Bundle chunk index exceeds uint64");
  }
  const result = Buffer.alloc(8);
  result.writeBigUInt64BE(value);
  return result;
}

function sha256(value: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(value).digest());
}

function safeEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

function minBigInt(left: bigint, right: bigint): bigint { return left < right ? left : right; }

function normalizeEnvelopeError(error: unknown): Error {
  if (
    error instanceof BundleEnvelopeError ||
    error instanceof BundleSecurityInvariantError
  ) return error;
  return new BundleEnvelopeError(
    error instanceof Error ? error.message : "Bundle envelope processing failed",
  );
}

class StageCursor {
  #offset = 0n;
  constructor(
    readonly staging: BundleStagingStore,
    readonly handle: string,
    readonly size: bigint,
  ) {}
  get done(): boolean { return this.#offset === this.size; }
  byte(): number { return this.take(1)[0]!; }
  take(length: number): Uint8Array {
    if (!Number.isSafeInteger(length) || length < 0 || this.#offset + BigInt(length) > this.size) {
      throw new BundleEnvelopeError("encrypted Bundle is truncated");
    }
    const value = this.staging.read(this.handle, this.#offset, length);
    this.#offset += BigInt(length);
    return value;
  }
  varint(): bigint {
    const bytes: number[] = [];
    let value = 0n;
    let shift = 0n;
    for (let index = 0; index < 10; index += 1) {
      const byte = this.byte();
      if (index === 9 && byte > 1) {
        throw new BundleEnvelopeError("Bundle frame length exceeds uint64");
      }
      bytes.push(byte);
      value |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        if (!safeEqual(Uint8Array.from(bytes), encodeVarint(value))) {
          throw new BundleEnvelopeError("Bundle frame length is not minimally encoded");
        }
        return value;
      }
      shift += 7n;
    }
    throw new BundleEnvelopeError("Bundle frame length exceeds uint64");
  }
}
