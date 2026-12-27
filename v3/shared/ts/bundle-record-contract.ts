/**
 * Re-export barrel: bundle-record-contract.ts split by domain.
 * Every declaration is re-exported so consumer imports are unchanged.
 */

export {
  bundleAggregateStatus,
  bundleTerminalDispatch,
  bundleTerminalTurn,
  type CanonicalBundleBodyRecord,
  type CanonicalBundleRecordSource,
  type ValidatedBundleContentBlob,
  type ValidatedCanonicalBundleRecordSources,
  type ValidatedCanonicalBundleRecords,
  validateCanonicalBundleRecordSources,
  validateCanonicalBundleRecords,
} from "./x-bundle-record-contract-group0.ts";
export {
  DEFAULT_MAX_STRUCTURED_RECORD_BYTES,
  HASH_CHUNK_BYTES,
  assertPristineUnstartedTurn,
  assertSortedUnique,
  assertTimestampUidOrder,
  buffer,
  compareBytes,
  compareTimestamp,
  compareTuple,
  equal,
  fail,
  hashRecordSource,
  optionalTimestamp,
  parseCanonical,
  requireSpace,
  requireTimestamp,
  requireUid,
  safeRecordLength,
  schemas,
  type ParsedRecord,
  uniqueSet,
  validateContentArtifactRefs,
} from "./x-bundle-record-contract-group1.ts";

export {
  fromBinary,
  type DescMessage,
  type Message,
} from "@bufbuild/protobuf";
export {
  createHash,
} from "node:crypto";
export {
  AnnotationKind,
  AnnotationSchema,
  DispatchStatus,
  DispatchSchema,
  ThreadStatus,
  ThreadSchema,
  TurnStatus,
  TurnSchema,
  type Annotation,
  type ContentPart,
  type Dispatch,
  type Thread,
  type Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
  type Participant,
  type Space,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
export {
  BundleArtifactRecordSchema,
  BundleManifestSchema,
  BundleRecordDigest_BundleRecordKind as Kind,
  ArtifactKind,
  MemoryEntryKind,
  MemoryEntrySchema,
  type BundleArtifactRecord,
  type MemoryEntry,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
export {
  canonicalProtoBytes,
} from "./canonical-proto.ts";
