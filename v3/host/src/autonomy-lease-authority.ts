/**
 * Re-export barrel: autonomy-lease-authority.ts split by domain.
 * Every declaration is re-exported so consumer imports are unchanged.
 */

export {
  AutonomyLeaseAuthorityError,
  autonomyLeaseBindingSha256,
  dateNanos,
  digestParts,
  hasAutonomyLeaseAuthority,
  normalizePath,
  pathContains,
  requireDigest,
  requireUid,
  sameBytes,
  sameOptionalBytes,
  sameStrings,
  scopeContains,
  scopeKey,
  sha256,
  timestampNanos,
  type AutonomyLeaseAuthorityResolution,
  type AutonomyLeaseAuthorityResolutionInput,
  type AutonomyLeaseAuthorityResolver,
  type VerifiedAutonomyLeaseAuthority,
  validateAutonomyLeaseAuthority,
  validateEnvelopeContainment,
  validateEnvelopeStructure,
  verifyResolution,
} from "./z-autonomy-lease-authority-group0.ts";
export {
  autonomyGrantSetSha256,
  validateBudgetBinding,
  validateGrant,
  validateGrantCoverage,
} from "./z-autonomy-lease-authority-group1.ts";

export {
  createHash,
} from "node:crypto";
export {
  toBinary,
} from "@bufbuild/protobuf";
export {
  type MessageShape,
} from "@bufbuild/protobuf";
export {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
export {
  type AutonomySession,
  type Grant,
  type GrantScope,
  type Turn,
  type Dispatch,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  AutonomyMode,
  AutonomyState,
  AutonomyEnvelopeSchema,
  AutonomySessionSchema,
  GrantDecision,
  GrantLevel,
  GrantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  type AgentSession,
  type ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
export {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
