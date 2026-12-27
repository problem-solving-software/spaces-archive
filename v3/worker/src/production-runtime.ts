/**
 * Re-export barrel: production-runtime.ts split by domain.
 * Every declaration is re-exported so consumer imports are unchanged.
 */

export {
  ProductionWorkerRuntime,
  WorkerRuntimeError,
  type WorkerLeaseChannel,
  type WorkerRuntimeOptions,
} from "./x-production-runtime-work.ts";
export {
  ACCEPTANCE_CRASH_MEDIA_TYPE,
  ACCEPTANCE_CRASH_VALUE,
  ACCEPTANCE_CRASH_VALUE_SHA256,
  ACCEPTANCE_FORCE_CLEANUP_OPTION_REF,
  ACCEPTANCE_RESUME_OPTION_REF,
  ACCEPTANCE_RESUME_PROVIDER_REF,
  DEFAULT_MAX_FRAME_BYTES,
  DEFAULT_MAX_OUTPUT_BYTES,
  FINAL_ASK_STATES,
  LEASE_SIGNATURE_DOMAIN,
  SHA256_BYTES,
  activeExecution,
  allowedEnvironment,
  applyAcknowledgedProgress,
  concat,
  decodeCanonical,
  deterministicHarness,
  equalBytes,
  hex,
  isFinalAskOutcome,
  isOrderedInstant,
  isTypedUid,
  isValidInstant,
  optionalEqualBytes,
  positiveBound,
  publicPreEffectError,
  readHostExchangeResponse,
  requestsAcceptanceForceCleanup,
  requestsAcceptanceResume,
  requireDigest,
  requireNonEmpty,
  requireOperationLive,
  requirePrefixed,
  sameAgentSessionIdentity,
  sameCanonicalLease,
  sameOptionalError,
  sha256,
  successfulCompletion,
  timestampMilliseconds,
  turnUsageAcknowledgesProviderTokens,
  turnUsageComponentwiseAtLeast,
  turnUsageHasNonzeroValue,
  type ActiveExecution,
  type HarnessContext,
  type HarnessResult,
  type HarnessRunner,
  type InterruptionCleanupHandler,
  unconfiguredHarness,
  validInterruptionReason,
  validateMaterializedSelection,
  validateNativeLaunchProfile,
  validateProviderSessionShape,
} from "./x-production-runtime-group1.ts";

export {
  clone,
  create,
  equals,
  fromBinary,
  type DescMessage,
  type MessageShape,
} from "@bufbuild/protobuf";
export {
  createHash,
} from "node:crypto";
export {
  type Timestamp,
} from "@bufbuild/protobuf/wkt";
export {
  AnswerCommitMode,
  AskResolutionSchema,
  AskState,
  ContentPartSchema,
  TextPartSchema,
  TurnPartAddedSchema,
  TurnPartDeltaSchema,
  TurnStatus,
  TurnUsageSchema,
  type AskResolution,
  type TurnUsage,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  AgentProviderSessionPersistence,
  AgentSessionState,
  AgentTurnCompletionSchema,
  ContextManifestSchema,
  ExecutionAuthoritySchema,
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  MaterializedExecutionContextSchema,
  type AgentSession,
  type ExecutionLease,
  type MaterializedExecutionContext,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
export {
  AcknowledgeAgentTurnAskResolutionRequestSchema,
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  AcknowledgeExecutionLeaseInterruptionResponseSchema,
  AgentTurnProgressSchema,
  BindAgentSessionProviderRequestSchema,
  BindAgentTurnProviderRequestSchema,
  CompleteExecutionLeaseRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  ExecutionInterruptionCleanupDisposition,
  ExecutionLeaseInterruptionSchema,
  ReportAgentTurnProgressRequestSchema,
  RequestAgentTurnAskRequestSchema,
  type AgentTurnAskIntent,
  type AgentTurnProgress,
  type AgentTurnProviderBinding,
  type CompleteExecutionLeaseRequest,
  type ExecutionLeaseInterruption,
  type RequestAgentTurnAskResponse,
  WorkerLeaseExchangeRequestSchema,
  WorkerLeaseExchangeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
export {
  ReportUsageRequestSchema,
  type ReportUsageResponse,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
export {
  UsageAccountingSource,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
export {
  type PublicSigningKey,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  verifySessionAuthSignature,
} from "../../sdk/ts/src/session-auth.ts";
export {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
export {
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/codex-provider-profile.ts";
export {
  isPreEffectHarnessFailure,
  type PreEffectHarnessFailure,
} from "./pre-effect-harness-failure.ts";
export {
  HarnessExecutionFailure,
  isHarnessExecutionFailure,
} from "./harness-execution-failure.ts";
export {
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
export {
  ProductionBridgeDeliveryWorker,
  type BridgeWorkerPolicy,
} from "./bridge-delivery-worker.ts";
export {
  ProductionWorkEffectWorker,
  type WorkEffectWorkerPolicy,
} from "./work-effect-worker.ts";
