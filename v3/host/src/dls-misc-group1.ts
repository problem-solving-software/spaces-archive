/**
 * Re-export barrel: dls-misc-group1.ts split by domain.
 * Every declaration is re-exported so consumer imports are unchanged.
 */

export {
  accountingCapSiblingSuspensionDigest,
  accountingCapSiblingSuspensionFinalizationDigest,
  accountingCapSiblingSuspensionSetDigest,
  requireExactRecoverySuccessor,
  requireInterruptionReason,
  requireMessage,
  requireNarrowedRecoverySuccessor,
  requireRecoverySuccessorEpoch,
  requireSpace,
  requireText,
  requireTypedUID,
  requireUID,
  sameBeginPttRequest,
  sameCommitPttRequest,
  sameCreateThreadRequest,
  sameDeleteSpaceRequest,
  samePricingBasis,
  samePrincipalAuthorizationChange,
  sameRegenerateTurnRequest,
  sameTimestampColumns,
  type AgentTurnExecutionDatabaseRow,
  type PrincipalAuthorizationMirrorRow,
  type ProjectedTurn,
  type ProviderTerminalReceiptRow,
  type RecoverySuccessorCleanupProofRow,
  type Uint64DyadicBlock,
  validateAgentSessionShape,
  validateAnnotationInput,
  validateMemoryEntry,
  validateParticipant,
  validatePrincipalAuthorizationChangeInput,
  validateThread,
  validateVoiceStorageLimits,
} from "./y-dls-misc-group1-group0.ts";
export {
  validateArtifact,
} from "./y-dls-misc-group1-group1.ts";

export {
  clone,
  create,
  equals,
  fromBinary,
} from "@bufbuild/protobuf";
export {
  type MessageShape,
} from "@bufbuild/protobuf";
export {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
export {
  type Thread,
  type Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  type CreateThreadRequest,
  type RegenerateTurnRequest,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
export {
  CreateThreadRequestSchema,
  RegenerateTurnRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
export {
  BeginPttRequestSchema,
  CommitPttRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
export {
  AnnotationKind,
  MonetaryAmountSchema,
  ThreadStatus,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  type AgentSession,
  type ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
export {
  AgentProviderSessionPersistence,
  AgentSessionState,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
export {
  type AgentTurnProviderTerminalOutcome,
  type AgentTurnProviderTerminalSource,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
export {
  AgentTurnProviderSessionDisposition,
  ExecutionInterruptionCleanupDisposition,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
export {
  type Participant,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
export {
  ParticipantKind,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
export {
  type DeleteSpaceRequest,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
export {
  type Artifact,
  type MemoryEntry,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
export {
  ArtifactKind,
  MemoryEntryKind,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
export {
  DeleteSpaceRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
export {
  PrincipalSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  type PrincipalAuthorizationChange,
} from "./principal-authorization-feed.ts";
export {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
export {
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/codex-provider-profile.ts";
export {
  type HostUsagePricingBasis,
} from "./host-usage-pricing.ts";
export {
  DurableLedgerInvariantError,
  INTERRUPTION_EXPIRED_REASONS,
  INTERRUPTION_REVOKED_REASONS,
  type SQLiteBlob,
  UTF8_ENCODER,
  type VoiceStorageLimits,
} from "./durable-space-ledger.ts";
export {
  requireNoWiderUsageCaps,
} from "./durable-ledger-support-usage.ts";
export {
  bytesEqual,
  compareTimestamps,
  digestLengthFramed,
  encodeSequence,
  timestampDate,
  timestampScalar,
  validUnicodeScalars,
} from "./dls-misc-group2.ts";
