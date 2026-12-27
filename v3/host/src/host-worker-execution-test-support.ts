/**
 * Re-export barrel: host-worker-execution-test-support.ts split by domain.
 * Every declaration is re-exported so consumer imports are unchanged.
 */

export {
  CompletionRaceRelay,
  ConcurrentInterruptRelay,
  InvalidRecoveryForceRelay,
  InvalidRelay,
  ManualDeadlineScheduler,
  NOW,
  RecoveryForceRelay,
  SIGNING_DOMAIN,
  ScriptedRelay,
  TEST_INSTALLED_CODEX_SEAL,
  TEST_INSTALLED_CODEX_SEAL_SHA256,
  cleanupCoordinatorTestDirectories,
  codexFixtureProcessCount,
  concat,
  createError,
  databasePath,
  deferred,
  directories,
  ed25519PublicKey,
  equalTestBytes,
  exchangeRequest,
  fourthMaterializedContext,
  keyPair,
  laterMaterializedContext,
  materializedContext,
  openPrepared,
  prepare,
  projection,
  requireCompletedResult,
  secondMaterializedContext,
  session,
  sha256,
  thirdMaterializedContext,
  timestamp,
  type Deferred,
  waitForCondition,
} from "./x-host-worker-execution-test-support-group0.ts";
export {
  ControlledAgentTurnAskRelay,
  InProcessWorkerRelay,
  appendFourthAgentDispatch,
  appendLaterAgentDispatch,
  appendSecondAgentDispatch,
  appendThirdAgentDispatch,
  drainMicrotasks,
  fourthTurnLease,
  retargetTurnLease,
  secondTurnLease,
  signedLease,
  signedRecoveryLease,
  signedUsageLease,
  thirdTurnLease,
} from "./x-host-worker-execution-test-support-group1.ts";

export {
  create,
  fromBinary,
  type MessageShape,
} from "@bufbuild/protobuf";
export {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
export {
  afterEach,
  describe,
  expect,
  test,
} from "bun:test";
export {
  createHash,
  generateKeyPairSync,
  sign,
} from "node:crypto";
export {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
export {
  tmpdir,
} from "node:os";
export {
  join,
} from "node:path";
export {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
export {
  RevokeAutonomySessionResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
export {
  AskExpiryBehavior,
  AskKind,
  AskOptionSchema,
  AskState,
  AutonomySessionSchema,
  AutonomyState,
  ContentPartSchema,
  DispatchCreatedSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchTargetSchema,
  ExecutionProfile,
  SpaceLedgerEventSchema,
  TextPartSchema,
  ThreadSchema,
  ThreadStatus,
  TurnPartAddedSchema,
  TurnPartDeltaSchema,
  TurnSchema,
  TurnStatus,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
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
  ExecutionObligationsSchema,
  HarnessFailureDetailSchema,
  MaterializedContentPartSchema,
  MaterializedExecutionContextSchema,
  MaterializedTurnSchema,
  type ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
export {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
export {
  PublicSigningKeySchema,
  SigningAlgorithm,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  ReportUsageResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
export {
  AcknowledgeAgentTurnAskResolutionRequestSchema,
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  AgentTurnAskIntentSchema,
  AgentTurnHeartbeatSchema,
  AgentTurnProgressSchema,
  CompleteExecutionLeaseRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  ExecutionInterruptionCleanupDisposition,
  ExecutionLeaseInterruptionSchema,
  RequestAgentTurnAskRequestSchema,
  RevokeExecutionLeaseRequestSchema,
  WorkerLeaseExchangeRequestSchema,
  WorkerLeaseExchangeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
export {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
export {
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/codex-provider-profile.ts";
export {
  encodeInstalledCodexSeal,
  installedCodexSealSha256,
} from "../../shared/ts/installed-codex-seal.ts";
export {
  isolatedCodexEnvironment,
} from "../../worker/src/codex-app-server-adapter.ts";
export {
  createPersistentCodexFixtureHarness,
  createRestrictedCodexHarness,
  PERSISTENT_CODEX_FIXTURE_EXECUTABLE_REF,
  processArgumentVectorSha256,
  RESTRICTED_CODEX_FIXTURE_EXECUTABLE_REF,
} from "../../worker/src/codex-app-server-harness.ts";
export {
  ProductionWorkerRuntime,
  type HarnessRunner,
} from "../../worker/src/production-runtime.ts";
export {
  DurableSpaceLedgerRepository,
  type DurableAutonomySessionEndResult,
} from "./durable-space-ledger.ts";
export {
  createAgentTurnAskRuntime,
  HostWorkerExecutionCoordinator,
  WorkerLaunchProfile,
  type HostWorkerCompletedResult,
  type HostWorkerDeadlineScheduler,
  type HostWorkerExecutionResult,
  type WorkerRelay,
} from "./host-worker-execution-coordinator.ts";
export {
  NativeHostWorkerRelay,
} from "./native-host-worker-relay.ts";
export {
  encodeNativeWorkerAbsenceProof,
} from "./native-worker-absence.ts";
