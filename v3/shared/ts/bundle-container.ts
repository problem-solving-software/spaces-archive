import { clone, create, fromBinary } from "@bufbuild/protobuf";
import type { MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";

import {
  BundleManifestSchema,
  BundleSignatureSchema,
  BundleArtifactRecordSchema,
  MemoryEntrySchema,
  type BundleManifest,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  AnnotationSchema,
  DispatchSchema,
  ThreadSchema,
  TurnSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ParticipantSchema,
  SpaceSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  PublicSigningKeySchema,
  type PublicSigningKey,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  publicSigningKeyFingerprint,
  verifySessionAuthSignature,
} from "../../sdk/ts/src/session-auth.ts";
import { canonicalProtoBytes } from "./canonical-proto.ts";
import {
  type CanonicalBundleBodyRecord,
  type CanonicalBundleRecordSource,
  type ValidatedCanonicalBundleRecords,
  type ValidatedCanonicalBundleRecordSources,
  validateCanonicalBundleRecords,
  validateCanonicalBundleRecordSources,
} from "./bundle-record-contract.ts";
import {
  synthesizeBundleRestorationEventsFromValidated,
  type BundleRestorationEvents,
} from "./bundle-import-events.ts";

const MAGIC = new TextEncoder().encode("SPCB");
const VERSION = 1;
const SIGNING_DOMAIN = new TextEncoder().encode("spaces.v1/bundle\0");
const IO_CHUNK_BYTES = 64 * 1024;

export interface BundleByteSource {
  readonly sizeBytes: bigint;
  read(offset: bigint, length: number): Uint8Array;
}

export interface BundleByteSink {
  append(bytes: Uint8Array): void;
}

export interface SignedBundleCodecPolicy {
  readonly maxManifestBytes: number;
  readonly maxSignatureBytes: number;
  readonly maxStructuredRecordBytes: number;
}

export const DEFAULT_SIGNED_BUNDLE_CODEC_POLICY: SignedBundleCodecPolicy = Object.freeze({
  maxManifestBytes: 1024 * 1024,
  maxSignatureBytes: 4096,
  maxStructuredRecordBytes: 16 * 1024 * 1024,
});

export type ParsedSignedBundle = Readonly<{
  manifest: BundleManifest;
  signingKeyFingerprint: Uint8Array;
  recordCount: number;
}>;

export type VerifiedBundleImportPlan = Readonly<{ __verifiedBundleImportPlan?: never }>;
export type VerifiedBundleSignerCandidate = Readonly<{ __verifiedBundleSignerCandidate?: never }>;

type SignedBundleState = {
  manifestBytes: Uint8Array;
  records: CanonicalBundleRecordSource[];
  maxStructuredRecordBytes: number;
};
const signedBundleStates = new WeakMap<object, SignedBundleState>();
const signerCandidateStates = new WeakMap<object, {
  publicKey: PublicSigningKey;
  fingerprint: Uint8Array;
  spaceUid: string;
  exportingHostUid: string;
  recordCount: number;
  exportedAt?: MessageShape<typeof TimestampSchema>;
}>();
const verifiedPlanStates = new WeakMap<object, {
  records: ValidatedCanonicalBundleRecordSources;
  importedAt: MessageShape<typeof TimestampSchema>;
}>();

/** Caller must establish trust in parsed.manifest.exportingHostKey before invoking this step. */
export function planBundleImportAfterSignerTrust(
  parsed: ParsedSignedBundle,
  importedAt: MessageShape<typeof TimestampSchema>,
): VerifiedBundleImportPlan {
  const state = signedBundleStates.get(parsed);
  if (state === undefined) throw new TypeError("Bundle was not produced by signature verification");
  // Content validation deliberately occurs here, after callers have applied signer trust.
  const records = validateCanonicalBundleRecordSources(
    state.manifestBytes,
    state.records,
    state.maxStructuredRecordBytes,
  );
  const plan = Object.freeze({}) as VerifiedBundleImportPlan;
  verifiedPlanStates.set(plan, {
    records,
    importedAt: clone(TimestampSchema, importedAt),
  });
  return plan;
}

/** Creates an unforgeable, signature-verified public-key candidate for Host-local trust policy. */
export function bundleSignerCandidate(parsed: ParsedSignedBundle): VerifiedBundleSignerCandidate {
  if (!signedBundleStates.has(parsed)) {
    throw new TypeError("Bundle was not produced by signature verification");
  }
  const manifest = parsed.manifest;
  const publicKey = manifest.exportingHostKey;
  if (publicKey === undefined) throw new TypeError("verified Bundle has no exporting Host key");
  const candidate = Object.freeze({}) as VerifiedBundleSignerCandidate;
  signerCandidateStates.set(candidate, {
    publicKey: clonePublicSigningKey(publicKey),
    fingerprint: new Uint8Array(parsed.signingKeyFingerprint),
    spaceUid: manifest.spaceUid,
    exportingHostUid: manifest.exportingHostUid,
    recordCount: parsed.recordCount,
    ...(manifest.exportedAt === undefined
      ? {}
      : { exportedAt: clone(TimestampSchema, manifest.exportedAt) }),
  });
  return candidate;
}

export function materializeBundleSignerCandidate(candidate: VerifiedBundleSignerCandidate): {
  publicKey: PublicSigningKey;
  fingerprint: Uint8Array;
  spaceUid: string;
  exportingHostUid: string;
  recordCount: number;
  exportedAt?: MessageShape<typeof TimestampSchema>;
} {
  const state = signerCandidateStates.get(candidate);
  if (state === undefined) throw new TypeError("Bundle signer candidate is not signature verified");
  return {
    publicKey: clonePublicSigningKey(state.publicKey),
    fingerprint: new Uint8Array(state.fingerprint),
    spaceUid: state.spaceUid,
    exportingHostUid: state.exportingHostUid,
    recordCount: state.recordCount,
    ...(state.exportedAt === undefined
      ? {}
      : { exportedAt: clone(TimestampSchema, state.exportedAt) }),
  };
}

export function materializeVerifiedBundleImportPlan(plan: VerifiedBundleImportPlan): {
  records: ValidatedCanonicalBundleRecords;
  restoration: BundleRestorationEvents;
  importedAt: MessageShape<typeof TimestampSchema>;
} {
  const state = verifiedPlanStates.get(plan);
  if (state === undefined) throw new TypeError("Bundle import plan is not verified");
  const importedAt = clone(TimestampSchema, state.importedAt);
  const records = materializeValidatedRecords(state.records);
  return {
    records,
    restoration: synthesizeBundleRestorationEventsFromValidated(records, importedAt),
    importedAt,
  };
}

/** Trusted stage-backed sink view; content blobs remain bounded lazy readers. */
export function materializeVerifiedBundleImportPlanSources(plan: VerifiedBundleImportPlan): {
  records: ValidatedCanonicalBundleRecordSources;
  restoration: BundleRestorationEvents;
  importedAt: MessageShape<typeof TimestampSchema>;
} {
  const state = verifiedPlanStates.get(plan);
  if (state === undefined) throw new TypeError("Bundle import plan is not verified");
  const importedAt = clone(TimestampSchema, state.importedAt);
  return {
    records: copyValidatedSourceRecords(state.records),
    restoration: synthesizeBundleRestorationEventsFromValidated(state.records, importedAt),
    importedAt,
  };
}

/**
 * Bounded in-memory SPCB codec for fixtures and protected staging adapters.
 * A Transfer handler must stream through protected staging and enforce its declared size; it must
 * never hand an unbounded network payload directly to this helper.
 */
export function encodeSignedBundle(
  manifest: BundleManifest,
  records: readonly CanonicalBundleBodyRecord[],
  sign: (key: PublicSigningKey, payload: Uint8Array) => Uint8Array,
): Uint8Array {
  const key = manifest.exportingHostKey;
  if (key === undefined) throw new Error("INVALID_ARGUMENT:EXPORTING_HOST_KEY");
  const manifestBytes = canonicalProtoBytes(BundleManifestSchema, manifest);
  validateCanonicalBundleRecords(manifestBytes, records);
  const prefix = concatenate([
    MAGIC,
    Uint8Array.of(VERSION),
    encodeVarint(manifestBytes.length),
    manifestBytes,
    ...records.flatMap((record) => [encodeVarint(record.bytes.length), record.bytes]),
  ]);
  const fingerprint = publicSigningKeyFingerprint(key);
  const signingPayload = bundleSigningPayload(prefix);
  const signatureBytes = sign(key, signingPayload);
  if (signatureBytes.length !== 64) throw new Error("INVALID_ARGUMENT:BUNDLE_SIGNATURE_SIZE");
  if (!verifySessionAuthSignature(key, signingPayload, signatureBytes)) {
    throw new Error("INTERNAL:BUNDLE_SIGNING_PROVIDER_MISMATCH");
  }
  const signature = create(BundleSignatureSchema, {
    algorithm: key.algorithm,
    signingKeyFingerprintSha256: fingerprint,
    signature: signatureBytes,
  });
  const canonicalSignature = canonicalProtoBytes(BundleSignatureSchema, signature);
  return concatenate([prefix, encodeVarint(canonicalSignature.length), canonicalSignature]);
}

/** Streams a signed SPCB container into an empty protected sink. */
export function encodeSignedBundleToSink(
  manifest: BundleManifest,
  records: readonly CanonicalBundleRecordSource[],
  sink: BundleByteSink,
  sign: (key: PublicSigningKey, payload: Uint8Array) => Uint8Array,
  policy: SignedBundleCodecPolicy = DEFAULT_SIGNED_BUNDLE_CODEC_POLICY,
): { sizeBytes: bigint; sha256: Uint8Array } {
  validateCodecPolicy(policy);
  const key = manifest.exportingHostKey;
  if (key === undefined) throw new Error("INVALID_ARGUMENT:EXPORTING_HOST_KEY");
  const manifestBytes = canonicalProtoBytes(BundleManifestSchema, manifest);
  if (manifestBytes.byteLength > policy.maxManifestBytes) {
    throw new Error("RESOURCE_EXHAUSTED:MANIFEST_LIMIT");
  }
  validateCanonicalBundleRecordSources(manifestBytes, records, policy.maxStructuredRecordBytes);
  const prefixHash = createHash("sha256");
  const outputHash = createHash("sha256");
  let sizeBytes = 0n;
  const append = (bytes: Uint8Array, prefix = true): void => {
    if (bytes.byteLength === 0) return;
    sink.append(bytes);
    outputHash.update(bytes);
    if (prefix) prefixHash.update(bytes);
    sizeBytes += BigInt(bytes.byteLength);
  };
  append(MAGIC);
  append(Uint8Array.of(VERSION));
  append(encodeVarint(manifestBytes.byteLength));
  append(manifestBytes);
  for (const record of records) {
    append(encodeVarint(record.sizeBytes));
    streamRecord(record, append);
  }
  const signingPayload = bundleSigningPayloadFromDigest(new Uint8Array(prefixHash.digest()));
  const signatureBytes = sign(key, signingPayload);
  if (signatureBytes.length !== 64) throw new Error("INVALID_ARGUMENT:BUNDLE_SIGNATURE_SIZE");
  if (!verifySessionAuthSignature(key, signingPayload, signatureBytes)) {
    throw new Error("INTERNAL:BUNDLE_SIGNING_PROVIDER_MISMATCH");
  }
  const signature = create(BundleSignatureSchema, {
    algorithm: key.algorithm,
    signingKeyFingerprintSha256: publicSigningKeyFingerprint(key),
    signature: signatureBytes,
  });
  const canonicalSignature = canonicalProtoBytes(BundleSignatureSchema, signature);
  if (canonicalSignature.byteLength > policy.maxSignatureBytes) {
    throw new Error("RESOURCE_EXHAUSTED:SIGNATURE_LIMIT");
  }
  append(encodeVarint(canonicalSignature.byteLength), false);
  append(canonicalSignature, false);
  return { sizeBytes, sha256: new Uint8Array(outputHash.digest()) };
}

/** See encodeSignedBundle: callers must supply bytes from a bounded protected staging boundary. */
export function parseAndVerifySignedBundle(bytes: Uint8Array): ParsedSignedBundle {
  const snapshot = new Uint8Array(bytes);
  return parseAndVerifySignedBundleFromSource({
    sizeBytes: BigInt(snapshot.byteLength),
    read(offset, length) {
      const start = safeNumber(offset, "LENGTH");
      if (start + length > snapshot.byteLength) throw new Error("INVALID_ARGUMENT:BUNDLE_TRUNCATED");
      return snapshot.subarray(start, start + length);
    },
  });
}

/** Parses and verifies exact SPCB bytes without allocating the full container or any content blob. */
export function parseAndVerifySignedBundleFromSource(
  source: BundleByteSource,
  policy: SignedBundleCodecPolicy = DEFAULT_SIGNED_BUNDLE_CODEC_POLICY,
): ParsedSignedBundle {
  validateCodecPolicy(policy);
  const prefixHash = createHash("sha256");
  const cursor = new SourceCursor(source, prefixHash);
  if (!equal(cursor.take(4), MAGIC)) throw new Error("INVALID_ARGUMENT:BUNDLE_MAGIC");
  if (cursor.byte() !== VERSION) throw new Error("UNSUPPORTED_VERSION:CONTAINER_VERSION");
  const manifestLength = cursor.varint();
  if (manifestLength > BigInt(policy.maxManifestBytes)) {
    throw new Error("RESOURCE_EXHAUSTED:MANIFEST_LIMIT");
  }
  const manifestBytes = cursor.take(safeNumber(manifestLength, "LENGTH"));
  const manifest = canonicalManifest(manifestBytes);
  if (manifest.bundleFormatVersion !== VERSION) {
    throw new Error("UNSUPPORTED_VERSION:BUNDLE_FORMAT_VERSION");
  }
  const records = manifest.records.map((digest): CanonicalBundleRecordSource => {
    const sizeBytes = cursor.varint();
    const offset = cursor.offset;
    cursor.skip(sizeBytes);
    return Object.freeze({
      kind: digest.kind,
      sizeBytes,
      read(recordOffset: bigint, length: number): Uint8Array {
        if (
          recordOffset < 0n || !Number.isSafeInteger(length) || length < 0 ||
          recordOffset + BigInt(length) > sizeBytes
        ) throw new Error("INVALID_ARGUMENT:RECORD_RANGE");
        return source.read(offset + recordOffset, length);
      },
    });
  });
  const prefixDigest = new Uint8Array(prefixHash.digest());
  cursor.stopHashing();
  const signatureLength = cursor.varint();
  if (signatureLength > BigInt(policy.maxSignatureBytes)) {
    throw new Error("RESOURCE_EXHAUSTED:SIGNATURE_LIMIT");
  }
  const signatureBytes = cursor.take(safeNumber(signatureLength, "LENGTH"));
  if (!cursor.done) throw new Error("INVALID_ARGUMENT:BUNDLE_TRAILING_BYTES");
  const signature = canonicalSignature(signatureBytes);
  const key = manifest.exportingHostKey;
  if (key === undefined) throw new Error("INVALID_ARGUMENT:EXPORTING_HOST_KEY");
  const fingerprint = publicSigningKeyFingerprint(key);
  if (
    signature.algorithm !== key.algorithm ||
    !equal(signature.signingKeyFingerprintSha256, fingerprint)
  ) throw new Error("INVALID_ARGUMENT:SIGNING_KEY_FINGERPRINT");
  if (!verifySessionAuthSignature(key, bundleSigningPayloadFromDigest(prefixDigest), signature.signature)) {
    throw new Error("INVALID_ARGUMENT:BUNDLE_SIGNATURE");
  }
  const parsed = Object.freeze({
    get manifest() { return clone(BundleManifestSchema, manifest); },
    get signingKeyFingerprint() { return new Uint8Array(fingerprint); },
    recordCount: records.length,
  }) as ParsedSignedBundle;
  signedBundleStates.set(parsed, {
    manifestBytes: new Uint8Array(manifestBytes),
    records,
    maxStructuredRecordBytes: policy.maxStructuredRecordBytes,
  });
  return parsed;
}

export function bundleSigningPayload(prefix: Uint8Array): Uint8Array {
  return bundleSigningPayloadFromDigest(sha256(prefix));
}

export function bundleSigningPayloadFromDigest(prefixSha256: Uint8Array): Uint8Array {
  if (prefixSha256.byteLength !== 32) throw new Error("INVALID_ARGUMENT:PREFIX_DIGEST");
  return concatenate([SIGNING_DOMAIN, prefixSha256]);
}

function canonicalManifest(bytes: Uint8Array): BundleManifest {
  try {
    const value = fromBinary(BundleManifestSchema, bytes, { readUnknownFields: true });
    if (!equal(bytes, canonicalProtoBytes(BundleManifestSchema, value))) {
      throw new Error("noncanonical");
    }
    return value;
  } catch {
    throw new Error("INVALID_ARGUMENT:MANIFEST_NOT_CANONICAL");
  }
}

function canonicalSignature(bytes: Uint8Array) {
  try {
    const value = fromBinary(BundleSignatureSchema, bytes, { readUnknownFields: true });
    if (!equal(bytes, canonicalProtoBytes(BundleSignatureSchema, value))) {
      throw new Error("noncanonical");
    }
    return value;
  } catch {
    throw new Error("INVALID_ARGUMENT:SIGNATURE_NOT_CANONICAL");
  }
}

function sha256(bytes: Uint8Array): Uint8Array {
  return createHash("sha256").update(bytes).digest();
}

function equal(left: Uint8Array, right: Uint8Array): boolean {
  return Buffer.from(left).equals(Buffer.from(right));
}

function concatenate(parts: readonly Uint8Array[]): Uint8Array {
  return Buffer.concat(parts);
}

function clonePublicSigningKey(key: PublicSigningKey): PublicSigningKey {
  return clone(PublicSigningKeySchema, key);
}

function encodeVarint(input: number | bigint): Uint8Array {
  let value = typeof input === "bigint" ? input : BigInt(input);
  if (value < 0n || value > ((1n << 64n) - 1n)) throw new Error("INVALID_ARGUMENT:LENGTH");
  const bytes: number[] = [];
  do {
    let byte = Number(value & 0x7fn);
    value >>= 7n;
    if (value !== 0n) byte |= 0x80;
    bytes.push(byte);
  } while (value !== 0n);
  return Uint8Array.from(bytes);
}

class SourceCursor {
  offset = 0n;
  #hashing = true;
  constructor(
    readonly source: BundleByteSource,
    readonly hash: ReturnType<typeof createHash>,
  ) {
    if (source.sizeBytes < 0n) throw new Error("INVALID_ARGUMENT:LENGTH");
  }
  get done(): boolean { return this.offset === this.source.sizeBytes; }
  stopHashing(): void { this.#hashing = false; }
  byte(): number {
    const value = this.take(1)[0];
    if (value === undefined) throw new Error("INVALID_ARGUMENT:BUNDLE_TRUNCATED");
    return value;
  }
  take(length: number): Uint8Array {
    if (
      !Number.isSafeInteger(length) || length < 0 ||
      this.offset + BigInt(length) > this.source.sizeBytes
    ) {
      throw new Error("INVALID_ARGUMENT:BUNDLE_TRUNCATED");
    }
    const value = this.source.read(this.offset, length);
    if (value.byteLength !== length) throw new Error("INVALID_ARGUMENT:BUNDLE_TRUNCATED");
    this.offset += BigInt(length);
    if (this.#hashing) this.hash.update(value);
    return value;
  }
  skip(length: bigint): void {
    if (length < 0n || this.offset + length > this.source.sizeBytes) {
      throw new Error("INVALID_ARGUMENT:BUNDLE_TRUNCATED");
    }
    for (let remaining = length; remaining > 0n;) {
      const count = Number(remaining < BigInt(IO_CHUNK_BYTES) ? remaining : BigInt(IO_CHUNK_BYTES));
      this.take(count);
      remaining -= BigInt(count);
    }
  }
  varint(): bigint {
    const start = this.offset;
    let value = 0n;
    let shift = 0n;
    for (let index = 0; index < 10; index += 1) {
      const byte = this.byte();
      if (index === 9 && (byte & 0xfe) !== 0) throw new Error("INVALID_ARGUMENT:LENGTH");
      value |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        const encodedLength = this.offset - start;
        if (encodedLength !== BigInt(encodeVarint(value).byteLength)) {
          throw new Error("INVALID_ARGUMENT:NON_MINIMAL_VARINT");
        }
        return value;
      }
      shift += 7n;
    }
    throw new Error("INVALID_ARGUMENT:LENGTH");
  }
}

function validateCodecPolicy(policy: SignedBundleCodecPolicy): void {
  for (const value of [
    policy.maxManifestBytes,
    policy.maxSignatureBytes,
    policy.maxStructuredRecordBytes,
  ]) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error("RESOURCE_EXHAUSTED:CODEC_POLICY");
    }
  }
}

function safeNumber(value: bigint, code: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`INVALID_ARGUMENT:${code}`);
  }
  return Number(value);
}

function streamRecord(
  record: CanonicalBundleRecordSource,
  append: (bytes: Uint8Array) => void,
): void {
  for (let offset = 0n; offset < record.sizeBytes;) {
    const length = Number(
      record.sizeBytes - offset < BigInt(IO_CHUNK_BYTES)
        ? record.sizeBytes - offset
        : BigInt(IO_CHUNK_BYTES),
    );
    const bytes = record.read(offset, length);
    if (bytes.byteLength !== length) throw new Error("INVALID_ARGUMENT:RECORD_TRUNCATED");
    append(bytes);
    offset += BigInt(length);
  }
}

function materializeValidatedRecords(
  records: ValidatedCanonicalBundleRecordSources,
): ValidatedCanonicalBundleRecords {
  return {
    ...records,
    contentBlobs: records.contentBlobs.map((blob) =>
      blob.read(0n, safeNumber(blob.sizeBytes, "CONTENT_BLOB_SIZE"))
    ),
  };
}

function copyValidatedSourceRecords(
  records: ValidatedCanonicalBundleRecordSources,
): ValidatedCanonicalBundleRecordSources {
  return {
    space: clone(SpaceSchema, records.space),
    threads: records.threads.map((value) => clone(ThreadSchema, value)),
    participants: records.participants.map((value) => clone(ParticipantSchema, value)),
    dispatches: records.dispatches.map((value) => clone(DispatchSchema, value)),
    turns: records.turns.map((value) => clone(TurnSchema, value)),
    annotations: records.annotations.map((value) => clone(AnnotationSchema, value)),
    memories: records.memories.map((value) => clone(MemoryEntrySchema, value)),
    artifacts: records.artifacts.map((value) => clone(BundleArtifactRecordSchema, value)),
    contentBlobs: records.contentBlobs.map((blob) => ({
      sizeBytes: blob.sizeBytes,
      sha256: new Uint8Array(blob.sha256),
      read: blob.read,
    })),
  };
}
