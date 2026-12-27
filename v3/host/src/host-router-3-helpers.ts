





// Re-export for split test files.
export {
  describe,
  expect,
  test,
} from "bun:test";
export {
  Database,
} from "bun:sqlite";
export {
  clone,
  create,
} from "@bufbuild/protobuf";
export type {
  MessageShape,
} from "@bufbuild/protobuf";
export {
  anyPack,
  anyUnpack,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
export {
  AutonomyEnvelopeSchema,
  AutonomyMode,
  AutonomySessionSchema,
  AutonomyState,
  EvaluateGrantRequestSchema,
  EvaluateGrantResponse_DenyCause,
  EvaluationDeniedSchema,
  GrantAuditEventSchema,
  GrantAuditKind,
  GrantAuditRecordSchema,
  GrantDecision,
  GrantDenialSchema,
  GrantLevel as GrantLevelValue,
  GrantSchema,
  GrantScopeSchema,
  SecurityProfileSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
export {
  GetHealthRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
export {
  GetAutonomySessionRequestSchema,
  GetAutonomySessionResponseSchema,
  ListAutonomySessionsRequestSchema,
  ListAutonomySessionsResponseSchema,
  RevokeAutonomySessionRequestSchema,
  RevokeAutonomySessionResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
export {
  CreateGrantRequestSchema,
  CreateGrantResponseSchema,
  GetSecurityProfileRequestSchema,
  GetSecurityProfileResponseSchema,
  GetGrantRequestSchema,
  GetGrantResponseSchema,
  ListGrantsRequestSchema,
  ListGrantsResponseSchema,
  ListGrantAuditRequestSchema,
  ListGrantAuditResponseSchema,
  RevokeGrantRequestSchema,
  RevokeGrantResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
export {
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
export {
  type AutonomySessionPageQuery,
  type GrantAuditPageQuery,
  DurableGrantAuditSnapshotUnavailableError,
  DurableLedgerInvariantError,
} from "./durable-space-ledger.ts";
export {
  MAXIMUM_AUTONOMY_SESSION_PAGE_CURSOR_TOKEN,
} from "./autonomy-session-page-cursor.ts";
export {
  HostWorkerExecutionError,
} from "./host-worker-execution-coordinator.ts";
export type {
  HostGrantCreationController,
  HostGrantRevocationController,
  HostAutonomySessionRevocationController,
} from "./host-router.ts";
export {
  createIncompleteGrantRouterForTesting,
  defaultDeniedGrant,
} from "./host-router.ts";
export {
  FIXED_DATE,
  authenticate,
  createSpaceRequest,
  databasePath,
  enableGrantCapability,
  fixture,
  request,
  successPayload,
  timestamp,
  uid,
} from "./host-router-helpers.ts";
