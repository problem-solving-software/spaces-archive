import {
  fromBinary,
  type DescMessage,
  type Message,
} from "@bufbuild/protobuf";
import {
  createHash,
} from "node:crypto";
import {
  AnnotationSchema,
  DispatchSchema,
  ThreadSchema,
  TurnSchema,
  type ContentPart,
  type Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ParticipantSchema,
  SpaceSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  BundleArtifactRecordSchema,
  BundleRecordDigest_BundleRecordKind as Kind,
  MemoryEntrySchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  canonicalProtoBytes,
} from "./canonical-proto.ts";

import {
  type CanonicalBundleRecordSource,
} from "./x-bundle-record-contract-group0.ts";

export type ParsedRecord = {
  kind: Kind;
  source: CanonicalBundleRecordSource;
  sizeBytes: bigint;
  sha256: Uint8Array;
  value: Message | undefined;
};

export const DEFAULT_MAX_STRUCTURED_RECORD_BYTES = 16 * 1024 * 1024;

export const HASH_CHUNK_BYTES = 64 * 1024;

export const schemas = new Map<Kind, DescMessage>([
  [Kind.SPACE, SpaceSchema],
  [Kind.THREAD, ThreadSchema],
  [Kind.PARTICIPANT, ParticipantSchema],
  [Kind.DISPATCH, DispatchSchema],
  [Kind.TURN, TurnSchema],
  [Kind.ANNOTATION, AnnotationSchema],
  [Kind.MEMORY_ENTRY, MemoryEntrySchema],
  [Kind.ARTIFACT, BundleArtifactRecordSchema],
]);

export const equal = (left: Uint8Array, right: Uint8Array): boolean =>
  Buffer.from(left).equals(Buffer.from(right));

export const buffer = (value: string | Uint8Array): Buffer => Buffer.from(value);

export const compareBytes = (
  left: string | Uint8Array,
  right: string | Uint8Array,
): number => Buffer.compare(buffer(left), buffer(right));

export function fail(code: string): never {
  throw new Error(`INVALID_ARGUMENT:${code}`);
}

export function parseCanonical(kind: Kind, bytes: Uint8Array): Message | undefined {
  if (kind === Kind.CONTENT_BLOB) return undefined;
  const schema = schemas.get(kind);
  if (schema === undefined) fail("RECORD_KIND");
  let value: Message;
  try {
    value = fromBinary(schema, bytes, { readUnknownFields: true });
  } catch {
    fail("RECORD_PARSE");
  }
  let canonical: Uint8Array;
  try {
    canonical = canonicalProtoBytes(schema, value);
  } catch {
    fail("RECORD_NOT_CANONICAL");
  }
  if (!equal(bytes, canonical)) fail("RECORD_NOT_CANONICAL");
  return value;
}

export function safeRecordLength(value: bigint, code: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) fail(code);
  return Number(value);
}

export function hashRecordSource(source: CanonicalBundleRecordSource): Uint8Array {
  const hash = createHash("sha256");
  for (let offset = 0n; offset < source.sizeBytes;) {
    const length = Number(
      source.sizeBytes - offset < BigInt(HASH_CHUNK_BYTES)
        ? source.sizeBytes - offset
        : BigInt(HASH_CHUNK_BYTES),
    );
    const bytes = source.read(offset, length);
    if (bytes.byteLength !== length) fail("RECORD_TRUNCATED");
    hash.update(bytes);
    offset += BigInt(length);
  }
  return new Uint8Array(hash.digest());
}

export function assertSortedUnique<T>(
  values: readonly T[],
  key: (value: T) => string,
  label: string,
): void {
  let previous: string | undefined;
  for (const value of values) {
    const current = key(value);
    if (current.length === 0) fail(`${label}_UID`);
    if (previous !== undefined && compareBytes(previous, current) >= 0) {
      fail(`${label}_ORDER`);
    }
    previous = current;
  }
}

export function uniqueSet(values: readonly string[], label: string): Set<string> {
  const result = new Set<string>();
  for (const value of values) {
    if (value.length === 0 || result.has(value)) fail(`${label}_DUPLICATE`);
    result.add(value);
  }
  return result;
}

export function requireSpace(actual: string, expected: string): void {
  if (actual !== expected) fail("ENTITY_SPACE_UID");
}

export function requireTimestamp(
  value: { seconds: bigint; nanos: number } | undefined,
  code: string,
): void {
  if (
    value === undefined ||
    value.seconds < -62_135_596_800n ||
    value.seconds > 253_402_300_799n ||
    value.nanos < 0 ||
    value.nanos >= 1_000_000_000
  ) {
    fail(code);
  }
}

export function optionalTimestamp(
  value: { seconds: bigint; nanos: number } | undefined,
  code: string,
): void {
  if (value !== undefined) requireTimestamp(value, code);
}

export function compareTimestamp(
  left: { seconds: bigint; nanos: number },
  right: { seconds: bigint; nanos: number },
): number {
  return left.seconds < right.seconds
    ? -1
    : left.seconds > right.seconds
      ? 1
      : left.nanos - right.nanos;
}

export function compareTuple(left: readonly string[], right: readonly string[]): number {
  for (let index = 0; index < left.length; index += 1) {
    const result = compareBytes(left[index]!, right[index]!);
    if (result !== 0) return result;
  }
  return 0;
}

export function requireUid(value: string, prefix: string): void {
  const match = new RegExp(`^${prefix}_([0-9a-f]{32})$`).exec(value);
  const hex = match?.[1];
  if (hex === undefined || hex[12] !== "7" || !/[89ab]/.test(hex[16]!)) {
    fail("TYPED_UID");
  }
}

export function assertPristineUnstartedTurn(turn: Turn, code: string): void {
  if (
    turn.parts.length !== 0 ||
    turn.providerRef !== undefined ||
    turn.modelRef !== undefined ||
    turn.usage !== undefined ||
    turn.guardrail !== undefined ||
    turn.startedAt !== undefined ||
    turn.durationMs !== undefined
  ) {
    fail(code);
  }
}

export function assertTimestampUidOrder<T>(
  values: readonly T[],
  timestamp: (value: T) => { seconds: bigint; nanos: number } | undefined,
  uid: (value: T) => string,
  label: string,
): void {
  let previous: T | undefined;
  for (const value of values) {
    const at = timestamp(value);
    if (at === undefined || at.nanos < 0 || at.nanos >= 1_000_000_000) {
      fail(`${label}_CREATED_AT`);
    }
    if (previous !== undefined) {
      const before = timestamp(previous)!;
      const comparison =
        before.seconds < at.seconds
          ? -1
          : before.seconds > at.seconds
            ? 1
            : before.nanos - at.nanos || compareBytes(uid(previous), uid(value));
      if (comparison >= 0) fail(`${label}_ORDER`);
    }
    previous = value;
  }
}

export function validateContentArtifactRefs(
  parts: readonly ContentPart[],
  artifacts: ReadonlyMap<
    string,
    ReadonlyMap<number, { hash: Uint8Array; size: bigint }>
  >,
): void {
  for (const part of parts) {
    if (part.part.case === "image" || part.part.case === "file") {
      const value = part.part.value;
      requireUid(value.artifactUid, "art");
      const version = artifacts
        .get(value.artifactUid)
        ?.get(value.artifactVersion);
      if (
        version === undefined ||
        version.size !== value.sizeBytes ||
        !equal(version.hash, value.contentSha256)
      ) {
        fail("CONTENT_ARTIFACT_REF");
      }
    } else if (part.part.case === "toolUse") {
      validateContentArtifactRefs(part.part.value.resultParts, artifacts);
    }
  }
}
