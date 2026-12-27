/**
 * Re-export barrel: durable-execution-lease-test-helpers.ts split by domain.
 * Every declaration is re-exported so consumer imports are unchanged.
 */

export {
  AUTONOMY_CLIENT_UID,
  AUTONOMY_HOST_UID,
  AUTONOMY_SESSION_UID,
  autonomyAuthorityFixture,
  autonomyRepositoryOptions,
  createDurableAutonomyAuthority,
  prepareAutonomyRecoverySuccessor,
} from "./x-durable-execution-lease-test-helpers-group0.ts";
export {
  AUTONOMY_ASK_UID,
  AUTONOMY_GRANT_UID,
  GRANT_ACTOR_PARTICIPANT_UID,
  GRANT_ACTOR_PRINCIPAL_UID,
  NOW,
  activateGrantRevocationActor,
  admitGrantRevocationActor,
  agentTurnAskRequest,
  bindProviderTurn,
  completion,
  consume,
  deferred,
  directories,
  generationTeardownProof,
  grantRevocationRepositoryOptions,
  harnessFailureCompletion,
  lease,
  materializedContext,
  nativeAbsenceRelay,
  open,
  preEffectFailureCompletion,
  prepare,
  pricedUsageLease,
  pricingCatalog,
  recoverySuccessor,
  recoverySuccessorEvidenceRegistry,
  revoke,
  session,
  ts,
  type Deferred,
  usageLease,
  usageReport,
} from "./x-durable-execution-lease-test-helpers-group1.ts";

export {
  afterEach,
} from "bun:test";
export {
  Database,
} from "bun:sqlite";
export {
  clone,
  create,
  fromBinary,
  toBinary,
} from "@bufbuild/protobuf";
export {
  AnySchema,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
export {
  createHash,
} from "node:crypto";
export {
  mkdtempSync,
  rmSync,
} from "node:fs";
export {
  tmpdir,
} from "node:os";
export {
  join,
} from "node:path";
export {
  AnswerCommitMode,
  ApprovalDetailSchema,
  AskAnswerSchema,
  AskExpirySchema,
  AskExpiryBehavior,
  AskKind,
  AskOptionSchema,
  AskRaisedEventSchema,
  AskSchema,
  AskState,
  AutonomyAnswerDetailSchema,
  AutonomyApprovalSchema,
  AutonomyApprovalVariantSchema,
  AutonomyEnvelopeSchema,
  AutonomyMode,
  AutonomySessionSchema,
  AutonomyState,
  CapabilityAllowanceSchema,
  ContentPartSchema,
  DispatchCreatedSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchTargetSchema,
  ExecutionProfile,
  GrantDecision,
  GrantLevel,
  GrantSchema,
  GrantScopeSchema,
  MonetaryAmountSchema,
  SecurityProfileSchema,
  SpaceLedgerEventSchema,
  TextPartSchema,
  ThreadSchema,
  ThreadStatus,
  TurnSchema,
  TurnStatus,
  TurnUsageSchema,
  TurnPartAddedSchema,
  UserPresenceAssertionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
export {
  RevokeAutonomySessionRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
export {
  CreateGrantRequestSchema,
  RevokeGrantRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
export {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  AgentSessionState,
  AgentTurnCompletionSchema,
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  ExecutionNetworkMode,
  ExecutionNetworkPolicySchema,
  ExecutionObligationsSchema,
  HarnessFailureDetailSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
  ResourceAuthoritySchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
export {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
export {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
export {
  PrincipalKind,
  PrincipalSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  AcknowledgeAgentTurnAskResolutionRequestSchema,
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  AgentTurnAskIntentSchema,
  AgentTurnHeartbeatSchema,
  AgentTurnProgressSchema,
  AgentTurnProviderBindingSchema,
  AgentTurnProviderSessionDisposition,
  AgentTurnProviderTerminalOutcome,
  AgentTurnProviderTerminalSource,
  BindAgentSessionProviderRequestSchema,
  BindAgentTurnProviderRequestSchema,
  CompleteExecutionLeaseRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  ExecutionInterruptionCleanupDisposition,
  ReportAgentTurnProgressRequestSchema,
  RequestAgentTurnAskRequestSchema,
  RecordAgentTurnProviderTerminalRequestSchema,
  RecordAgentTurnProviderUsageRequestSchema,
  RevokeExecutionLeaseRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
export {
  ReportUsageRequestSchema,
  ReportUsageResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
export {
  UsageAccountingSource,
  UsageQueryScopeSchema,
  UsageTotalsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
export {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
export {
  AgentTurnExecutionLeaseRaceError,
  DurableSpaceLedgerRepository,
  MAXIMUM_WORKER_BODY_BYTES,
} from "./durable-space-ledger.ts";
export {
  ProviderTerminalEvidenceValidatorRegistry,
  verifyProviderTerminalEvidence,
} from "./provider-terminal-evidence.ts";
export {
  ProviderUsageEvidenceValidatorRegistry,
} from "./provider-usage-evidence.ts";
export {
  HostProviderUsageReconciliationService,
} from "./provider-usage-reconciliation-service.ts";
export {
  createNativeWorkerAbsenceReceipt,
  encodeNativeWorkerAbsenceProof,
  validateNativeWorkerAbsenceProof,
} from "./native-worker-absence.ts";
export {
  NativeHostWorkerRelay,
  type VerifiedRecoverySuccessorTeardown,
  type VerifiedNativeWorkerAbsence,
} from "./native-host-worker-relay.ts";
export {
  HostWorkerExecutionCoordinator,
  type HostWorkerDeadlineScheduler,
} from "./host-worker-execution-coordinator.ts";
export {
  HostUsagePricingCatalog,
} from "./host-usage-pricing.ts";
export {
  canonicalRecoverySuccessorCancellationRequest,
} from "./recovery-successor-cleanup-proof.ts";
export {
  type AutonomyLeaseAuthorityResolver,
} from "./autonomy-lease-authority.ts";
export {
  autonomyApprovalSubjectSha256,
} from "./autonomy-approval.ts";
export {
  transportTestUid,
} from "./transport-test-fixture.ts";
export {
  principalAuthorizationChangeDigestSha256,
} from "./principal-authorization-feed.ts";
