import { clone, create } from "@bufbuild/protobuf";
import type { MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";

import {
  AnnotationSchema,
  DispatchSchema,
  ThreadSchema,
  TurnSchema,
  type Annotation,
  type Dispatch,
  type Thread,
  type Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ParticipantSchema,
  SpaceSchema,
  type Participant,
  type Space,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  ArtifactVersionSchema,
  BundleArtifactRecordSchema,
  BundleManifestSchema,
  BundleRecordDigestSchema,
  BundleRecordDigest_BundleRecordKind as Kind,
  MemoryEntrySchema,
  type Artifact,
  type ArtifactVersion,
  type BundleManifest,
  type MemoryEntry,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import type { PublicSigningKey } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { canonicalProtoBytes } from "./canonical-proto.ts";
import type { CanonicalBundleRecordSource } from "./bundle-record-contract.ts";

export interface BundleExportArtifact {
  readonly artifact: Artifact;
  readonly versions: readonly ArtifactVersion[];
}

export interface BundleExportContentBlob {
  readonly sizeBytes: bigint;
  readonly sha256: Uint8Array;
  read(offset: bigint, length: number): Uint8Array;
}

export interface CanonicalBundleExportSnapshot {
  readonly space: Space;
  readonly threads: readonly Thread[];
  readonly participants: readonly Participant[];
  readonly dispatches: readonly Dispatch[];
  readonly turns: readonly Turn[];
  readonly annotations: readonly Annotation[];
  readonly memories: readonly MemoryEntry[];
  readonly artifacts: readonly BundleExportArtifact[];
  readonly contentBlobs: readonly BundleExportContentBlob[];
}

export function prepareCanonicalBundleExport(
  snapshot: CanonicalBundleExportSnapshot,
  exportingHostUid: string,
  exportingHostKey: PublicSigningKey,
  exportedAt: MessageShape<typeof TimestampSchema>,
): { manifest: BundleManifest; records: CanonicalBundleRecordSource[] } {
  const records: CanonicalBundleRecordSource[] = [];
  const add = (kind: Kind, schema: Parameters<typeof canonicalProtoBytes>[0], value: never) => {
    records.push(byteRecord(kind, canonicalProtoBytes(schema, value)));
  };
  add(Kind.SPACE, SpaceSchema, clone(SpaceSchema, snapshot.space) as never);
  for (const value of [...snapshot.threads].sort((a, b) => utf8(a.threadUid, b.threadUid))) {
    add(Kind.THREAD, ThreadSchema, clone(ThreadSchema, value) as never);
  }
  for (const value of [...snapshot.participants].sort((a, b) => utf8(a.participantUid, b.participantUid))) {
    add(Kind.PARTICIPANT, ParticipantSchema, clone(ParticipantSchema, value) as never);
  }
  for (const value of [...snapshot.dispatches].sort((a, b) => timestampUid(a.createdAt, a.dispatchUid, b.createdAt, b.dispatchUid))) {
    add(Kind.DISPATCH, DispatchSchema, clone(DispatchSchema, value) as never);
  }
  for (const value of [...snapshot.turns].sort((a, b) => timestampUid(a.createdAt, a.turnUid, b.createdAt, b.turnUid))) {
    add(Kind.TURN, TurnSchema, clone(TurnSchema, value) as never);
  }
  for (const value of [...snapshot.annotations].sort(compareAnnotations)) {
    add(Kind.ANNOTATION, AnnotationSchema, clone(AnnotationSchema, value) as never);
  }
  for (const value of [...snapshot.memories].sort((a, b) => utf8(a.memoryEntryUid, b.memoryEntryUid))) {
    add(Kind.MEMORY_ENTRY, MemoryEntrySchema, clone(MemoryEntrySchema, value) as never);
  }
  for (const value of [...snapshot.artifacts].sort((a, b) =>
    utf8(a.artifact.artifactUid, b.artifact.artifactUid)
  )) {
    const versions = value.versions.map((version) => {
      const copy = clone(ArtifactVersionSchema, version);
      copy.originPath = undefined;
      return copy;
    });
    add(Kind.ARTIFACT, BundleArtifactRecordSchema, create(BundleArtifactRecordSchema, {
      artifact: value.artifact,
      versions,
    }) as never);
  }
  for (const blob of [...snapshot.contentBlobs].sort((a, b) =>
    Buffer.compare(Buffer.from(a.sha256), Buffer.from(b.sha256))
  )) {
    records.push(Object.freeze({
      kind: Kind.CONTENT_BLOB,
      sizeBytes: blob.sizeBytes,
      read: blob.read.bind(blob),
    }));
  }
  const manifest = create(BundleManifestSchema, {
    bundleFormatVersion: 1,
    spaceUid: snapshot.space.spaceUid,
    exportingHostUid,
    exportingHostKey,
    exportedAt,
    records: records.map((record) => create(BundleRecordDigestSchema, {
      kind: record.kind,
      sizeBytes: record.sizeBytes,
      sha256: hashRecord(record),
    })),
  });
  return { manifest, records };
}

function byteRecord(kind: Kind, bytes: Uint8Array): CanonicalBundleRecordSource {
  const snapshot = new Uint8Array(bytes);
  return Object.freeze({
    kind,
    sizeBytes: BigInt(snapshot.byteLength),
    read(offset: bigint, length: number): Uint8Array {
      if (offset < 0n || offset > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("record range");
      const start = Number(offset);
      if (!Number.isSafeInteger(length) || length < 0 || start + length > snapshot.byteLength) {
        throw new Error("record range");
      }
      return snapshot.subarray(start, start + length);
    },
  });
}

function hashRecord(record: CanonicalBundleRecordSource): Uint8Array {
  const hash = createHash("sha256");
  for (let offset = 0n; offset < record.sizeBytes;) {
    const length = Number(record.sizeBytes - offset < 65_536n ? record.sizeBytes - offset : 65_536n);
    const bytes = record.read(offset, length);
    if (bytes.byteLength !== length) throw new Error("record source ended early");
    hash.update(bytes);
    offset += BigInt(length);
  }
  return new Uint8Array(hash.digest());
}

function utf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function timestampUid(
  left: MessageShape<typeof TimestampSchema> | undefined,
  leftUid: string,
  right: MessageShape<typeof TimestampSchema> | undefined,
  rightUid: string,
): number {
  if (left === undefined || right === undefined) throw new Error("record timestamp missing");
  return left.seconds < right.seconds ? -1 : left.seconds > right.seconds ? 1
    : left.nanos - right.nanos || utf8(leftUid, rightUid);
}

function compareAnnotations(left: Annotation, right: Annotation): number {
  return utf8(left.turnUid, right.turnUid) || left.kind - right.kind ||
    utf8(left.participantUid, right.participantUid) ||
    utf8(left.reaction ?? "", right.reaction ?? "");
}
