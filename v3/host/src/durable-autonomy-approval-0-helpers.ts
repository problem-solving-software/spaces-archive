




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
  readFileSync,
} from "node:fs";
export {
  create,
} from "@bufbuild/protobuf";
export {
  AnswerCommitMode,
  ApprovalDetailSchema,
  AskKind,
  AskOptionSchema,
  AskExpiryBehavior,
  AskRaisedEventSchema,
  AskSchema,
  AskState,
  AutonomyAnswerDetailSchema,
  AutonomyApprovalSchema,
  AutonomyApprovalVariantSchema,
  AutonomyEnvelopeSchema,
  AutonomyMode,
  AutonomyState,
  CapabilityAllowanceSchema,
  ContentPartSchema,
  GrantDecision,
  GrantAuditKind,
  GrantLevel,
  GrantScopeSchema,
  SecurityProfileSchema,
  SpaceLedgerEventSchema,
  ThreadSchema,
  ThreadStatus,
  TextPartSchema,
  UserPresenceAssertionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
export {
  RevokeAutonomySessionRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
export {
  CreateWorkItemRequestSchema,
  StartWorkItemRequestSchema,
  UpdateWorkItemRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
export {
  WorkAttemptState,
  WorkMode,
  WorkSkipReason,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
export {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
export {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
export {
  autonomyApprovalSubjectSha256,
} from "./autonomy-approval.ts";
export {
  DurableLedgerInvariantError,
  DurableSpaceLedgerRepository,
  DurableWorkCapacityError,
} from "./durable-space-ledger.ts";
export {
  transportTestUid,
} from "./transport-test-fixture.ts";
export {
  ASK_UID,
  CLIENT_UID,
  HOST_UID,
  NOW,
  answerRequest,
  authorityCounts,
  authorityOptions,
  authorizationChange,
  createFixture,
  databasePath,
  digest,
  receipt,
  sequenceBytes,
  timestamp,
  DEFAULT_WORK_STORAGE_LIMITS,
} from "./durable-autonomy-approval-helpers.ts";
