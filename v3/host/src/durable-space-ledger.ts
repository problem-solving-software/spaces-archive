import { validateDispatchLeaseTarget } from "./dispatch-lease-target.ts";
import { authorizeGrantRevocationInsideTransaction, HarnessPermissionManagementDenied } from "./durable-grant-revocation-authorization.ts";
import { HARNESS_PERMISSION_REVOKE_METHOD, requireHarnessPermissionOwnerInsideTransaction, isHarnessExecutionGrant, requireHarnessRevokeTargetInsideTransaction } from "./harness-permission-guards.ts";
import { harnessPermissionOperations } from "./harness-permission-operations.ts";
import {
  Database,
} from "bun:sqlite";
import { DurableLedgerPublication } from "./durable-ledger-publication.ts";
import {
  clone,
  create,
  equals,
  fromBinary,
  toBinary,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  anyPack,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  createHash,
} from "node:crypto";
import type { InstalledProviderSeal } from "../../shared/ts/installed-provider-seal.ts";
import type {
  Ask,
  AutonomyApprovalVariant,
  Dispatch,
  Grant,
  ReadCursor,
  Thread,
  Turn,
  SecurityProfile,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  CreateThreadResponse,
  CreateDispatchResponse,
  RegenerateTurnResponse,
  TurnView,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  CreateThreadResponseSchema,
  CreateDispatchResponseSchema,
  RegenerateTurnResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import type {
  BeginPttResponse,
  CommitPttResponse,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import {
  CommitPttResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import type {
  VoiceCall,
  VoiceRouteConfirmation,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import {
  VoiceCallSchema,
  VoiceCallState,
  VoiceCaptureProvenanceSchema,
  VoiceRouteConfirmationSchema,
  VoiceRouteSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import {
  AnnotationKind,
  AnnotationChangedSchema,
  AnnotationSchema,
  AnswerCommitMode,
  AskKind,
  AskAnswerSchema,
  AskExpirySchema,
  AskOptionSchema,
  AskExpiryBehavior,
  AskCancellationSchema,
  AskRaisedEventSchema,
  AskResolutionSchema,
  AskResolvedEventSchema,
  AskSchema,
  AskState,
  AutonomyApprovalVariantSchema,
  AutonomyActivityKind,
  AutonomyResolutionDetailSchema,
  type AutonomySession,
  AutonomySessionSchema,
  AutonomySessionEndedSchema,
  AutonomyState,
  BudgetDetailSchema,
  BudgetExceededSchema,
  BudgetResolutionDetailSchema,
  ContentPartSchema,
  DispatchStatus,
  DispatchStatusChangedSchema,
  DispatchTargetSchema,
  DispatchUsageCapsSchema,
  DispatchSchema,
  EvaluateGrantRequestSchema,
  EvaluateGrantResponseSchema,
  EvaluateGrantResponse_DenyCause,
  ExtensionDetailSchema,
  GrantApprovalSchema,
  GrantAuditEventSchema,
  GrantDenialSchema,
  GrantExpiredSchema,
  GrantRevokedSchema,
  GrantDecision,
  GrantLevel,
  GrantSchema,
  MonetaryAmountSchema,
  PromptResolvedSchema,
  ReadCursorSchema,
  SpaceLedgerEventSchema,
  ThreadCreatedSchema,
  ThreadSchema,
  ThreadStatus,
  ThreadUpdatedSchema,
  TurnSchema,
  TurnStatus,
  TurnCancelledSchema,
  TurnCompletedSchema,
  TurnFailedSchema,
  TurnRejectedSchema,
  TurnPartAddedSchema,
  TurnStartedSchema,
  UsageCapsSchema,
  TargetUsageCapsSchema,
  TurnUsageSchema,
  UserPresenceAssertionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  CreateGrantRequest,
  RevokeGrantRequest,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import {
  CreateGrantRequestSchema,
  CreateGrantResponseSchema,
  RevokeGrantRequestSchema,
  RevokeGrantResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import type {
  AnswerAskRequest,
  AnswerAskResponse,
  CancelAskRequest,
  CancelAskResponse,
  RaiseAskRequest,
  RaiseAskResponse,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
  CancelAskRequestSchema,
  CancelAskResponseSchema,
  RaiseAskRequestSchema,
  RaiseAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import type {
  RevokeAutonomySessionRequest,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
import {
  RevokeAutonomySessionRequestSchema,
  RevokeAutonomySessionResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
import type {
  AgentSession,
  ExecutionLease,
  MaterializedExecutionContext,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  AgentSessionState,
  AgentTurnCompletionSchema,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  HarnessFailureDetailSchema,
  MaterializedExecutionContextSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  AgentTurnProviderBinding,
  AgentTurnProviderTerminalReceipt,
  BindAgentSessionProviderRequest,
  BindAgentSessionProviderResponse,
  BindAgentTurnProviderRequest,
  BindAgentTurnProviderResponse,
  CompleteExecutionLeaseRequest,
  CompleteExecutionLeaseResponse,
  ConsumeExecutionLeaseRequest,
  ConsumeExecutionLeaseResponse,
  ExecutionLeaseInterruption,
  AcknowledgeAgentTurnAskResolutionRequest,
  ReportAgentTurnProgressRequest,
  ReportAgentTurnProgressResponse,
  RecordAgentTurnProviderUsageResponse,
  RecordAgentTurnProviderTerminalResponse,
  RevokeExecutionLeaseRequest,
  AcknowledgeExecutionLeaseInterruptionRequest,
  AcknowledgeExecutionLeaseInterruptionResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  AcknowledgeExecutionLeaseInterruptionResponseSchema,
  AcknowledgeAgentTurnAskResolutionRequestSchema,
  AcknowledgeAgentTurnAskResolutionResponseSchema,
  AgentTurnProviderBindingSchema,
  BindAgentSessionProviderRequestSchema,
  BindAgentSessionProviderResponseSchema,
  CompleteExecutionLeaseRequestSchema,
  CompleteExecutionLeaseResponseSchema,
  ConsumeExecutionLeaseRequestSchema,
  ConsumeExecutionLeaseResponseSchema,
  ExecutionLeaseInterruptionSchema,
  ExecutionInterruptionCleanupDisposition,
  PreparedAgentTurnAskResolutionSchema,
  RequestAgentTurnAskRequestSchema,
  RequestAgentTurnAskResponseSchema,
  ReportAgentTurnProgressRequestSchema,
  ReportAgentTurnProgressResponseSchema,
  RecordAgentTurnProviderUsageRequestSchema,
  RecordAgentTurnProviderUsageResponseSchema,
  RevokeExecutionLeaseRequestSchema,
  RevokeExecutionLeaseResponseSchema,
  WorkerLeaseExchangeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type {
  Error as ProtocolError,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type {
  Participant,
  Space,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type {
  DeleteSpaceResponse,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import type {
  Artifact,
  MemoryEntry,
  Transfer,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  ArtifactArchivedSchema,
  ArtifactContentEvictedSchema,
  ArtifactSchema,
  ArtifactVersionSchema,
  MemoryEntryArchived_ArchiveReason,
  MemoryEntryArchivedSchema,
  MemoryEntrySchema,
  MemoryEventSchema,
  TransferDirection,
  TransferSchema,
  TransferState,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  ArchiveArtifactResponseSchema,
  ArchiveMemoryEntryResponseSchema,
  CommitTransferResponseSchema,
  CreateArtifactResponseSchema,
  WriteMemoryEntryResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
import {
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import type {
  ArchiveBudgetRequest,
  ArchiveBudgetResponse,
  BudgetDraft,
  CreateBudgetRequest,
  CreateBudgetResponse,
  PreflightBudgetRequest,
  PreflightBudgetResponse,
  UpdateBudgetRequest,
  UpdateBudgetResponse,
  ReportUsageRequest,
  ReportUsageResponse,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  DispatchAggregateUsageCapExceededSchema,
  UpdateBudgetRequestSchema,
  UpdateBudgetResponseSchema,
  ReportUsageRequestSchema,
  ReportUsageResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BudgetSchema,
  BudgetScopeSchema,
  BudgetState,
  UsageAccountingSource,
  UsageAttributionRevisionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  Budget,
  BudgetView,
  UsageAttributionRevision,
  UsageTotals,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  Schedule,
  WorkAttempt,
  WorkItem,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  BoardEventSchema,
  WorkAttemptCreatedSchema,
  WorkAttemptSchema,
  WorkAttemptState,
  WorkAttemptTrigger,
  WorkEventActorSchema,
  WorkItemSchema,
  WorkItemState,
  WorkItemUpdatedSchema,
  WorkMode,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import type {
  CreateWorkItemRequest,
  UpdateWorkItemRequest,
  PauseWorkItemRequest,
  PauseWorkItemResponse,
  ResumeWorkItemRequest,
  ResumeWorkItemResponse,
  CancelWorkItemRequest,
  CancelWorkItemResponse,
  StartWorkItemRequest,
  WorkEffectInvocation,
  ReportWorkEffectResultRequest,
  ReportWorkEffectResultResponse,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  StartWorkItemRequestSchema,
  StartWorkItemResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  materializeVerifiedBundleImportPlanSources,
  type VerifiedBundleImportPlan,
} from "../../shared/ts/bundle-container.ts";
import {
  evaluateGrant,
} from "./grant-evaluator.ts";
import { evaluateCurrentGrantSnapshot, lg3EvaluateGrantAdmission, lg3EvaluateGrantDryRun } from "./durable-grant-evaluation.ts";
import { materializeExpiredGrantAuthorityInsideTransaction } from "./durable-grant-expiry-materialization.ts";
import { getGrantEnforced, type GrantManagementReadEffects } from "./durable-grant-management-read.ts";
import { listGrantsEnforced } from "./durable-grant-management-list.ts";
import {
  autonomySessionAt,
  findAutonomySession,
  findAutonomySessionAuthorizationScope,
  getAutonomySessionEnforced,
  listAutonomySessionPage,
  listAutonomySessionsEnforced,
} from "./durable-autonomy-read.ts";
import {
  authorizeHostwideGrantManagementRead,
} from "./durable-hostwide-grant-management-authorization.ts";
import { listGrantAuditEnforced } from "./durable-grant-management-audit.ts";
import { createGrantEnforced } from "./durable-grant-creation-enforcement.ts";
import {
  completeIntelligenceAgentTurn,
  cancelUnleasedQueuedAgentTurn as cancelUnleasedQueuedAgentTurnImpl,
  failIntelligenceAgentTurn,
  failStaleIntelligenceAgentTurnsOnRestart,
  startIntelligenceAgentTurn,
  type DurableIntelligenceTurnCompletion,
  type DurableIntelligenceTurnStart,
  type IntelligenceTurnEffects,
  type IntelligenceTurnRestartReconciliation,
} from "./durable-intelligence-turn.ts";
import type { AccountingCapSuspensionInput } from "./dlctx-accounting-cap-suspension.ts";
import {
  type PrincipalAuthorizationChange,
  type PrincipalAuthorizationHead,
} from "./principal-authorization-feed.ts";
import {
  type BundleStagingStore,
} from "./bundle-staging.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  canonicalVoiceRouteConfirmation,
  voiceRouteConfirmationStruct,
} from "../../shared/ts/voice-identity.ts";
import type { VerifiedProviderTerminalEvidence } from "./provider-terminal-evidence.ts";
import type {
  VerifiedProviderUsageEvidence,
} from "./provider-usage-evidence.ts";
import {
  validateNativeWorkerAbsenceProof,
  type NativeWorkerAbsenceReceipt,
  type RecordNativeWorkerAbsenceInput,
} from "./native-worker-absence.ts";
import {
  requireVerifiedNativeWorkerAbsence,
  type VerifiedRecoverySuccessorTeardown,
  type VerifiedWorkerGenerationTeardown,
  type VerifiedNativeWorkerAbsence,
} from "./native-host-worker-relay.ts";
import {
  type RecoverySuccessorCancellationRequestFields,
  type RecoverySuccessorCleanupProof,
} from "./recovery-successor-cleanup-proof.ts";

import {
  intersectHostUsageCaps,
} from "./host-budget-policy.ts";
import {
  type VerifiedAutonomyLeaseAuthority,
} from "./autonomy-lease-authority.ts";
import {
  autonomyApprovalSubjectSha256,
  type VerifiedAutonomyApprovalReceipt,
} from "./autonomy-approval.ts";
import {
  grantApprovalSubjectSha256,
  type VerifiedGrantApprovalReceipt,
} from "./grant-approval.ts";
import {
  HostUsagePricingCatalog,
} from "./host-usage-pricing.ts";
import { DurableSpaceLedgerIntelligenceDelivery } from "./durable-space-ledger-intelligence-delivery.ts";
import { DurableLedgerRuntime } from "./durable-ledger-runtime.ts";
import { openDurableLedgerRuntime, type DurableLedgerOpenOptions } from "./durable-ledger-boot.ts";
import {
  issueWorkEffectExecutionLease as issueWorkEffectExecutionLeaseImpl,
  recordWorkEffectExecutionFailure as recordWorkEffectExecutionFailureImpl,
  reportWorkEffectResult as reportWorkEffectResultImpl,
  type DurableWorkEffectLeaseContext,
} from "./durable-work-effect-leases.ts";
import {
  evaluateDueWorkSchedules as evaluateDueWorkSchedulesImpl,
} from "./durable-work-schedules.ts";
import {
  bindPendingWorkAttemptDispatchIdempotent as bindPendingWorkAttemptDispatchIdempotentImpl,
} from "./durable-work-dispatch-binding.ts";
import {
  createWorkItemFoundationIdempotent as createWorkItemFoundationIdempotentImpl,
  updateWorkItemFoundationIdempotent as updateWorkItemFoundationIdempotentImpl,
} from "./durable-work-foundation.ts";
import {
  controlManualWorkItemFoundationIdempotent as controlManualWorkItemFoundationIdempotentImpl,
} from "./durable-work-foundation-control.ts";
export const SCHEMA_VERSION = 87;
const VOICE_CANCELLATION_REASONS = new Set([
  "user_cancelled",
  "permission_revoked",
  "route_lost",
  "transcription_failed",
  "routing_expired",
  "client_revoked",
  "raw_audio_expired",
  "call_cancelled",
  "client_suspended",
]);
export const UINT64_CARDINALITY = 1n << 64n;
export const AGENT_TURN_ASK_SOURCE_PUBLIC_ANSWER = 1;
export const AGENT_TURN_ASK_SOURCE_TIMEOUT = 2;
export const AGENT_TURN_ASK_SOURCE_LEGACY = 3;
const AGENT_TURN_ASK_SOURCE_INTERNAL = 4;
const AGENT_TURN_ASK_SESSION_LOSS_NONRESUMABLE = 1;
export const AGENT_TURN_ASK_SESSION_LOSS_RESUMABLE = 2;
export const MAXIMUM_GRANT_PAGE_SIZE = 1_000;
export const MAXIMUM_AUTONOMY_SESSION_PAGE_SIZE = MAXIMUM_GRANT_PAGE_SIZE;
export const MAXIMUM_WORK_PAGE_SIZE = 1_000;
export const MAXIMUM_WORKER_BODY_BYTES = 1024 * 1024;
export const MAXIMUM_INTERRUPTION_GRACE_NANOSECONDS = 5_000_000_000n;
export const MAX_UINT64 = (1n << 64n) - 1n;
export const MAX_INT64 = (1n << 63n) - 1n;
export const MAX_ASSIGNABLE_SEQUENCE = (1n << 64n) - 2n;
export const ZERO_SEQUENCE = encodeSequence(0n);
export const UTF8_ENCODER = new TextEncoder();
export const CREATE_GRANT_METHOD = "spaces.v1.GrantService/CreateGrant";
const REVOKE_GRANT_METHOD = "spaces.v1.GrantService/RevokeGrant";
export const WORK_IMMUTABLE_TRIGGER_SQL = new Map([
  [
    "work_dispatch_bindings_delete",
    "CREATE TRIGGER work_dispatch_bindings_delete BEFORE DELETE ON work_dispatch_bindings BEGIN SELECT RAISE(ABORT, 'Work Dispatch binding is append-only'); END",
  ],
  [
    "work_dispatch_bindings_update",
    "CREATE TRIGGER work_dispatch_bindings_update BEFORE UPDATE ON work_dispatch_bindings BEGIN SELECT RAISE(ABORT, 'Work Dispatch binding is immutable'); END",
  ],
  [
    "work_dispatch_cancellation_intents_delete",
    "CREATE TRIGGER work_dispatch_cancellation_intents_delete BEFORE DELETE ON work_dispatch_cancellation_intents BEGIN SELECT RAISE(ABORT, 'Work Dispatch cancellation intent is append-only'); END",
  ],
  [
    "work_dispatch_cancellation_intents_update",
    "CREATE TRIGGER work_dispatch_cancellation_intents_update BEFORE UPDATE ON work_dispatch_cancellation_intents BEGIN SELECT RAISE(ABORT, 'Work Dispatch cancellation intent is immutable'); END",
  ],
  [
    "work_dispatch_terminal_bindings_delete",
    "CREATE TRIGGER work_dispatch_terminal_bindings_delete BEFORE DELETE ON work_dispatch_terminal_bindings BEGIN SELECT RAISE(ABORT, 'Work Dispatch terminal binding is append-only'); END",
  ],
  [
    "work_dispatch_terminal_bindings_update",
    "CREATE TRIGGER work_dispatch_terminal_bindings_update BEFORE UPDATE ON work_dispatch_terminal_bindings BEGIN SELECT RAISE(ABORT, 'Work Dispatch terminal binding is immutable'); END",
  ],
  [
    "work_dispatch_state_floors_delete",
    "CREATE TRIGGER work_dispatch_state_floors_delete BEFORE DELETE ON work_dispatch_state_floors BEGIN SELECT RAISE(ABORT, 'Work Dispatch state floor is append-only'); END",
  ],
  [
    "work_dispatch_state_floors_update",
    "CREATE TRIGGER work_dispatch_state_floors_update BEFORE UPDATE ON work_dispatch_state_floors BEGIN SELECT RAISE(ABORT, 'Work Dispatch state floor is immutable'); END",
  ],
  [
    "work_dispatch_state_transitions_delete",
    "CREATE TRIGGER work_dispatch_state_transitions_delete BEFORE DELETE ON work_dispatch_state_transitions BEGIN SELECT RAISE(ABORT, 'Work Dispatch state transition is append-only'); END",
  ],
  [
    "work_dispatch_state_transitions_update",
    "CREATE TRIGGER work_dispatch_state_transitions_update BEFORE UPDATE ON work_dispatch_state_transitions BEGIN SELECT RAISE(ABORT, 'Work Dispatch state transition is immutable'); END",
  ],
]);
export const BUDGET_SCHEMA_V28_SHA256 = createHash("sha256")
  .update("spaces.host-budget-schema.v28:2026-07-18")
  .digest();
export const DISPATCH_AGGREGATE_SCHEMA_V29_SHA256 = createHash("sha256")
  .update("spaces.dispatch-aggregate-schema.v29:2026-07-18")
  .digest();
export const BUDGET_SNAPSHOT_SCHEMA_V30_SHA256 = createHash("sha256")
  .update("spaces.budget-snapshot-schema.v30:2026-07-18")
  .digest();
export const BUDGET_SNAPSHOT_SCHEMA_V31_SHA256 = createHash("sha256")
  .update("spaces.budget-snapshot-schema.v31:2026-07-18")
  .digest();
export const BUDGET_REPLAN_POLICY_V31_SHA256 = createHash("sha256")
  .update("spaces.budget-replan-policy.v31:oldest-admission-first")
  .digest();
export const BUDGET_REPLAN_POLICY_V34_SHA256 = createHash("sha256")
  .update("spaces.budget-replan-policy.v34:rolling-global-cutoff-fifo")
  .digest();
export const BUDGET_REPLAN_POLICY_V36_SHA256 = createHash("sha256")
  .update("spaces.budget-replan-policy.v36:base-first-override-preserving")
  .digest();
export const BUDGET_THRESHOLD_SCHEMA_V34_SHA256 = createHash("sha256")
  .update("spaces.budget-threshold-schema.v34:occurrence-window")
  .digest();
export const BUDGET_BINDING_LIFECYCLE_SCHEMA_V35_SHA256 = createHash("sha256")
  .update("spaces.budget-binding-lifecycle-schema.v35:created-change-seq")
  .digest();
export const BUDGET_OVERRIDE_SCHEMA_V36_SHA256 = createHash("sha256")
  .update("spaces.budget-override-schema.v36:split-funding-and-expiry")
  .digest();
export const MAXIMUM_BUDGET_PAGE_SIZE = 1_000;
export const MAXIMUM_ASK_PAGE_SIZE = 1_000;
export const DEFAULT_WORK_STORAGE_LIMITS: WorkStorageLimits = Object.freeze({
  maxPageSize: MAXIMUM_WORK_PAGE_SIZE,
  maxWorkItemsPerSpace: 10_000,
  maxActiveAttemptsPerSpace: 1_000,
  maxSchedulesPerSpace: 1_000,
  maxCommandTimeoutMilliseconds: 3_600_000,
  maxVerificationCommands: 16,
  maxCommandResultBytes: 65_536,
  maxMissedRunGraceMilliseconds: 604_800_000,
});
export const INTERRUPTION_REVOKED_REASONS = new Set([
  "turn_cancelled",
  "dispatch_cancelled",
  "autonomy_stopped",
  "grant_revoked",
  "approval_client_revoked",
  "budget_cap_decreased",
  "accounting_cap_exceeded",
  "host_shutdown",
]);
export const INTERRUPTION_EXPIRED_REASONS = new Set([
  "lease_expired",
  "wall_time_exceeded",
]);
function mergeGrantExpiryResults(
  ...results: readonly DurableGrantExpiryResult[]
): DurableGrantExpiryResult {
  return {
    grantAuditEnvelopes: results.flatMap(
      (result) => result.grantAuditEnvelopes),
    expiredGrantUids: results.flatMap((result) => result.expiredGrantUids),
    leaseCutoffs: results.flatMap((result) => result.leaseCutoffs),
    recoverySuccessorCutoffs: results.flatMap(
      (result) => result.recoverySuccessorCutoffs),
    pendingGenerationTeardowns: results.flatMap(
      (result) => result.pendingGenerationTeardowns),
  };
}

/**
 * SQLite-backed source of truth for one Host's lossless Space ledgers.
 *
 * Generated protobuf binary is the only stored wire representation. Every materialized mutation,
 * sequence assignment, and EventEnvelope insert is committed by the same SQLite transaction.
 */
export class DurableSpaceLedgerRepository {
  #k!: DurableLedgerRuntime;

  #lg3Value(): lg3Ctx {
    return this.#k.lg3;
  }

  #database!: Database;
  #clock!: () => Date;
  #bundleStaging: BundleStagingStore | undefined;
  #usagePricingCatalog: HostUsagePricingCatalog | undefined;
  #intelligenceDelivery!: DurableSpaceLedgerIntelligenceDelivery;
  #budgetAdmissionRuntimePolicy:
    | BudgetAdmissionRuntimePolicy
    | undefined;
  #autonomyApprovalPolicy:
    | DurableAutonomyApprovalPolicy
    | undefined;
  #autonomyAuthorityUid:
    | ((prefix: "aut" | "grt") => string)
    | undefined;
  #autonomyHostUid: string | undefined;
  #askStorageLimits!: AskStorageLimits;
  #budgetStorageLimits!: BudgetStorageLimits;
  #workStorageLimits!: WorkStorageLimits;
  #boardEventMaxFrameBytes: number | undefined;
  #grantAuditEventMaxFrameBytes: number | undefined;
  #grantEvaluatorAuthority:
    | DurableGrantEvaluatorAuthority
    | undefined;
  #grantEvaluatorAuthorityRevisionSha256:
    | Uint8Array
    | undefined;
  #grantPromptPolicy: DurableGrantPromptPolicy | undefined;
  /** Immutable Host-owned Participants that must be present in every active Space roster. */
  #requiredParticipants!: readonly Participant[];
  #publication!: DurableLedgerPublication;

  constructor(
    path: string,
    clock: () => Date = () => new Date(),
    options: DurableLedgerOpenOptions = {},
  ) {
    const recoveryHooks = {
      runtimeReady: (runtime: DurableLedgerRuntime) => {
        this.#k = runtime;
        this.#database = runtime.database;
        this.#clock = runtime.clock;
        this.#bundleStaging = runtime.bundleStaging;
        this.#usagePricingCatalog = runtime.usagePricingCatalog;
        this.#intelligenceDelivery = runtime.intelligenceDeliveryValue;
        this.#budgetAdmissionRuntimePolicy = runtime.budgetAdmissionRuntimePolicy;
        this.#autonomyApprovalPolicy = runtime.autonomyApprovalPolicy;
        this.#autonomyAuthorityUid = runtime.autonomyAuthorityUid;
        this.#autonomyHostUid = runtime.autonomyHostUid;
        this.#askStorageLimits = runtime.askStorageLimits;
        this.#budgetStorageLimits = runtime.budgetStorageLimits;
        this.#workStorageLimits = runtime.workStorageLimits;
        this.#boardEventMaxFrameBytes = runtime.boardEventMaxFrameBytes;
        this.#grantAuditEventMaxFrameBytes = runtime.grantAuditEventMaxFrameBytes;
        this.#grantEvaluatorAuthority = runtime.grantEvaluatorAuthority;
        this.#grantEvaluatorAuthorityRevisionSha256 = runtime.grantEvaluatorAuthorityRevisionSha256;
        this.#grantPromptPolicy = runtime.grantPromptPolicy;
        this.#requiredParticipants = runtime.requiredParticipants;
        this.#publication = runtime.publication;
      },
      materializeExpiredGrantPrompts: (at: Date) => { this.#materializeExpiredGrantPromptsInsideTransaction(at); },
      validateProviderUsageReconciliation: (turnUid: string, revisionCount: number) => this.#validateProviderUsageReconciliationInsideTransaction(turnUid, revisionCount),
      validateAgentTurnAskBindings: () => this.#validateAgentTurnAskBindingsInsideTransaction(),
      materializeExpiredBudgetAsks: (at: Date) => { this.materializeExpiredBudgetAsks(at); },
      expireVoiceRouteAskIfDue: (askUid: string, at: Date) => this.expireVoiceRouteAskIfDue(askUid, at),
      reconcileBundleStages: (at: Date) => this.#reconcileBundleStages(at),
    };
    openDurableLedgerRuntime(path, clock, options, recoveryHooks);
  }

  get hostGeneration(): bigint { return this.#k.hostGeneration; }

  /** Returns a defensive snapshot of the Host clock used by durable lease transitions. */
  trustedNow(): Date {
    return this.#k.trustedNow();
  }

  principalAuthorizationMirrorHead(): PrincipalAuthorizationHead | undefined {
    return lg3PrincipalAuthorizationMirrorHead(this.#lg3Value());
  }

  invalidatePrincipalAuthorizationReadiness(): void {
    return lg3InvalidatePrincipalAuthorizationReadiness(this.#lg3Value());
  }

  activatePrincipalAuthorizationMirror(sourceHead: PrincipalAuthorizationHead): void {
    return lg3ActivatePrincipalAuthorizationMirror(this.#lg3Value(), sourceHead);
  }

  principalAuthorizationReady(): boolean {
    return lg3PrincipalAuthorizationReady(this.#lg3Value());
  }

  applyPrincipalAuthorizationChanges(changes: readonly PrincipalAuthorizationChange[]): PrincipalAuthorizationHead | undefined {
    return lg3ApplyPrincipalAuthorizationChanges(this.#lg3Value(), changes);
  }

  principalAuthorizationSnapshot(principalUid: string): DurablePrincipalAuthorizationSnapshot {
    return lg3PrincipalAuthorizationSnapshot(this.#lg3Value(), principalUid);
  }

  /** Private, non-wire Grant preflight; performs no ledger or audit writes. */
  evaluateGrantDryRun(request: MessageShape<typeof EvaluateGrantRequestSchema>): MessageShape<typeof EvaluateGrantResponseSchema> { return lg3EvaluateGrantDryRun(this.#lg3Value(), request); }
  evaluateGrantAdmission(request: MessageShape<typeof EvaluateGrantRequestSchema>, actor: { readonly principalUid: string; readonly participantUid: string }): ReturnType<typeof lg3EvaluateGrantAdmission> { return lg3EvaluateGrantAdmission(this.#lg3Value(), request, actor); }

  #requireCurrentPrincipalAuthorizationHeadInsideTransaction(): PrincipalAuthorizationHead {
    return lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction(this.#lg3Value());
  }

  close(): void {
    this.#k.close();
    this.#database.close(false);
  }

  journalMode(): string {
    return lg3JournalMode(this.#lg3Value());
  }

  integrityCheck(): string {
    return lg3IntegrityCheck(this.#lg3Value());
  }

  boardEventMaxFrameBytes(): number | undefined {
    return lg3BoardEventMaxFrameBytes(this.#lg3Value());
  }

  grantAuditEventMaxFrameBytes(): number | undefined {
    return lg3GrantAuditEventMaxFrameBytes(this.#lg3Value());
  }

  maxGrantPageSize(): number {
    return lg3MaxGrantPageSize(this.#lg3Value());
  }

  grantSecurityProfile(): SecurityProfile {
    return lg3GrantSecurityProfile(this.#lg3Value());
  }

  workStorageLimits(): WorkStorageLimits {
    return lg3WorkStorageLimits(this.#lg3Value());
  }

  voiceStorageLimits(): VoiceStorageLimits {
    return lg3VoiceStorageLimits(this.#lg3Value());
  }

  #workEffectLeaseContext(): DurableWorkEffectLeaseContext {
    return {
      database: this.#database,
      clock: this.#clock,
      workStorageLimits: this.#workStorageLimits,
      boardEventMaxFrameBytes: this.#boardEventMaxFrameBytes,
      publishBoardCommit: (spaceUid, envelopes) => {
        this.#publishBoardCommit(spaceUid, envelopes);
      },
    };
  }

  issueWorkEffectExecutionLease(
    lease: ExecutionLease,
    invocation: WorkEffectInvocation): Uint8Array {
    return issueWorkEffectExecutionLeaseImpl(
      this.#workEffectLeaseContext(),
      lease,
      invocation,
    );
  }

  findWorkEffectLease(executionLeaseUid: string): {
    readonly leaseFrame: Uint8Array;
    readonly state: ExecutionLeaseState;
  } | undefined {
    return lg3FindWorkEffectLease(this.#lg3Value(), executionLeaseUid);
  }

  findLiveWorkEffectLeaseForAttempt(workAttemptUid: string): Uint8Array | undefined {
    return lg3FindLiveWorkEffectLeaseForAttempt(this.#lg3Value(), workAttemptUid);
  }

  allocateWorkEffectWorkerGeneration(executionLeaseUid: string): bigint {
    return lg3AllocateWorkEffectWorkerGeneration(this.#lg3Value(), executionLeaseUid);
  }

  consumeWorkEffectExecutionLease(request: ConsumeExecutionLeaseRequest): ConsumeExecutionLeaseResponse {
    return lg3ConsumeWorkEffectExecutionLease(this.#lg3Value(), request);
  }

  reportWorkEffectResult(
    request: ReportWorkEffectResultRequest): ReportWorkEffectResultResponse {
    return reportWorkEffectResultImpl(this.#workEffectLeaseContext(), request);
  }

  recordWorkEffectExecutionFailure(
    executionLeaseUid: string,
    reason: string): WorkAttempt {
    return recordWorkEffectExecutionFailureImpl(
      this.#workEffectLeaseContext(),
      executionLeaseUid,
      reason,
    );
  }

  askStorageLimits(): AskStorageLimits {
    return lg3AskStorageLimits(this.#lg3Value());
  }

  budgetStorageLimits(): BudgetStorageLimits {
    return lg3BudgetStorageLimits(this.#lg3Value());
  }

  budgetAdmissionRuntimeAvailable(): boolean {
    return lg3BudgetAdmissionRuntimeAvailable(this.#lg3Value());
  }

  executionLeaseBudgetValidBefore(turnUid: string, issuedAt: Date): Date | undefined {
    return lg3ExecutionLeaseBudgetValidBefore(this.#lg3Value(), turnUid, issuedAt);
  }

  createBudget(budgetUid: string, request: CreateBudgetRequest, principalUid: string): CreateBudgetResponse {
    return lg3CreateBudget(this.#lg3Value(), budgetUid, request, principalUid);
  }

  updateBudget(
    request: UpdateBudgetRequest,
    principalUid: string,
    options: BudgetUpdateOptions = {}): UpdateBudgetResponse {
    requireTypedUID(request.budgetUid, "bgt", "budget_uid");
    requireUID(principalUid, "principal_uid");
    requireUID(request.idempotencyKey, "idempotency_key");
    if (request.expectedRevisionCount === 0) {
      throw new DurableLedgerInvariantError(
        "expected_revision_count must be positive");
    }
    const draft = requireMessage(request.budget, "UpdateBudgetRequest.budget");
    validateDurableBudgetDraft(draft);
    if (
      options.consumedLeaseSupersessions !== undefined &&
      options.resolveConsumedLeaseSupersession !== undefined
    ) {
      throw new DurableLedgerInvariantError(
        "Budget update cannot combine fixed and resolved consumed controls");
    }
    const consumedControls = new Map<
      string,
      BudgetConsumedLeaseSupersessionControl
    >();
    for (const control of options.consumedLeaseSupersessions ?? []) {
      validateBudgetConsumedLeaseSupersessionControl(control);
      consumedControls.set(control.executionLeaseUid, control);
    }
    if (
      consumedControls.size !==
        (options.consumedLeaseSupersessions?.length ?? 0)
    ) {
      throw new DurableLedgerInvariantError(
        "Budget supersession controls contain duplicate leases");
    }
    const requestBytes = canonicalProtoBytes(UpdateBudgetRequestSchema, request);
    const retiredAskCommits: RetiredAgentTurnAskCommit[] = [];
    const transaction = this.#database.transaction(() => {
      const replay = budgetRequestReplay(this.#database, 
        principalUid,
        UpdateBudgetRequestSchema.typeName,
        request.idempotencyKey,
        requestBytes,
        UpdateBudgetResponseSchema);
      if (replay !== undefined) return replay;
      requireBudgetThresholdCapacity(this.#budgetStorageLimits, draft);
      const current = readBudget(this.#database, request.budgetUid);
      if (
        current.state !== BudgetState.ACTIVE ||
        current.revisionCount !== request.expectedRevisionCount
      ) {
        throw new DurableLedgerInvariantError(
          "Budget revision/state precondition failed");
      }
      this.#validateBudgetScopeTopology(draft);
      if (
        budgetHasCharges(this.#database, request.budgetUid) &&
        !budgetReservationCompatible(current, draft)
      ) {
        throw new DurableLedgerInvariantError(
          "Budget scope, window, or currency cannot change after durable charges");
      }
      if (budgetHasLiveReservations(this.#database, request.budgetUid)) {
        if (!budgetReservationCompatible(current, draft)) {
          throw new DurableLedgerInvariantError(
            "Budget scope, window, or currency cannot change with live reservations");
        }
        if (
          !budgetCapsEqual(current, draft) &&
          !budgetCapsStrictlyDecrease(current, draft)
        ) {
          throw new DurableLedgerInvariantError(
            "live Budget cap changes must be a supported strict token/cost decrease");
        }
      }
      requireBudgetScopeMoveCapacityInsideTransaction(this.#database, this.#budgetStorageLimits, current, draft);
      const now = this.trustedNow();
      const at = timestamp(now);
      const budget = create(BudgetSchema, {
        budgetUid: current.budgetUid,
        displayName: draft.displayName,
        scope: cloneBudgetDraft(draft).scope,
        window: cloneBudgetDraft(draft).window,
        caps: cloneBudgetDraft(draft).caps,
        warningThresholdPercents: [...draft.warningThresholdPercents],
        state: BudgetState.ACTIVE,
        revisionCount: current.revisionCount + 1,
        createdAt: clone(
          TimestampSchema,
          requireMessage(current.createdAt, "Budget.created_at")),
        updatedAt: at,
        createdByPrincipalUid: current.createdByPrincipalUid,
        updatedByPrincipalUid: principalUid,
      });
      const changeSeq = nextBudgetChangeSequenceInsideTransaction(this.#database);
      insertBudgetRevisionInsideTransaction(this.#database, budget, changeSeq);
      if (
        budgetHasLiveReservations(this.#database, request.budgetUid) &&
        !budgetCapsEqual(current, draft)
      ) {
        this.#replanLiveBudgetReservationsInsideTransaction(
          current,
          budget,
          changeSeq,
          at,
          consumedControls,
          options.resolveConsumedLeaseSupersession,
          retiredAskCommits);
      }
      const response = create(UpdateBudgetResponseSchema, {
        budget: budgetViewInsideTransaction(this.#database, budget, now),
      });
      insertBudgetRequestJournalInsideTransaction(this.#database, 
        principalUid,
        UpdateBudgetRequestSchema.typeName,
        request.idempotencyKey,
        requestBytes,
        UpdateBudgetResponseSchema,
        response,
        budget.budgetUid,
        budget.revisionCount,
        changeSeq);
      return response;
    });
    try {
      const response = transaction.immediate();
      this.#publishRetiredAgentTurnAskCommits(retiredAskCommits);
      return response;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  archiveBudget(request: ArchiveBudgetRequest, principalUid: string): ArchiveBudgetResponse {
    return lg3ArchiveBudget(this.#lg3Value(), request, principalUid);
  }

  findBudget(budgetUid: string, at: Date = this.trustedNow()): BudgetView | undefined {
    return lg3FindBudget(this.#lg3Value(), budgetUid, at);
  }

  findBudgetAuthorizedView(budgetUid: string, at: Date = this.trustedNow()): BudgetAuthorizedView | undefined {
    return lg3FindBudgetAuthorizedView(this.#lg3Value(), budgetUid, at);
  }

  findBudgetAuthorizationScope(budgetUid: string): MessageShape<typeof BudgetScopeSchema> | undefined {
    return lg3FindBudgetAuthorizationScope(this.#lg3Value(), budgetUid);
  }

  findBudgetAuthorizationScopeAtRevision(budgetUid: string, revisionCount: number): MessageShape<typeof BudgetScopeSchema> | undefined {
    return lg3FindBudgetAuthorizationScopeAtRevision(this.#lg3Value(), budgetUid, revisionCount);
  }

  listBudgets(at: Date = this.trustedNow()): BudgetView[] {
    return lg3ListBudgets(this.#lg3Value(), at);
  }

  preflightBudget(request: PreflightBudgetRequest): PreflightBudgetResponse {
    return lg3PreflightBudget(this.#lg3Value(), request);
  }

  listBudgetPage(query: BudgetPageQuery): BudgetPage {
    return lg3ListBudgetPage(this.#lg3Value(), query);
  }

  createSpace(input: CreateDurableSpace): EventEnvelope {
    const transaction = this.#database.transaction(() =>
      createSpaceInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, this.#requiredParticipants, input)
    );

    try {
      const envelope = transaction.immediate();
      this.#publishCommit(input.space.spaceUid, [envelope]);
      return envelope;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  createSpaceIdempotent(
    input: CreateDurableSpace,
    idempotency: DurableIdempotencyKey): IdempotentSpaceCreationResult {
    requireUID(idempotency.principalUid, "idempotency principal_uid");
    requireUID(idempotency.method, "idempotency method");
    requireUID(idempotency.key, "idempotency key");
    if (idempotency.requestBytes.byteLength === 0) {
      throw new DurableLedgerInvariantError(
        "idempotency request bytes must not be empty");
    }

    const transaction = this.#database.transaction(() => {
      const existing = this.#database
        .query(
          "SELECT request, result_type, result FROM idempotency_results WHERE principal_uid = ? AND method = ? AND idempotency_key = ?")
        .get(
          idempotency.principalUid,
          idempotency.method,
          idempotency.key) as { request: SQLiteBlob; result_type: string; result: SQLiteBlob } | null;
      if (existing !== null) {
        if (!bytesEqual(existing.request, idempotency.requestBytes)) {
          throw new DurableLedgerInvariantError(
            "idempotency key was already used with a different request");
        }
        const space = existing.result_type === CreateSpaceResponseSchema.typeName
          ? fromBinary(CreateSpaceResponseSchema, existing.result).space
          : existing.result_type === SpaceSchema.typeName
          ? fromBinary(SpaceSchema, existing.result)
          : undefined;
        if (space === undefined) {
          throw new DurableLedgerInvariantError(
            "stored CreateSpace idempotency result type is invalid");
        }
        return {
          space,
          replayed: true,
        } satisfies IdempotentSpaceCreationResult;
      }

      const envelope = createSpaceInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, this.#requiredParticipants, input);
      this.#database
        .query(
          "INSERT INTO idempotency_results(principal_uid, method, idempotency_key, request, result_type, result) VALUES (?, ?, ?, ?, ?, ?)")
        .run(
          idempotency.principalUid,
          idempotency.method,
          idempotency.key,
          idempotency.requestBytes,
          CreateSpaceResponseSchema.typeName,
          toBinary(
            CreateSpaceResponseSchema,
            create(CreateSpaceResponseSchema, { space: input.space }),
            { writeUnknownFields: false }));
      return {
        space: clone(SpaceSchema, input.space),
        envelope,
        replayed: false,
      } satisfies IdempotentSpaceCreationResult;
    });

    try {
      const result = transaction.immediate();
      if (!result.replayed && result.envelope !== undefined) {
        this.#publishCommit(input.space.spaceUid, [result.envelope]);
      }
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  createDispatchIdempotent(
    spaceUid: string,
    append: DurableLedgerAppend,
    response: CreateDispatchResponse,
    idempotency: DurableIdempotencyKey): IdempotentDispatchCreationResult {
    requireUID(spaceUid, "space_uid");
    requireUID(idempotency.principalUid, "idempotency principal_uid");
    requireUID(idempotency.method, "idempotency method");
    requireUID(idempotency.key, "idempotency key");
    if (idempotency.requestBytes.byteLength === 0) {
      throw new DurableLedgerInvariantError(
        "idempotency request bytes must not be empty");
    }
    if (
      append.event.event.case !== "dispatchCreated" ||
      append.event.event.value.dispatch === undefined ||
      response.dispatch === undefined ||
      !equals(
        DispatchSchema,
        append.event.event.value.dispatch,
        response.dispatch)
    ) {
      throw new DurableLedgerInvariantError(
        "CreateDispatch response must match its DispatchCreated event");
    }

    const transaction = this.#database.transaction(() => {
      const existing = this.#database
        .query(
          "SELECT request, result_type, result FROM idempotency_results WHERE principal_uid = ? AND method = ? AND idempotency_key = ?")
        .get(
          idempotency.principalUid,
          idempotency.method,
          idempotency.key) as {
          request: SQLiteBlob;
          result_type: string;
          result: SQLiteBlob;
        } | null;
      if (existing !== null) {
        if (!sameCreateDispatchRequest(existing.request, idempotency.requestBytes)) {
          throw new DurableLedgerInvariantError(
            "idempotency key was already used with a different request");
        }
        if (existing.result_type !== CreateDispatchResponseSchema.typeName) {
          throw new DurableLedgerInvariantError(
            "stored CreateDispatch idempotency result type is invalid");
        }
        return {
          response: fromBinary(CreateDispatchResponseSchema, existing.result),
          replayed: true,
        } satisfies IdempotentDispatchCreationResult;
      }

      const currentSpace = readRequired(this.#database, 
        "spaces",
        "space_uid",
        spaceUid,
        SpaceSchema);
      if (currentSpace.status !== SpaceStatus.ACTIVE) {
        throw new DurableLedgerInvariantError(
          "CreateDispatch requires an active Space");
      }

      const envelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, spaceUid, append);
      validateDispatchAggregates(this.#database, spaceUid);
      this.#database
        .query(
          "INSERT INTO idempotency_results(principal_uid, method, idempotency_key, request, result_type, result) VALUES (?, ?, ?, ?, ?, ?)")
        .run(
          idempotency.principalUid,
          idempotency.method,
          idempotency.key,
          idempotency.requestBytes,
          CreateDispatchResponseSchema.typeName,
          toBinary(CreateDispatchResponseSchema, response, {
            writeUnknownFields: false,
          }));
      return {
        response: clone(CreateDispatchResponseSchema, response),
        envelope,
        replayed: false,
      } satisfies IdempotentDispatchCreationResult;
    });

    try {
      const result = transaction.immediate();
      if (!result.replayed && result.envelope !== undefined) {
        this.#publishCommit(spaceUid, [result.envelope]);
      }
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  beginPttIdempotencyResult(idempotency: DurableIdempotencyKey): BeginPttResponse | undefined {
    return lg3BeginPttIdempotencyResult(this.#lg3Value(), idempotency);
  }

  commitPttIdempotencyResult(idempotency: DurableIdempotencyKey): CommitPttResponse | undefined {
    return lg3CommitPttIdempotencyResult(this.#lg3Value(), idempotency);
  }

  beginPttIdempotent(call: VoiceCall, response: BeginPttResponse, idempotency: DurableIdempotencyKey): IdempotentBeginPttResult {
    return lg3BeginPttIdempotent(this.#lg3Value(), call, response, idempotency);
  }

  commitPttAwaitingRouteIdempotent(
    call: VoiceCall,
    confirmation: VoiceRouteConfirmation,
    conciergeParticipantUid: string,
    idempotency: DurableIdempotencyKey): IdempotentCommitPttResult {
    requireUID(call.callUid, "call_uid");
    requireUID(call.principalUid, "principal_uid");
    requireUID(call.participantUid, "participant_uid");
    requireTypedUID(conciergeParticipantUid, "prt", "Concierge participant_uid");
    const provenance = requireMessage(call.provenance, "VoiceCall.provenance");
    requireUID(provenance.originatingClientUid, "originating_client_uid");
    const askUid = call.routingAskUid;
    if (
      call.state !== VoiceCallState.AWAITING_ROUTE ||
      call.route !== undefined ||
      call.dispatchUid !== undefined ||
      call.inputTurnUid !== undefined ||
      call.routingAnchorSpaceUid === undefined ||
      call.routingAnchorThreadUid === undefined ||
      askUid === undefined ||
      call.captureIdempotencyKey.length === 0 ||
      idempotency.principalUid !== call.principalUid ||
      idempotency.requestBytes.byteLength === 0 ||
      confirmation.callUid !== call.callUid ||
      confirmation.candidates.length < 2
    ) {
      throw new DurableLedgerInvariantError(
        "awaiting-route CommitPtt durable input is invalid");
    }
    requireTypedUID(askUid, "ask", "routing ask_uid");
    const canonicalConfirmation = canonicalVoiceRouteConfirmation(
      call.callUid,
      confirmation.candidates);
    if (!equals(
      VoiceRouteConfirmationSchema,
      canonicalConfirmation,
      confirmation)) {
      throw new DurableLedgerInvariantError(
        "Voice route confirmation is not canonical");
    }

    const transaction = this.#database.transaction(() => {
      const replay = this.commitPttIdempotencyResult(idempotency);
      if (replay !== undefined) {
        return {
          response: replay,
          replayed: true,
        } satisfies IdempotentCommitPttResult;
      }
      const anchorSpace = readRequired(this.#database, 
        "spaces",
        "space_uid",
        call.routingAnchorSpaceUid!,
        SpaceSchema);
      const anchorThread = readRequired(this.#database, 
        "threads",
        "thread_uid",
        call.routingAnchorThreadUid!,
        ThreadSchema);
      if (
        anchorSpace.status !== SpaceStatus.ACTIVE ||
        anchorThread.spaceUid !== anchorSpace.spaceUid ||
        anchorThread.status !== ThreadStatus.ACTIVE
      ) {
        throw new DurableLedgerInvariantError(
          "Voice routing anchor is not active");
      }
      const concierge = requireParticipant(this.#database, 
        anchorSpace.spaceUid,
        conciergeParticipantUid);
      if (
        concierge.kind !== ParticipantKind.HOSTED_AGENT ||
        concierge.deactivatedAt !== undefined ||
        concierge.participantUid === call.participantUid
      ) {
        throw new DurableLedgerInvariantError(
          "Voice routing Concierge is not an independent active hosted controller");
      }
      const identity = this.#database.query(
        `SELECT call_uid, principal_uid, participant_uid, state, message
         FROM voice_calls
         WHERE principal_uid = ? AND originating_client_uid = ?
           AND capture_idempotency_key = ?`).get(
        call.principalUid,
        provenance.originatingClientUid,
        call.captureIdempotencyKey) as {
        call_uid: string;
        principal_uid: string;
        participant_uid: string;
        state: number;
        message: SQLiteBlob;
      } | null;
      if (identity !== null) {
        const stored = decodeStoredCanonical(
          VoiceCallSchema,
          identity.message,
          "stored VoiceCall is invalid");
        if (
          identity.call_uid !== call.callUid ||
          identity.principal_uid !== call.principalUid ||
          identity.participant_uid !== call.participantUid ||
          identity.state !== VoiceCallState.CAPTURING ||
          stored.provenance === undefined ||
          !equals(VoiceCaptureProvenanceSchema, stored.provenance, provenance) ||
          stored.createdAt === undefined ||
          call.createdAt === undefined ||
          !equals(TimestampSchema, stored.createdAt, call.createdAt) ||
          (stored.routingAnchorSpaceUid !== undefined &&
            stored.routingAnchorSpaceUid !== call.routingAnchorSpaceUid) ||
          (stored.routingAnchorThreadUid !== undefined &&
            stored.routingAnchorThreadUid !== call.routingAnchorThreadUid)
        ) {
          throw new DurableLedgerInvariantError(
            "VoiceCall cannot transition to awaiting route");
        }
      }
      const acceptedAt = this.trustedNow();
      const createdAt = timestamp(acceptedAt);
      const expiresAt = timestamp(
        new Date(acceptedAt.getTime() + 86_400_000));
      const ask = create(AskSchema, {
        askUid,
        spaceUid: anchorSpace.spaceUid,
        threadUid: anchorThread.threadUid,
        askingParticipantUid: concierge.participantUid,
        kind: AskKind.CONFIRMATION,
        state: AskState.PENDING,
        prompt: "Choose where to send this voice request",
        options: confirmation.candidates.map((candidate) =>
          create(AskOptionSchema, {
            optionKey: candidate.optionKey,
            label: candidate.label,
            description: candidate.reason,
            destructive: false,
          })
        ),
        allowsFreeText: false,
        timeoutMs: 86_400_000n,
        expiryBehavior: AskExpiryBehavior.FAIL,
        expiresAt,
        commitMode: AnswerCommitMode.FORK_RESUME,
        detail: {
          case: "extension",
          value: create(ExtensionDetailSchema, {
            extensionUri: "spaces.voice.route/1",
            payload: voiceRouteConfirmationStruct(confirmation),
          }),
        },
        createdAt,
      });
      const envelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, anchorSpace.spaceUid, {
        participantUid: concierge.participantUid,
        emittedAt: acceptedAt,
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "askRaised",
            value: create(AskRaisedEventSchema, { ask }),
          },
        }),
      });
      const projectedAsk = readRequired(this.#database, 
        "asks",
        "ask_uid",
        askUid,
        AskSchema);
      const callBytes = canonicalProtoBytes(VoiceCallSchema, call);
      if (identity === null) {
        this.#database.query(
          `INSERT INTO voice_calls(
             call_uid, principal_uid, participant_uid,
             originating_client_uid, capture_idempotency_key,
             state, message, routing_ask_uid, cancel_reason_ref
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`).run(
          call.callUid,
          call.principalUid,
          call.participantUid,
          provenance.originatingClientUid,
          call.captureIdempotencyKey,
          VoiceCallState.AWAITING_ROUTE,
          callBytes,
          askUid);
      } else {
        this.#database.query(
          `UPDATE voice_calls
           SET state = ?, message = ?, routing_ask_uid = ?
           WHERE call_uid = ? AND state = ?`).run(
          VoiceCallState.AWAITING_ROUTE,
          callBytes,
          askUid,
          call.callUid,
          VoiceCallState.CAPTURING);
      }
      this.#database.query(
        `INSERT INTO voice_route_asks(
           ask_uid, call_uid, source_commit_request,
           source_commit_request_sha256, candidate_set_sha256,
           raised_space_seq, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
        askUid,
        call.callUid,
        idempotency.requestBytes,
        sha256(idempotency.requestBytes),
        confirmation.candidateSetSha256,
        encodeSequence(envelope.seq),
        canonicalProtoBytes(TimestampSchema, createdAt));
      const insertCandidate = this.#database.query(
        `INSERT INTO voice_route_candidates(
           call_uid, option_key, ordinal, route,
           candidate_sha256, label, reason
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`);
      confirmation.candidates.forEach((candidate, ordinal) => {
        insertCandidate.run(
          call.callUid,
          candidate.optionKey,
          ordinal,
          canonicalProtoBytes(
            VoiceRouteSchema,
            requireMessage(candidate.route, "Voice route candidate route")),
          candidate.candidateSha256,
          candidate.label,
          candidate.reason);
      });
      const response = create(CommitPttResponseSchema, {
        call,
        routingAsk: projectedAsk,
      });
      this.#database.query(
        `INSERT INTO idempotency_results(
           principal_uid, method, idempotency_key, request, result_type, result
         ) VALUES (?, ?, ?, ?, ?, ?)`).run(
        idempotency.principalUid,
        idempotency.method,
        idempotency.key,
        idempotency.requestBytes,
        CommitPttResponseSchema.typeName,
        canonicalProtoBytes(CommitPttResponseSchema, response));
      return {
        response,
        envelope,
        replayed: false,
        attentionSequence: this.#advanceAttentionSequenceInsideTransaction(),
      };
    });
    try {
      const result = transaction.immediate();
      if (!result.replayed && result.envelope !== undefined) {
        this.#publishCommit(call.routingAnchorSpaceUid, [result.envelope]);
        this.#publishAttentionChange(result.attentionSequence!);
      }
      return {
        response: result.response,
        ...(result.envelope === undefined ? {} : { envelope: result.envelope }),
        replayed: result.replayed,
      };
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  voiceRouteAskOwner(askUid: string): boolean {
    return lg3VoiceRouteAskOwner(this.#lg3Value(), askUid);
  }

  replayVoiceRouteAnswer(request: AnswerAskRequest, principalUid: string): AnswerAskResponse | undefined {
    return lg3ReplayVoiceRouteAnswer(this.#lg3Value(), request, principalUid);
  }

  listPendingVoiceRouteAskDeadlines(): readonly DurableWireAskDeadline[] {
    return lg3ListPendingVoiceRouteAskDeadlines(this.#lg3Value());
  }

  expireVoiceRouteAskIfDue(askUid: string, at?: Date): Ask | undefined {
    requireTypedUID(askUid, "ask", "Voice route Ask ask_uid");
    const transaction = this.#database.transaction(() => {
      const owner = this.#database.query(
        "SELECT call_uid FROM voice_route_asks WHERE ask_uid = ?").get(askUid) as { call_uid: string } | null;
      if (owner === null) {
        throw new DurableLedgerInvariantError(
          "Ask is not owned by the Voice route runtime");
      }
      const ask = readRequired(this.#database, "asks", "ask_uid", askUid, AskSchema);
      if (ask.state !== AskState.PENDING) {
        return { ask };
      }
      const expiresAt = timestampDate(ask.expiresAt, "Voice route Ask expires_at");
      const expiredAt = at ?? this.trustedNow();
      if (expiresAt.getTime() > expiredAt.getTime()) {
        return { ask };
      }
      const call = readRequired(this.#database, 
        "voice_calls",
        "call_uid",
        owner.call_uid,
        VoiceCallSchema);
      if (
        call.state !== VoiceCallState.AWAITING_ROUTE ||
        call.routingAskUid !== askUid
      ) {
        throw new DurableLedgerInvariantError(
          "pending Voice route Ask has no awaiting VoiceCall");
      }
      const expiredEnvelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, ask.spaceUid, {
        emittedAt: expiredAt,
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "askResolved",
            value: create(AskResolvedEventSchema, {
              askUid,
              state: AskState.EXPIRED,
              resolution: create(AskResolutionSchema, {
                outcome: {
                  case: "expiry",
                  value: create(AskExpirySchema, { reason: "timeout" }),
                },
                resolvedAt: timestamp(expiredAt),
              }),
            }),
          },
        }),
      });
      const cancelled = clone(VoiceCallSchema, call);
      cancelled.state = VoiceCallState.CANCELLED;
      cancelled.updatedAt = timestamp(expiredAt);
      const changed = this.#database.query(
        `UPDATE voice_calls
         SET state = ?, message = ?, cancel_reason_ref = ?
         WHERE call_uid = ? AND state = ?`).run(
        VoiceCallState.CANCELLED,
        canonicalProtoBytes(VoiceCallSchema, cancelled),
        "route_lost",
        call.callUid,
        VoiceCallState.AWAITING_ROUTE).changes;
      if (changed !== 1) {
        throw new DurableLedgerInvariantError(
          "VoiceCall route expiry lost its terminal race");
      }
      return {
        ask: readRequired(this.#database, "asks", "ask_uid", askUid, AskSchema),
        envelope: expiredEnvelope,
        attentionSequence: this.#advanceAttentionSequenceInsideTransaction(),
      };
    });
    try {
      const result = transaction.immediate();
      if (result.envelope !== undefined) {
        this.#publishCommit(result.ask.spaceUid, [result.envelope]);
        this.#publishAttentionChange(result.attentionSequence!);
      }
      return result.ask;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  voiceRouteAnswerContext(askUid: string, optionKey: string): VoiceRouteAnswerContext | undefined {
    return lg3VoiceRouteAnswerContext(this.#lg3Value(), askUid, optionKey);
  }

  answerVoiceRouteAskIdempotent(
    append: DurableLedgerAppend,
    dispatchResponse: CreateDispatchResponse,
    committedCall: VoiceCall,
    request: AnswerAskRequest,
    actor: DurableWorkActor,
    blockedIdentity?: BudgetBlockedDispatchIdentity): DurableWireAskMutationResult<AnswerAskResponse> {
    requireTypedUID(request.askUid, "ask", "Voice route Ask ask_uid");
    requireTypedUID(actor.principalUid, "pri", "Voice route answer principal_uid");
    requireTypedUID(actor.participantUid, "prt", "Voice route answer participant_uid");
    if (actor.clientUid !== undefined) {
      requireTypedUID(actor.clientUid, "clt", "Voice route answer client_uid");
    }
    if (
      request.selectedOptionKey === undefined ||
      request.selectedOptionKey.length === 0 ||
      request.text !== undefined ||
      request.detail.case !== undefined ||
      request.idempotencyKey.length === 0 ||
      committedCall.state !== VoiceCallState.COMMITTED ||
      committedCall.route === undefined ||
      committedCall.dispatchUid === undefined ||
      committedCall.inputTurnUid === undefined ||
      append.participantUid !== committedCall.participantUid ||
      append.event.event.case !== "dispatchCreated" ||
      append.event.event.value.dispatch === undefined ||
      dispatchResponse.dispatch === undefined ||
      !equals(
        DispatchSchema,
        append.event.event.value.dispatch,
        dispatchResponse.dispatch) ||
      dispatchResponse.dispatch.dispatchUid !== committedCall.dispatchUid ||
      dispatchResponse.dispatch.inputTurnUid !== committedCall.inputTurnUid
    ) {
      throw new DurableLedgerInvariantError(
        "Voice route AnswerAsk durable input is invalid");
    }
    const committedRoute = requireMessage(
      committedCall.route,
      "committed Voice route");
    const requestBytes = canonicalProtoBytes(AnswerAskRequestSchema, request);
    const idempotency: DurableIdempotencyKey = {
      principalUid: actor.principalUid,
      method: AnswerAskRequestSchema.typeName,
      key: request.idempotencyKey,
      requestBytes,
    };
    if (this.#budgetAdmissionRuntimePolicy !== undefined) {
      const admitted = this.#usageAdmittedDispatchIdempotent(
        committedRoute.spaceUid,
        append,
        {
          kind: "answerVoiceRoute",
          dispatchResponse,
          committedCall,
          request,
          actor,
        },
        idempotency,
        blockedIdentity);
      if (admitted.response.$typeName !== AnswerAskResponseSchema.typeName) {
        throw new DurableLedgerInvariantError(
          "Usage-admitted Voice route AnswerAsk returned the wrong response type");
      }
      return {
        response: admitted.response,
        replayed: admitted.replayed,
      };
    }
    const transaction = this.#database.transaction(() => {
      const existing = idempotencyRow(this.#database, idempotency);
      if (existing !== null) {
        requireMatchingIdempotency(existing,
          idempotency,
          AnswerAskResponseSchema.typeName);
        return {
          response: decodeStoredCanonical(
            AnswerAskResponseSchema,
            existing.result,
            "stored Voice route AnswerAsk response is invalid"),
          replayed: true as const,
        };
      }
      if (!this.voiceRouteAskOwner(request.askUid)) {
        throw new DurableLedgerInvariantError(
          "AnswerAsk is not owned by the Voice route runtime");
      }
      const ask = readRequired(this.#database, "asks", "ask_uid", request.askUid, AskSchema);
      if (ask.state !== AskState.PENDING) {
        throw new DurableAskAlreadyResolvedError(ask);
      }
      const context = this.voiceRouteAnswerContext(
        request.askUid,
        request.selectedOptionKey!);
      if (context === undefined) {
        throw new DurableLedgerInvariantError(
          "Voice route answer option is invalid");
      }
      const answerer = requireParticipant(this.#database, 
        ask.spaceUid,
        actor.participantUid);
      if (
        answerer.kind !== ParticipantKind.HUMAN ||
        answerer.deactivatedAt !== undefined ||
        answerer.principalUid !== actor.principalUid ||
        answerer.participantUid === ask.askingParticipantUid
      ) {
        throw new DurableLedgerInvariantError(
          "Voice route answer requires a different active human participant");
      }
      if (
        context.call.state !== VoiceCallState.AWAITING_ROUTE ||
        context.call.routingAskUid !== ask.askUid ||
        context.candidate.route === undefined ||
        !equals(
          VoiceRouteSchema,
          context.candidate.route,
          committedRoute) ||
        context.call.callUid !== committedCall.callUid ||
        context.call.principalUid !== committedCall.principalUid ||
        context.call.participantUid !== committedCall.participantUid
      ) {
        throw new DurableLedgerInvariantError(
          "Voice route continuation is inconsistent");
      }
      const answeredAt = this.trustedNow();
      const resolution = create(AskResolutionSchema, {
        outcome: {
          case: "answer",
          value: create(AskAnswerSchema, {
            selectedOptionKey: request.selectedOptionKey,
            answeringParticipantUid: actor.participantUid,
            answeringClientUid: actor.clientUid,
            committedMode: AnswerCommitMode.FORK_RESUME,
          }),
        },
        resolvedAt: timestamp(answeredAt),
      });
      const askEnvelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, ask.spaceUid, {
        participantUid: actor.participantUid,
        emittedAt: answeredAt,
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "askResolved",
            value: create(AskResolvedEventSchema, {
              askUid: ask.askUid,
              state: AskState.ANSWERED,
              resolution,
            }),
          },
        }),
      });
      const dispatchSpaceUid = committedRoute.spaceUid;
      const dispatchEnvelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, 
        dispatchSpaceUid,
        { ...append, emittedAt: answeredAt });
      validateDispatchAggregates(this.#database, dispatchSpaceUid);
      this.#database.query(
        `UPDATE voice_calls SET state = ?, message = ?
         WHERE call_uid = ? AND state = ?`).run(
        VoiceCallState.COMMITTED,
        canonicalProtoBytes(VoiceCallSchema, committedCall),
        committedCall.callUid,
        VoiceCallState.AWAITING_ROUTE);
      const resolvedAsk = readRequired(this.#database, 
        "asks",
        "ask_uid",
        ask.askUid,
        AskSchema);
      const response = create(AnswerAskResponseSchema, { ask: resolvedAsk });
      insertIdempotencyResult(this.#database, 
        idempotency,
        AnswerAskResponseSchema.typeName,
        canonicalProtoBytes(AnswerAskResponseSchema, response));
      return {
        response,
        replayed: false as const,
        askSpaceUid: ask.spaceUid,
        dispatchSpaceUid,
        askEnvelope,
        dispatchEnvelope,
        attentionSequence: this.#advanceAttentionSequenceInsideTransaction(),
      };
    });
    try {
      const result = transaction.immediate();
      if (!result.replayed) {
        if (result.askSpaceUid === result.dispatchSpaceUid) {
          this.#publishCommit(result.askSpaceUid!, [
            result.askEnvelope!,
            result.dispatchEnvelope!,
          ]);
        } else {
          this.#publishCommit(result.askSpaceUid!, [result.askEnvelope!]);
          this.#publishCommit(result.dispatchSpaceUid!, [result.dispatchEnvelope!]);
        }
        this.#publishAttentionChange(result.attentionSequence!);
      }
      return { response: result.response, replayed: result.replayed };
    } catch (error) {
      if (error instanceof DurableAskAlreadyResolvedError) throw error;
      throw normalizeSQLiteError(error);
    }
  }

  commitPttIdempotent(
    spaceUid: string,
    append: DurableLedgerAppend,
    dispatchResponse: CreateDispatchResponse,
    call: VoiceCall,
    response: CommitPttResponse,
    idempotency: DurableIdempotencyKey): IdempotentCommitPttResult {
    requireUID(spaceUid, "space_uid");
    requireUID(call.callUid, "call_uid");
    requireUID(call.principalUid, "principal_uid");
    requireUID(call.participantUid, "participant_uid");
    const provenance = requireMessage(call.provenance, "VoiceCall.provenance");
    requireUID(provenance.originatingClientUid, "originating_client_uid");
    if (
      call.state !== VoiceCallState.COMMITTED ||
      call.route === undefined ||
      call.route.spaceUid !== spaceUid ||
      call.dispatchUid === undefined ||
      call.inputTurnUid === undefined ||
      call.captureIdempotencyKey.length === 0 ||
      response.call === undefined ||
      !equals(VoiceCallSchema, response.call, call) ||
      response.routingAsk !== undefined ||
      idempotency.principalUid !== call.principalUid ||
      idempotency.requestBytes.byteLength === 0 ||
      append.event.event.case !== "dispatchCreated" ||
      append.event.event.value.dispatch === undefined ||
      dispatchResponse.dispatch === undefined ||
      !equals(
        DispatchSchema,
        append.event.event.value.dispatch,
        dispatchResponse.dispatch) ||
      dispatchResponse.dispatch.dispatchUid !== call.dispatchUid ||
      dispatchResponse.dispatch.inputTurnUid !== call.inputTurnUid
    ) {
      throw new DurableLedgerInvariantError(
        "CommitPtt durable input is invalid");
    }

    const transaction = this.#database.transaction(() => {
      const existingIdempotency = this.#database.query(
        `SELECT request, result_type, result FROM idempotency_results
         WHERE principal_uid = ? AND method = ? AND idempotency_key = ?`).get(
        idempotency.principalUid,
        idempotency.method,
        idempotency.key) as {
        request: SQLiteBlob;
        result_type: string;
        result: SQLiteBlob;
      } | null;
      if (existingIdempotency !== null) {
        if (!sameCommitPttRequest(
          existingIdempotency.request,
          idempotency.requestBytes)) {
          throw new DurableLedgerInvariantError(
            "idempotency key was already used with a different request");
        }
        if (existingIdempotency.result_type !== CommitPttResponseSchema.typeName) {
          throw new DurableLedgerInvariantError(
            "stored CommitPtt idempotency result type is invalid");
        }
        return {
          response: fromBinary(
            CommitPttResponseSchema,
            existingIdempotency.result),
          replayed: true,
        } satisfies IdempotentCommitPttResult;
      }

      const identity = this.#database.query(
        `SELECT call_uid, principal_uid, participant_uid, state, message
         FROM voice_calls
         WHERE principal_uid = ? AND originating_client_uid = ?
           AND capture_idempotency_key = ?`).get(
        call.principalUid,
        provenance.originatingClientUid,
        call.captureIdempotencyKey) as {
        call_uid: string;
        principal_uid: string;
        participant_uid: string;
        state: number;
        message: SQLiteBlob;
      } | null;
      if (identity !== null) {
        const stored = fromBinary(VoiceCallSchema, identity.message);
        if (
          identity.call_uid !== call.callUid ||
          identity.principal_uid !== call.principalUid ||
          identity.participant_uid !== call.participantUid ||
          identity.state !== VoiceCallState.CAPTURING ||
          stored.provenance === undefined ||
          !equals(VoiceCaptureProvenanceSchema, stored.provenance, provenance) ||
          stored.createdAt === undefined ||
          call.createdAt === undefined ||
          !equals(TimestampSchema, stored.createdAt, call.createdAt)
        ) {
          throw new DurableLedgerInvariantError(
            "VoiceCall cannot transition to committed");
        }
      }

      const envelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, spaceUid, append);
      validateDispatchAggregates(this.#database, spaceUid);
      const message = canonicalProtoBytes(VoiceCallSchema, call);
      if (identity === null) {
        this.#database.query(
          `INSERT INTO voice_calls(
             call_uid, principal_uid, participant_uid,
             originating_client_uid, capture_idempotency_key,
             state, message, cancel_reason_ref
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`).run(
          call.callUid,
          call.principalUid,
          call.participantUid,
          provenance.originatingClientUid,
          call.captureIdempotencyKey,
          call.state,
          message);
      } else {
        this.#database.query(
          `UPDATE voice_calls SET state = ?, message = ?
           WHERE call_uid = ? AND state = ?`).run(
          VoiceCallState.COMMITTED,
          message,
          call.callUid,
          VoiceCallState.CAPTURING);
      }
      this.#database.query(
        `INSERT INTO idempotency_results(
           principal_uid, method, idempotency_key, request, result_type, result
         ) VALUES (?, ?, ?, ?, ?, ?)`).run(
        idempotency.principalUid,
        idempotency.method,
        idempotency.key,
        idempotency.requestBytes,
        CommitPttResponseSchema.typeName,
        canonicalProtoBytes(CommitPttResponseSchema, response));
      return {
        response: clone(CommitPttResponseSchema, response),
        envelope,
        replayed: false,
      } satisfies IdempotentCommitPttResult;
    });
    try {
      const result = transaction.immediate();
      if (!result.replayed && result.envelope !== undefined) {
        this.#publishCommit(spaceUid, [result.envelope]);
      }
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  findVoiceCall(callUid: string): VoiceCall | undefined {
    return lg3FindVoiceCall(this.#lg3Value(), callUid);
  }

  findVoiceCallByCaptureIdentity(principalUid: string, originatingClientUid: string, captureIdempotencyKey: string): VoiceCall | undefined {
    return lg3FindVoiceCallByCaptureIdentity(this.#lg3Value(), principalUid, originatingClientUid, captureIdempotencyKey);
  }

  cancelVoiceCall(
    callUid: string,
    principalUid: string,
    reasonRef: string,
    updatedAt: MessageShape<typeof TimestampSchema>): VoiceCall {
    requireUID(callUid, "call_uid");
    requireUID(principalUid, "principal_uid");
    timestampScalar(updatedAt, "updated_at");
    if (!VOICE_CANCELLATION_REASONS.has(reasonRef)) {
      throw new DurableLedgerInvariantError(
        "CancelPtt reason_ref is invalid");
    }
    const transaction = this.#database.transaction(() => {
      const row = this.#database.query(
        `SELECT principal_uid, state, message FROM voice_calls
         WHERE call_uid = ?`).get(callUid) as {
        principal_uid: string;
        state: number;
        message: SQLiteBlob;
      } | null;
      if (row === null || row.principal_uid !== principalUid) {
        throw new DurableLedgerInvariantError("VoiceCall does not exist");
      }
      const current = fromBinary(VoiceCallSchema, row.message);
      if (
        row.state === VoiceCallState.COMMITTED ||
        row.state === VoiceCallState.COMPLETED ||
        row.state === VoiceCallState.CANCELLED
      ) {
        return { call: current };
      }
      if (
        row.state !== VoiceCallState.CAPTURING &&
        row.state !== VoiceCallState.AWAITING_ROUTE
      ) {
        throw new DurableLedgerInvariantError("VoiceCall cannot be cancelled");
      }
      const cancelled = clone(VoiceCallSchema, current);
      cancelled.state = VoiceCallState.CANCELLED;
      cancelled.updatedAt = clone(TimestampSchema, updatedAt);
      let askEnvelope: EventEnvelope | undefined;
      let askSpaceUid: string | undefined;
      if (row.state === VoiceCallState.AWAITING_ROUTE) {
        const askUid = current.routingAskUid ?? "";
        requireTypedUID(
          askUid,
          "ask",
          "awaiting Voice route Ask ask_uid");
        if (!this.voiceRouteAskOwner(askUid)) {
          throw new DurableLedgerInvariantError(
            "awaiting VoiceCall route Ask owner is missing");
        }
        const ask = readRequired(this.#database, "asks", "ask_uid", askUid, AskSchema);
        if (ask.state !== AskState.PENDING) {
          throw new DurableLedgerInvariantError(
            "awaiting VoiceCall route Ask is not pending");
        }
        askSpaceUid = ask.spaceUid;
        const at = timestampDate(updatedAt, "Voice cancellation updated_at");
        askEnvelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, ask.spaceUid, {
          participantUid: current.participantUid,
          emittedAt: at,
          event: create(SpaceLedgerEventSchema, {
            event: {
              case: "askResolved",
              value: create(AskResolvedEventSchema, {
                askUid,
                state: AskState.CANCELLED,
                resolution: create(AskResolutionSchema, {
                  outcome: {
                    case: "cancellation",
                    value: create(AskCancellationSchema, {
                      reason: "call_cancelled",
                    }),
                  },
                  resolvedAt: clone(TimestampSchema, updatedAt),
                }),
              }),
            },
          }),
        });
      }
      this.#database.query(
        `UPDATE voice_calls
         SET state = ?, message = ?, cancel_reason_ref = ?
         WHERE call_uid = ? AND state = ?`).run(
        VoiceCallState.CANCELLED,
        canonicalProtoBytes(VoiceCallSchema, cancelled),
        reasonRef,
        callUid,
        row.state);
      return {
        call: cancelled,
        askEnvelope,
        askSpaceUid,
        attentionSequence: askEnvelope === undefined
          ? undefined
          : this.#advanceAttentionSequenceInsideTransaction(),
      };
    });
    try {
      const result = transaction.immediate();
      if (result.askEnvelope !== undefined) {
        this.#publishCommit(result.askSpaceUid!, [result.askEnvelope]);
        this.#publishAttentionChange(result.attentionSequence!);
      }
      return result.call;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  createBudgetAdmittedDispatchIdempotent(
    spaceUid: string,
    append: DurableLedgerAppend,
    response: CreateDispatchResponse,
    idempotency: DurableIdempotencyKey,
    blockedIdentity: BudgetBlockedDispatchIdentity): IdempotentDispatchCreationResult {
    const result = this.#usageAdmittedDispatchIdempotent(
      spaceUid,
      append,
      { kind: "create", response },
      idempotency,
      blockedIdentity);
    if (result.response.$typeName !== CreateDispatchResponseSchema.typeName) {
      throw new DurableLedgerInvariantError(
        "Budget-admitted CreateDispatch returned the wrong response type");
    }
    return {
      response: result.response,
      ...(result.envelope === undefined ? {} : { envelope: result.envelope }),
      ...(result.envelopes === undefined ? {} : { envelopes: result.envelopes }),
      replayed: result.replayed,
    };
  }

  commitBudgetAdmittedPttIdempotent(
    spaceUid: string,
    append: DurableLedgerAppend,
    dispatchResponse: CreateDispatchResponse,
    call: VoiceCall,
    response: CommitPttResponse,
    idempotency: DurableIdempotencyKey,
    blockedIdentity: BudgetBlockedDispatchIdentity): IdempotentCommitPttResult {
    const result = this.#usageAdmittedDispatchIdempotent(
      spaceUid,
      append,
      { kind: "commitPtt", dispatchResponse, call, response },
      idempotency,
      blockedIdentity);
    if (result.response.$typeName !== CommitPttResponseSchema.typeName) {
      throw new DurableLedgerInvariantError(
        "Budget-admitted CommitPtt returned the wrong response type");
    }
    return {
      response: result.response,
      ...(result.envelope === undefined ? {} : { envelope: result.envelope }),
      ...(result.envelopes === undefined ? {} : { envelopes: result.envelopes }),
      replayed: result.replayed,
    };
  }

  commitUsageAdmittedPttIdempotent(
    spaceUid: string,
    append: DurableLedgerAppend,
    dispatchResponse: CreateDispatchResponse,
    call: VoiceCall,
    response: CommitPttResponse,
    idempotency: DurableIdempotencyKey): IdempotentCommitPttResult {
    const result = this.#usageAdmittedDispatchIdempotent(
      spaceUid,
      append,
      { kind: "commitPtt", dispatchResponse, call, response },
      idempotency);
    if (result.response.$typeName !== CommitPttResponseSchema.typeName) {
      throw new DurableLedgerInvariantError(
        "Usage-admitted CommitPtt returned the wrong response type");
    }
    return {
      response: result.response,
      ...(result.envelope === undefined ? {} : { envelope: result.envelope }),
      ...(result.envelopes === undefined ? {} : { envelopes: result.envelopes }),
      replayed: result.replayed,
    };
  }

  createUsageAdmittedDispatchIdempotent(
    spaceUid: string,
    append: DurableLedgerAppend,
    response: CreateDispatchResponse,
    idempotency: DurableIdempotencyKey): IdempotentDispatchCreationResult {
    const result = this.#usageAdmittedDispatchIdempotent(
      spaceUid,
      append,
      { kind: "create", response },
      idempotency);
    if (result.response.$typeName !== CreateDispatchResponseSchema.typeName) {
      throw new DurableLedgerInvariantError(
        "Usage-admitted CreateDispatch returned the wrong response type");
    }
    return {
      response: result.response,
      ...(result.envelope === undefined ? {} : { envelope: result.envelope }),
      ...(result.envelopes === undefined ? {} : { envelopes: result.envelopes }),
      replayed: result.replayed,
    };
  }

  regenerateBudgetAdmittedTurnIdempotent(
    spaceUid: string,
    append: DurableLedgerAppend,
    response: RegenerateTurnResponse,
    idempotency: DurableIdempotencyKey,
    blockedIdentity: BudgetBlockedDispatchIdentity): IdempotentTurnRegenerationResult {
    const result = this.#usageAdmittedDispatchIdempotent(
      spaceUid,
      append,
      { kind: "regenerate", response },
      idempotency,
      blockedIdentity);
    if (result.response.$typeName !== RegenerateTurnResponseSchema.typeName) {
      throw new DurableLedgerInvariantError(
        "Budget-admitted RegenerateTurn returned the wrong response type");
    }
    return {
      response: result.response,
      ...(result.envelope === undefined ? {} : { envelope: result.envelope }),
      ...(result.envelopes === undefined ? {} : { envelopes: result.envelopes }),
      replayed: result.replayed,
    };
  }

  regenerateUsageAdmittedTurnIdempotent(
    spaceUid: string,
    append: DurableLedgerAppend,
    response: RegenerateTurnResponse,
    idempotency: DurableIdempotencyKey): IdempotentTurnRegenerationResult {
    const result = this.#usageAdmittedDispatchIdempotent(
      spaceUid,
      append,
      { kind: "regenerate", response },
      idempotency);
    if (result.response.$typeName !== RegenerateTurnResponseSchema.typeName) {
      throw new DurableLedgerInvariantError(
        "Usage-admitted RegenerateTurn returned the wrong response type");
    }
    return {
      response: result.response,
      ...(result.envelope === undefined ? {} : { envelope: result.envelope }),
      ...(result.envelopes === undefined ? {} : { envelopes: result.envelopes }),
      replayed: result.replayed,
    };
  }

  #usageAdmittedDispatchIdempotent(
    spaceUid: string,
    append: DurableLedgerAppend,
    responseInput:
      | { readonly kind: "create"; readonly response: CreateDispatchResponse }
      | { readonly kind: "regenerate"; readonly response: RegenerateTurnResponse }
      | {
        readonly kind: "commitPtt";
        readonly dispatchResponse: CreateDispatchResponse;
        readonly call: VoiceCall;
        readonly response: CommitPttResponse;
      }
      | {
        readonly kind: "answerVoiceRoute";
        readonly dispatchResponse: CreateDispatchResponse;
        readonly committedCall: VoiceCall;
        readonly request: AnswerAskRequest;
        readonly actor: DurableWorkActor;
      },
    idempotency: DurableIdempotencyKey,
    blockedIdentity?: BudgetBlockedDispatchIdentity,
    afterDispatchCreated?: (input: {
      readonly dispatch: Dispatch;
      readonly envelope: EventEnvelope;
      readonly finalEnvelope: EventEnvelope;
      readonly admittedAt: MessageShape<typeof TimestampSchema>;
      readonly admittedAtDate: Date;
    }) => readonly EventEnvelope[]): {
    readonly response:
      | CreateDispatchResponse
      | RegenerateTurnResponse
      | CommitPttResponse
      | AnswerAskResponse;
    readonly envelope?: EventEnvelope;
    readonly envelopes?: readonly EventEnvelope[];
    readonly replayed: boolean;
  } {
    if (this.#budgetAdmissionRuntimePolicy === undefined) {
      throw new DurableLedgerInvariantError(
        "Budget admission runtime policy is not configured");
    }
    requireUID(spaceUid, "space_uid");
    requireUID(idempotency.principalUid, "idempotency principal_uid");
    requireUID(idempotency.method, "idempotency method");
    requireUID(idempotency.key, "idempotency key");
    if (idempotency.requestBytes.byteLength === 0) {
      throw new DurableLedgerInvariantError(
        "idempotency request bytes must not be empty");
    }
    if (blockedIdentity !== undefined) {
      requireTypedUID(blockedIdentity.askUid, "ask", "budget ask_uid");
      requireUID(
        blockedIdentity.controllerParticipantUid,
        "budget controller participant_uid");
    }
    if (
      append.event.event.case !== "dispatchCreated" ||
      append.event.event.value.dispatch === undefined ||
      (responseInput.kind === "commitPtt" ||
          responseInput.kind === "answerVoiceRoute"
        ? responseInput.dispatchResponse.dispatch
        : responseInput.response.dispatch) === undefined ||
      !equals(
        DispatchSchema,
        append.event.event.value.dispatch,
        responseInput.kind === "commitPtt"
          ? responseInput.dispatchResponse.dispatch!
          : responseInput.kind === "answerVoiceRoute"
          ? responseInput.dispatchResponse.dispatch!
          : responseInput.response.dispatch!)
    ) {
      throw new DurableLedgerInvariantError(
        "Budget-admitted response must match its initial DispatchCreated event");
    }
    if (responseInput.kind === "commitPtt") {
      const { call, response, dispatchResponse } = responseInput;
      const provenance = requireMessage(call.provenance, "VoiceCall.provenance");
      requireUID(call.callUid, "call_uid");
      requireUID(call.principalUid, "principal_uid");
      requireUID(call.participantUid, "participant_uid");
      requireUID(provenance.originatingClientUid, "originating_client_uid");
      if (
        call.state !== VoiceCallState.COMMITTED ||
        call.route === undefined ||
        call.route.spaceUid !== spaceUid ||
        call.dispatchUid === undefined ||
        call.inputTurnUid === undefined ||
        call.captureIdempotencyKey.length === 0 ||
        response.call === undefined ||
        !equals(VoiceCallSchema, response.call, call) ||
        response.routingAsk !== undefined ||
        idempotency.principalUid !== call.principalUid ||
        dispatchResponse.dispatch?.dispatchUid !== call.dispatchUid ||
        dispatchResponse.dispatch.inputTurnUid !== call.inputTurnUid
      ) {
        throw new DurableLedgerInvariantError(
          "CommitPtt durable input is invalid");
      }
    }
    if (responseInput.kind === "answerVoiceRoute") {
      const { committedCall, request, actor, dispatchResponse } = responseInput;
      if (
        request.selectedOptionKey === undefined ||
        request.selectedOptionKey.length === 0 ||
        request.text !== undefined ||
        request.detail.case !== undefined ||
        committedCall.state !== VoiceCallState.COMMITTED ||
        committedCall.route === undefined ||
        committedCall.route.spaceUid !== spaceUid ||
        committedCall.dispatchUid === undefined ||
        committedCall.inputTurnUid === undefined ||
        append.participantUid !== committedCall.participantUid ||
        dispatchResponse.dispatch?.dispatchUid !== committedCall.dispatchUid ||
        dispatchResponse.dispatch.inputTurnUid !== committedCall.inputTurnUid ||
        idempotency.principalUid !== actor.principalUid
      ) {
        throw new DurableLedgerInvariantError(
          "Usage-admitted Voice route AnswerAsk input is invalid");
      }
    }
    const requestBytes = idempotency.requestBytes;
    const transaction = this.#database.transaction(() => {
      const existing = this.#database.query(
        `SELECT request, result_type, result FROM idempotency_results
         WHERE principal_uid = ? AND method = ? AND idempotency_key = ?`).get(
        idempotency.principalUid,
        idempotency.method,
        idempotency.key) as {
        request: SQLiteBlob;
        result_type: string;
        result: SQLiteBlob;
      } | null;
      if (existing !== null) {
        const sameRequest = responseInput.kind === "create"
          ? sameCreateDispatchRequest(existing.request, requestBytes)
          : responseInput.kind === "regenerate"
          ? sameRegenerateTurnRequest(existing.request, requestBytes)
          : responseInput.kind === "commitPtt"
          ? sameCommitPttRequest(existing.request, requestBytes)
          : bytesEqual(existing.request, requestBytes);
        if (!sameRequest) {
          throw new DurableLedgerInvariantError(
            "idempotency key was already used with a different request");
        }
        const resultType = responseInput.kind === "create"
          ? CreateDispatchResponseSchema.typeName
          : responseInput.kind === "regenerate"
          ? RegenerateTurnResponseSchema.typeName
          : responseInput.kind === "commitPtt"
          ? CommitPttResponseSchema.typeName
          : AnswerAskResponseSchema.typeName;
        if (existing.result_type !== resultType) {
          throw new DurableLedgerInvariantError(
            "stored Budget-admitted response type is invalid");
        }
        return {
          response: responseInput.kind === "create"
            ? decodeStoredCanonical(
              CreateDispatchResponseSchema,
              existing.result,
              "stored budget-admitted CreateDispatch response is invalid")
            : responseInput.kind === "regenerate"
            ? decodeStoredCanonical(
              RegenerateTurnResponseSchema,
              existing.result,
              "stored budget-admitted RegenerateTurn response is invalid")
            : responseInput.kind === "commitPtt"
            ? decodeStoredCanonical(
              CommitPttResponseSchema,
              existing.result,
              "stored budget-admitted CommitPtt response is invalid")
            : decodeStoredCanonical(
              AnswerAskResponseSchema,
              existing.result,
              "stored usage-admitted Voice route AnswerAsk response is invalid"),
          replayed: true,
        };
      }
      let voiceIdentity: {
        call_uid: string;
        principal_uid: string;
        participant_uid: string;
        state: number;
        message: SQLiteBlob;
      } | null = null;
      if (responseInput.kind === "commitPtt") {
        const provenance = requireMessage(
          responseInput.call.provenance,
          "VoiceCall.provenance");
        voiceIdentity = this.#database.query(
          `SELECT call_uid, principal_uid, participant_uid, state, message
           FROM voice_calls
           WHERE principal_uid = ? AND originating_client_uid = ?
             AND capture_idempotency_key = ?`).get(
          responseInput.call.principalUid,
          provenance.originatingClientUid,
          responseInput.call.captureIdempotencyKey) as {
          call_uid: string;
          principal_uid: string;
          participant_uid: string;
          state: number;
          message: SQLiteBlob;
        } | null;
        if (voiceIdentity !== null) {
          const stored = fromBinary(VoiceCallSchema, voiceIdentity.message);
          if (
            voiceIdentity.call_uid !== responseInput.call.callUid ||
            voiceIdentity.principal_uid !== responseInput.call.principalUid ||
            voiceIdentity.participant_uid !== responseInput.call.participantUid ||
            voiceIdentity.state !== VoiceCallState.CAPTURING ||
            stored.provenance === undefined ||
            !equals(
              VoiceCaptureProvenanceSchema,
              stored.provenance,
              provenance) ||
            stored.createdAt === undefined ||
            responseInput.call.createdAt === undefined ||
            !equals(
              TimestampSchema,
              stored.createdAt,
              responseInput.call.createdAt)
          ) {
            throw new DurableLedgerInvariantError(
              "VoiceCall cannot transition to committed");
          }
        }
      }
      const admittedAtDate = this.trustedNow();
      const admittedAt = timestamp(admittedAtDate);
      sweepBudgetReservationsInsideTransaction(this.#database, admittedAt);
      const currentSpace = readRequired(this.#database, 
        "spaces",
        "space_uid",
        spaceUid,
        SpaceSchema);
      if (currentSpace.status !== SpaceStatus.ACTIVE) {
        throw new DurableLedgerInvariantError(
          "CreateDispatch requires an active Space");
      }
      if (append.participantUid === undefined) {
        throw new DurableLedgerInvariantError(
          "Budget-admitted Dispatch requires acting Participant attribution");
      }
      requireParticipant(this.#database, spaceUid, append.participantUid);
      const createdEvent = clone(SpaceLedgerEventSchema, append.event);
      if (createdEvent.event.case !== "dispatchCreated") {
        throw new DurableLedgerInvariantError(
          "Budget admission lost its DispatchCreated event");
      }
      const created = createdEvent.event.value;
      if (responseInput.kind === "regenerate") {
        const regeneratedInput = requireMessage(
          created.inputTurn,
          "RegenerateTurn input Turn");
        const storedInput = readRequired(this.#database, 
          "turns",
          "turn_uid",
          regeneratedInput.turnUid,
          TurnSchema);
        if (
          !equals(TurnSchema, storedInput, regeneratedInput) ||
          storedInput.dispatchUid === undefined
        ) {
          throw new DurableLedgerInvariantError(
            "Budget-admitted RegenerateTurn must reuse the immutable input Turn exactly");
        }
        const creatingDispatch = readRequired(this.#database, 
          "dispatches",
          "dispatch_uid",
          storedInput.dispatchUid,
          DispatchSchema);
        if (
          creatingDispatch.inputTurnUid !== storedInput.turnUid ||
          creatingDispatch.spaceUid !== spaceUid ||
          creatingDispatch.threadUid !== storedInput.threadUid ||
          !terminalDispatch(creatingDispatch.status)
        ) {
          throw new DurableLedgerInvariantError(
            "Budget-admitted RegenerateTurn requires a terminal creating Dispatch");
        }
      }
      const initialDispatch = clone(
        DispatchSchema,
        requireMessage(created.dispatch, "DispatchCreated.dispatch"));
      const resolvedTargets = created.targetTurns.map((turn) => {
        const participant = readRequired(this.#database, 
          "participants",
          "participant_uid",
          turn.participantUid,
          ParticipantSchema);
        const requestedTargetCaps = initialDispatch.requestedUsageCaps
          ?.targetCaps.find((entry) =>
            entry.participantUid === participant.participantUid
          )?.caps;
        let runtime: BudgetAdmissionRuntimePlan;
        try {
          runtime = this.#budgetAdmissionRuntimePolicy!.resolveTarget({
            participant,
            spaceUid,
            ...(initialDispatch.autonomySessionUid === undefined
              ? {}
              : {
                autonomySessionUid: initialDispatch.autonomySessionUid,
              }),
            ...(requestedTargetCaps === undefined
              ? {}
              : {
                requestedTargetCaps: clone(
                  UsageCapsSchema,
                  requestedTargetCaps),
              }),
            ...(initialDispatch.requestedUsageCaps?.aggregateCaps === undefined
              ? {}
              : {
                requestedAggregateCaps: clone(
                  UsageCapsSchema,
                  initialDispatch.requestedUsageCaps.aggregateCaps),
              }),
            admittedAt: clone(TimestampSchema, admittedAt),
          });
        } catch (error) {
          throw new DurableLedgerInvariantError(
            `Budget runtime selection failed: ${errorMessage(error)}`);
        }
        validateBudgetRuntimePlan(
          runtime,
          this.#budgetAdmissionRuntimePolicy!.revisionSha256,
          admittedAt);
        if (requestedTargetCaps !== undefined) {
          try {
            runtime = {
              ...runtime,
              finiteReservationCaps: intersectHostUsageCaps([
                runtime.finiteReservationCaps,
                requestedTargetCaps,
              ]),
            };
          } catch (error) {
            throw new DurableLedgerInvariantError(
              `Requested target cap intersection failed: ${errorMessage(error)}`);
          }
        }
        return {
          turnUid: turn.turnUid,
          participant,
          runtime,
        };
      });
      const aggregateReservation =
        initialDispatch.requestedUsageCaps?.aggregateCaps === undefined
          ? undefined
          : allocateDispatchAggregateCaps(this.#budgetAdmissionRuntimePolicy, 
            initialDispatch.dispatchUid,
            initialDispatch.requestedUsageCaps.aggregateCaps,
            resolvedTargets,
            admittedAt);
      if (aggregateReservation !== undefined) {
        for (const target of resolvedTargets) {
          const allocation = aggregateReservation.allocations.find(
            (candidate) => candidate.turnUid === target.turnUid);
          if (allocation === undefined) {
            throw new DurableLedgerInvariantError(
              "Dispatch aggregate allocator omitted a target");
          }
          target.runtime = {
            ...target.runtime,
            finiteReservationCaps: clone(UsageCapsSchema, allocation.caps),
          };
        }
      }
      const provisionalUsage = new Map<string, BudgetAdmissionUsage>();
      const targets = resolvedTargets.map((target) => {
        const matching = blockedIdentity === undefined
          ? []
          : matchingBudgetsForAdmission(this.#database, 
            {
              spaceUid,
              participantUid: target.participant.participantUid,
              ...(initialDispatch.autonomySessionUid === undefined
                ? {}
                : {
                  autonomySessionUid: initialDispatch.autonomySessionUid,
                }),
              providerRef: target.runtime.providerRef,
              modelRef: target.runtime.modelRef,
            },
            admittedAtDate);
        return evaluateBudgetTargetAdmission(this.#database, 
          initialDispatch.dispatchUid,
          target.turnUid,
          target.participant,
          target.runtime,
          matching,
          admittedAt,
          admittedAtDate,
          provisionalUsage);
      });
      const violations = targets.flatMap((target) => target.violations)
        .sort(compareBudgetViolations);
      const overrideVariant = budgetOverrideVariant(violations);
      const initialAllowanceMap = new Map(
        (overrideVariant?.allowances ?? []).map((allowance) => [
          allowance.budgetUid,
          requireMessage(
            allowance.additionalCaps,
            "Budget override allowance caps"),
        ]));
      const effectiveTargets = targets.map((target) =>
        create(TargetUsageCapsSchema, {
          participantUid: target.participant.participantUid,
          caps: overrideVariant === undefined
            ? target.effectiveCaps
            : intersectHostUsageCaps([
              target.runtime.finiteReservationCaps,
              ...target.reservations.map((reservation) => {
                const caps = requireMessage(
                  reservation.budget.caps,
                  "Budget.caps");
                const allowance = initialAllowanceMap.get(
                  reservation.budget.budgetUid);
                return create(UsageCapsSchema, {
                  ...(caps.maximumTokenCount === undefined
                    ? {}
                    : {
                      maximumTokenCount: caps.maximumTokenCount +
                        (allowance?.maximumTokenCount ?? 0n),
                    }),
                  ...(caps.maximumCost === undefined
                    ? {}
                    : {
                      maximumCost: create(MonetaryAmountSchema, {
                        currencyRef: caps.maximumCost.currencyRef,
                        amountMicros: caps.maximumCost.amountMicros +
                          (allowance?.maximumCost?.amountMicros ?? 0n),
                      }),
                    }),
                });
              }),
            ]),
        })
      );
      initialDispatch.effectiveUsageCaps = create(DispatchUsageCapsSchema, {
        ...(initialDispatch.requestedUsageCaps?.aggregateCaps === undefined
          ? {}
          : {
            aggregateCaps: clone(
              UsageCapsSchema,
              initialDispatch.requestedUsageCaps.aggregateCaps),
          }),
        targetCaps: effectiveTargets,
      });
      created.dispatch = clone(DispatchSchema, initialDispatch);
      let voiceRouteAskSpaceUid: string | undefined;
      let voiceRouteAskEnvelope: EventEnvelope | undefined;
      if (responseInput.kind === "answerVoiceRoute") {
        const { request, actor, committedCall } = responseInput;
        if (!this.voiceRouteAskOwner(request.askUid)) {
          throw new DurableLedgerInvariantError(
            "AnswerAsk is not owned by the Voice route runtime");
        }
        const ask = readRequired(this.#database, "asks", "ask_uid", request.askUid, AskSchema);
        if (ask.state !== AskState.PENDING) {
          throw new DurableAskAlreadyResolvedError(ask);
        }
        const context = this.voiceRouteAnswerContext(
          request.askUid,
          request.selectedOptionKey!);
        if (context === undefined || context.candidate.route === undefined) {
          throw new DurableLedgerInvariantError(
            "Voice route answer option is invalid");
        }
        const answerer = requireParticipant(this.#database, 
          ask.spaceUid,
          actor.participantUid);
        if (
          answerer.kind !== ParticipantKind.HUMAN ||
          answerer.deactivatedAt !== undefined ||
          answerer.principalUid !== actor.principalUid ||
          answerer.participantUid === ask.askingParticipantUid ||
          context.call.state !== VoiceCallState.AWAITING_ROUTE ||
          context.call.routingAskUid !== ask.askUid ||
          !equals(VoiceRouteSchema, context.candidate.route, committedCall.route!) ||
          context.call.callUid !== committedCall.callUid ||
          context.call.principalUid !== committedCall.principalUid ||
          context.call.participantUid !== committedCall.participantUid
        ) {
          throw new DurableLedgerInvariantError(
            "Voice route continuation is inconsistent");
        }
        const resolution = create(AskResolutionSchema, {
          outcome: {
            case: "answer",
            value: create(AskAnswerSchema, {
              selectedOptionKey: request.selectedOptionKey,
              answeringParticipantUid: actor.participantUid,
              answeringClientUid: actor.clientUid,
              committedMode: AnswerCommitMode.FORK_RESUME,
            }),
          },
          resolvedAt: clone(TimestampSchema, admittedAt),
        });
        voiceRouteAskSpaceUid = ask.spaceUid;
        voiceRouteAskEnvelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, ask.spaceUid, {
          participantUid: actor.participantUid,
          emittedAt: admittedAtDate,
          event: create(SpaceLedgerEventSchema, {
            event: {
              case: "askResolved",
              value: create(AskResolvedEventSchema, {
                askUid: ask.askUid,
                state: AskState.ANSWERED,
                resolution,
              }),
            },
          }),
        });
      }
      const envelopes: EventEnvelope[] = [];
      if (
        voiceRouteAskSpaceUid === spaceUid &&
        voiceRouteAskEnvelope !== undefined
      ) {
        envelopes.push(voiceRouteAskEnvelope);
      }
      const dispatchEnvelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, spaceUid, {
          ...append,
          event: createdEvent,
          emittedAt: admittedAtDate,
        });
      envelopes.push(dispatchEnvelope);
      for (const target of targets) {
        insertDispatchTargetAdmissionPlanInsideTransaction(this.#database, this.#budgetAdmissionRuntimePolicy, 
          initialDispatch.dispatchUid,
          target.turnUid,
          target.participant,
          target.runtime,
          target.reservations,
          admittedAt);
      }
      let finalDispatch = clone(DispatchSchema, initialDispatch);
      if (violations.length === 0) {
        if (aggregateReservation !== undefined) {
          insertDispatchAggregateReservationInsideTransaction(this.#database, this.#budgetAdmissionRuntimePolicy, 
            aggregateReservation,
            targets,
            admittedAt);
        }
        for (const target of targets) {
          for (const reservation of target.reservations) {
            insertBudgetReservationInsideTransaction(this.#database, 
              reservation,
              admittedAt);
          }
        }
      } else {
        if (blockedIdentity === undefined) {
          throw new DurableLedgerInvariantError(
            "Usage-only admission cannot produce Budget violations");
        }
        const controller = this.participantInSpace(
          spaceUid,
          blockedIdentity.controllerParticipantUid);
        if (
          controller === undefined ||
          controller.deactivatedAt !== undefined ||
          controller.kind !== ParticipantKind.HOSTED_AGENT ||
          targets.some((target) =>
            target.participant.participantUid === controller.participantUid
          )
        ) {
          throw new DurableLedgerInvariantError(
            "Budget controller is not an independent active hosted controller");
        }
        const exceeded = create(BudgetExceededSchema, {
          dispatchUid: initialDispatch.dispatchUid,
          askUid: blockedIdentity.askUid,
          violations,
        });
        const askTimeoutMs = 86_400_000n;
        const askExpiresAt = timestamp(
          new Date(admittedAtDate.getTime() + Number(askTimeoutMs)));
        const ask = create(AskSchema, {
          askUid: blockedIdentity.askUid,
          spaceUid,
          askingParticipantUid: controller.participantUid,
          dispatchUid: initialDispatch.dispatchUid,
          threadUid: initialDispatch.threadUid,
          kind: AskKind.BUDGET,
          state: AskState.PENDING,
          prompt: "Budget approval required",
          body: "This Dispatch exceeds one or more active Budgets.",
          options: [
            create(AskOptionSchema, {
              optionKey: "deny",
              label: "Deny",
              description: "Reject this Dispatch without executing it.",
              destructive: true,
            }),
            ...(overrideVariant === undefined
              ? []
              : [
                create(AskOptionSchema, {
                  optionKey: overrideVariant.optionKey,
                  label: "Approve once",
                  description:
                    "Allow only this Dispatch to use the displayed additional capacity.",
                }),
              ]),
          ],
          allowsFreeText: false,
          defaultOptionKey: "deny",
          timeoutMs: askTimeoutMs,
          expiryBehavior: AskExpiryBehavior.RESOLVE_DEFAULT,
          expiresAt: askExpiresAt,
          commitMode: AnswerCommitMode.FORK_RESUME,
          detail: {
            case: "budget",
            value: create(BudgetDetailSchema, {
              dispatchUid: initialDispatch.dispatchUid,
              exceeded,
              variants: overrideVariant === undefined
                ? []
                : [overrideVariant],
            }),
          },
          createdAt: clone(TimestampSchema, admittedAt),
        });
        envelopes.push(appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, spaceUid, {
          event: create(SpaceLedgerEventSchema, {
            event: {
              case: "askRaised",
              value: create(AskRaisedEventSchema, { ask }),
            },
          }),
          participantUid: controller.participantUid,
          emittedAt: admittedAtDate,
        }));
        finalDispatch.status = DispatchStatus.BLOCKED;
        finalDispatch.askUid = ask.askUid;
        envelopes.push(appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, spaceUid, {
          event: create(SpaceLedgerEventSchema, {
            event: {
              case: "dispatchStatusChanged",
              value: create(DispatchStatusChangedSchema, {
                dispatchUid: finalDispatch.dispatchUid,
                status: DispatchStatus.BLOCKED,
                targets: finalDispatch.targets.map((target) =>
                  clone(DispatchTargetSchema, target)
                ),
                askUid: ask.askUid,
              }),
            },
          }),
          participantUid: controller.participantUid,
          emittedAt: admittedAtDate,
        }));
      }
      validateDispatchAggregates(this.#database, spaceUid);
      const additionalBoardEnvelopes = afterDispatchCreated?.({
        dispatch: clone(DispatchSchema, finalDispatch),
        envelope: dispatchEnvelope,
        finalEnvelope: envelopes[envelopes.length - 1]!,
        admittedAt: clone(TimestampSchema, admittedAt),
        admittedAtDate,
      }) ?? [];
      let finalResponse:
        | CreateDispatchResponse
        | RegenerateTurnResponse
        | CommitPttResponse
        | AnswerAskResponse;
      let responseType: string;
      let responseBytes: Uint8Array;
      if (responseInput.kind === "create") {
        const value = create(CreateDispatchResponseSchema, {
          dispatch: finalDispatch,
        });
        finalResponse = value;
        responseType = CreateDispatchResponseSchema.typeName;
        responseBytes = canonicalProtoBytes(
          CreateDispatchResponseSchema,
          value);
      } else if (responseInput.kind === "regenerate") {
        const value = create(RegenerateTurnResponseSchema, {
          dispatch: finalDispatch,
        });
        finalResponse = value;
        responseType = RegenerateTurnResponseSchema.typeName;
        responseBytes = canonicalProtoBytes(
          RegenerateTurnResponseSchema,
          value);
      } else if (responseInput.kind === "commitPtt") {
        const call = clone(VoiceCallSchema, responseInput.call);
        const provenance = requireMessage(call.provenance, "VoiceCall.provenance");
        const message = canonicalProtoBytes(VoiceCallSchema, call);
        if (voiceIdentity === null) {
          this.#database.query(
            `INSERT INTO voice_calls(
               call_uid, principal_uid, participant_uid,
               originating_client_uid, capture_idempotency_key,
               state, message, cancel_reason_ref
             ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`).run(
            call.callUid,
            call.principalUid,
            call.participantUid,
            provenance.originatingClientUid,
            call.captureIdempotencyKey,
            call.state,
            message);
        } else {
          this.#database.query(
            `UPDATE voice_calls SET state = ?, message = ?
             WHERE call_uid = ? AND state = ?`).run(
            VoiceCallState.COMMITTED,
            message,
            call.callUid,
            VoiceCallState.CAPTURING);
        }
        const value = create(CommitPttResponseSchema, { call });
        finalResponse = value;
        responseType = CommitPttResponseSchema.typeName;
        responseBytes = canonicalProtoBytes(CommitPttResponseSchema, value);
      } else {
        const call = clone(VoiceCallSchema, responseInput.committedCall);
        const changed = this.#database.query(
          `UPDATE voice_calls SET state = ?, message = ?
           WHERE call_uid = ? AND state = ?`).run(
          VoiceCallState.COMMITTED,
          canonicalProtoBytes(VoiceCallSchema, call),
          call.callUid,
          VoiceCallState.AWAITING_ROUTE).changes;
        if (changed !== 1) {
          throw new DurableLedgerInvariantError(
            "VoiceCall cannot transition from awaiting route to committed");
        }
        const resolvedAsk = readRequired(this.#database, 
          "asks",
          "ask_uid",
          responseInput.request.askUid,
          AskSchema);
        const value = create(AnswerAskResponseSchema, { ask: resolvedAsk });
        finalResponse = value;
        responseType = AnswerAskResponseSchema.typeName;
        responseBytes = canonicalProtoBytes(AnswerAskResponseSchema, value);
      }
      this.#database.query(
        `INSERT INTO idempotency_results(
           principal_uid, method, idempotency_key, request, result_type, result
         ) VALUES (?, ?, ?, ?, ?, ?)`).run(
        idempotency.principalUid,
        idempotency.method,
        idempotency.key,
        requestBytes,
        responseType,
        responseBytes);
      return {
        response: finalResponse,
        envelopes,
        additionalBoardEnvelopes,
        voiceRouteAskSpaceUid,
        voiceRouteAskEnvelope,
        replayed: false,
      };
    });
    try {
      const result = transaction.immediate();
      if (!result.replayed && result.envelopes !== undefined) {
        this.#publishCommit(
          spaceUid,
          result.envelopes,
          result.additionalBoardEnvelopes);
        if (
          result.voiceRouteAskSpaceUid !== undefined &&
          result.voiceRouteAskSpaceUid !== spaceUid &&
          result.voiceRouteAskEnvelope !== undefined
        ) {
          this.#publishCommit(result.voiceRouteAskSpaceUid, [
            result.voiceRouteAskEnvelope,
          ]);
        }
      }
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  dispatchIdempotencyResult(idempotency: DurableIdempotencyKey): CreateDispatchResponse | undefined {
    return lg3DispatchIdempotencyResult(this.#lg3Value(), idempotency);
  }

  regenerateTurnIdempotencyResult(idempotency: DurableIdempotencyKey): RegenerateTurnResponse | undefined {
    return lg3RegenerateTurnIdempotencyResult(this.#lg3Value(), idempotency);
  }

  storedRegenerateTurnResult(idempotency: DurableIdempotencyKey): RegenerateTurnResponse | undefined {
    return lg3StoredRegenerateTurnResult(this.#lg3Value(), idempotency);
  }

  regenerateTurnIdempotent(
    spaceUid: string,
    append: DurableLedgerAppend,
    response: RegenerateTurnResponse,
    idempotency: DurableIdempotencyKey): IdempotentTurnRegenerationResult {
    requireUID(spaceUid, "space_uid");
    const event = append.event.event;
    if (
      event.case !== "dispatchCreated" ||
      event.value.dispatch === undefined ||
      event.value.inputTurn === undefined ||
      response.dispatch === undefined ||
      !equals(
        DispatchSchema,
        event.value.dispatch,
        response.dispatch)
    ) {
      throw new DurableLedgerInvariantError(
        "RegenerateTurn response must match its DispatchCreated event");
    }
    const regeneratedInputTurn = event.value.inputTurn;
    const transaction = this.#database.transaction(() => {
      const existing = idempotencyRow(this.#database, idempotency);
      if (existing !== null) {
        if (!sameRegenerateTurnRequest(existing.request, idempotency.requestBytes)) {
          throw new DurableLedgerInvariantError(
            "idempotency key was already used with a different request");
        }
        if (existing.result_type !== RegenerateTurnResponseSchema.typeName) {
          throw new DurableLedgerInvariantError(
            "stored RegenerateTurn idempotency result type is invalid");
        }
        return {
          response: fromBinary(RegenerateTurnResponseSchema, existing.result),
          replayed: true,
        } satisfies IdempotentTurnRegenerationResult;
      }

      requireMutableSpace(this.#database, spaceUid);
      if (append.participantUid === undefined) {
        throw new DurableLedgerInvariantError(
          "RegenerateTurn requires acting Participant attribution");
      }
      requireParticipant(this.#database, spaceUid, append.participantUid);
      const inputTurn = readRequired(this.#database, 
        "turns",
        "turn_uid",
        regeneratedInputTurn.turnUid,
        TurnSchema);
      requireSpace(inputTurn.spaceUid, spaceUid, "regenerated input Turn");
      if (!equals(TurnSchema, inputTurn, regeneratedInputTurn)) {
        throw new DurableLedgerInvariantError(
          "RegenerateTurn must reuse the immutable input Turn exactly");
      }
      if (inputTurn.dispatchUid === undefined) {
        throw new DurableLedgerInvariantError(
          "RegenerateTurn input Turn has no creating Dispatch");
      }
      const creatingDispatch = readRequired(this.#database, 
        "dispatches",
        "dispatch_uid",
        inputTurn.dispatchUid,
        DispatchSchema);
      requireSpace(creatingDispatch.spaceUid, spaceUid, "creating Dispatch");
      if (
        creatingDispatch.inputTurnUid !== inputTurn.turnUid ||
        creatingDispatch.threadUid !== inputTurn.threadUid ||
        !terminalDispatch(creatingDispatch.status)
      ) {
        throw new DurableLedgerInvariantError(
          "RegenerateTurn requires a terminal creating Dispatch with consistent topology");
      }
      for (const target of event.value.targetTurns) {
        const participant = requireParticipant(this.#database, spaceUid, target.participantUid);
        if (
          participant.kind !== ParticipantKind.HOSTED_AGENT ||
          participant.deactivatedAt !== undefined
        ) {
          throw new DurableLedgerInvariantError(
            "RegenerateTurn target must be an active hosted-agent Participant");
        }
      }

      const envelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, spaceUid, append);
      validateDispatchAggregates(this.#database, spaceUid);
      insertIdempotencyResult(this.#database, 
        idempotency,
        RegenerateTurnResponseSchema.typeName,
        toBinary(RegenerateTurnResponseSchema, response, {
          writeUnknownFields: false,
        }));
      return {
        response: clone(RegenerateTurnResponseSchema, response),
        envelope,
        replayed: false,
      } satisfies IdempotentTurnRegenerationResult;
    });
    try {
      const result = transaction.immediate();
      if (!result.replayed && result.envelope !== undefined) {
        this.#publishCommit(spaceUid, [result.envelope]);
      }
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  setAnnotation(
    turnUid: string,
    kind: AnnotationKind,
    active: boolean,
    reaction: string | undefined,
    actorParticipantUid: string,
    emittedAt?: Date): DurableAnnotationUpdateResult {
    requireUID(turnUid, "turn_uid");
    requireUID(actorParticipantUid, "actor participant_uid");
    validateAnnotationInput(kind, reaction);
    const transaction = this.#database.transaction(() => {
      const turn = readRequired(this.#database, "turns", "turn_uid", turnUid, TurnSchema);
      requireMutableSpace(this.#database, turn.spaceUid);
      requireParticipant(this.#database, turn.spaceUid, actorParticipantUid);
      const participantKey = kind === AnnotationKind.PIN ? "" : actorParticipantUid;
      const reactionKey = kind === AnnotationKind.PIN ? "" : `\u0001${reaction!}`;
      const row = this.#database
        .query(
          "SELECT message FROM annotations WHERE turn_uid = ? AND kind = ? AND participant_uid = ? AND reaction_key = ?")
        .get(turnUid, kind, participantKey, reactionKey) as { message: SQLiteBlob } | null;
      const existing = row === null
        ? undefined
        : fromBinary(AnnotationSchema, row.message);
      if ((active && existing !== undefined) || (!active && existing === undefined)) {
        return {
          response: annotationResponse(this.#database, turnUid),
        } satisfies DurableAnnotationUpdateResult;
      }
      const annotation = existing ?? create(AnnotationSchema, {
        turnUid,
        kind,
        participantUid: actorParticipantUid,
        reaction,
        createdAt: timestamp(emittedAt ?? this.#clock()),
      });
      const envelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, turn.spaceUid, {
        participantUid: actorParticipantUid,
        ...(emittedAt === undefined ? {} : { emittedAt }),
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "annotationChanged",
            value: create(AnnotationChangedSchema, { annotation, active }),
          },
        }),
      });
      return {
        response: annotationResponse(this.#database, turnUid),
        envelope,
      } satisfies DurableAnnotationUpdateResult;
    });
    try {
      const result = transaction.immediate();
      if (result.envelope !== undefined) {
        this.#publishCommit(result.envelope.stream!.scopeUid, [result.envelope]);
      }
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  createThreadIdempotencyResult(idempotency: DurableIdempotencyKey): CreateThreadResponse | undefined {
    return lg3CreateThreadIdempotencyResult(this.#lg3Value(), idempotency);
  }

  createThreadIdempotent(
    thread: Thread,
    actorParticipantUid: string,
    response: CreateThreadResponse,
    idempotency: DurableIdempotencyKey,
    emittedAt?: Date): IdempotentThreadCreationResult {
    requireUID(thread.threadUid, "thread_uid");
    requireUID(thread.spaceUid, "Thread.space_uid");
    requireUID(actorParticipantUid, "actor participant_uid");
    if (
      response.thread === undefined ||
      !equals(ThreadSchema, thread, response.thread)
    ) {
      throw new DurableLedgerInvariantError(
        "CreateThread response must match its ThreadCreated event");
    }
    const transaction = this.#database.transaction(() => {
      const existing = idempotencyRow(this.#database, idempotency);
      if (existing !== null) {
        if (!sameCreateThreadRequest(existing.request, idempotency.requestBytes)) {
          throw new DurableLedgerInvariantError(
            "idempotency key was already used with a different request");
        }
        if (existing.result_type !== CreateThreadResponseSchema.typeName) {
          throw new DurableLedgerInvariantError(
            "stored CreateThread idempotency result type is invalid");
        }
        return {
          response: fromBinary(CreateThreadResponseSchema, existing.result),
          replayed: true,
        } satisfies IdempotentThreadCreationResult;
      }
      requireMutableSpace(this.#database, thread.spaceUid);
      if (thread.createdByParticipantUid !== actorParticipantUid) {
        throw new DurableLedgerInvariantError(
          "Thread creator attribution must match the acting Participant");
      }
      if (thread.originTurnUid !== undefined) {
        const origin = readRequired(this.#database, 
          "turns",
          "turn_uid",
          thread.originTurnUid,
          TurnSchema);
        requireSpace(origin.spaceUid, thread.spaceUid, "origin Turn");
      }
      const envelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, thread.spaceUid, {
        participantUid: actorParticipantUid,
        ...(emittedAt === undefined ? {} : { emittedAt }),
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "threadCreated",
            value: create(ThreadCreatedSchema, { thread }),
          },
        }),
      });
      insertIdempotencyResult(this.#database, 
        idempotency,
        CreateThreadResponseSchema.typeName,
        toBinary(CreateThreadResponseSchema, response, {
          writeUnknownFields: false,
        }));
      return {
        response: clone(CreateThreadResponseSchema, response),
        envelope,
        replayed: false,
      } satisfies IdempotentThreadCreationResult;
    });
    try {
      const result = transaction.immediate();
      if (!result.replayed && result.envelope !== undefined) {
        this.#publishCommit(thread.spaceUid, [result.envelope]);
      }
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  updateThread(
    threadUid: string,
    update: { readonly title?: string; readonly status?: ThreadStatus },
    actorParticipantUid: string,
    emittedAt?: Date): DurableThreadUpdateResult {
    requireUID(threadUid, "thread_uid");
    requireUID(actorParticipantUid, "actor participant_uid");
    if (update.title === undefined && update.status === undefined) {
      throw new DurableLedgerInvariantError(
        "UpdateThread requires at least one field");
    }
    if (update.title !== undefined && update.title.trim().length === 0) {
      throw new DurableLedgerInvariantError("Thread title must not be empty");
    }
    if (
      update.status !== undefined &&
      ![
        ThreadStatus.ACTIVE,
        ThreadStatus.RESOLVED,
        ThreadStatus.ARCHIVED,
      ].includes(update.status)
    ) {
      throw new DurableLedgerInvariantError("Thread status is invalid");
    }
    const transaction = this.#database.transaction(() => {
      const current = readRequired(this.#database, 
        "threads",
        "thread_uid",
        threadUid,
        ThreadSchema);
      requireMutableSpace(this.#database, current.spaceUid);
      const next = clone(ThreadSchema, current);
      if (update.title !== undefined) next.title = update.title;
      if (update.status !== undefined) next.status = update.status;
      if (equals(ThreadSchema, current, next)) {
        return { thread: current } satisfies DurableThreadUpdateResult;
      }
      next.updatedAt = timestamp(emittedAt ?? this.#clock());
      const envelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, current.spaceUid, {
        participantUid: actorParticipantUid,
        ...(emittedAt === undefined ? {} : { emittedAt }),
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "threadUpdated",
            value: create(ThreadUpdatedSchema, { thread: next }),
          },
        }),
      });
      return { thread: next, envelope } satisfies DurableThreadUpdateResult;
    });
    try {
      const result = transaction.immediate();
      if (result.envelope !== undefined) {
        const spaceUid = result.thread.spaceUid;
        this.#publishCommit(spaceUid, [result.envelope]);
      }
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  updateSpace(
    spaceUid: string,
    update: { readonly name?: string; readonly archive?: true },
    actorParticipantUid: string,
    emittedAt?: Date): DurableSpaceUpdateResult {
    requireUID(spaceUid, "space_uid");
    requireUID(actorParticipantUid, "actor participant_uid");
    if (update.name === undefined && update.archive !== true) {
      throw new DurableLedgerInvariantError(
        "UpdateSpace requires at least one field");
    }
    if (update.name !== undefined && update.name.trim().length === 0) {
      throw new DurableLedgerInvariantError("Space name must not be empty");
    }
    const transaction = this.#database.transaction(() => {
      const current = requireLiveSpace(this.#database, spaceUid);
      if (current.status !== SpaceStatus.ACTIVE) {
        throw new DurableLedgerInvariantError("Space is not active");
      }
      requireParticipant(this.#database, spaceUid, actorParticipantUid);
      const next = clone(SpaceSchema, current);
      if (update.name !== undefined) next.name = update.name;
      const archive = update.archive === true;
      if (!archive && equals(SpaceSchema, current, next)) {
        return { space: current } satisfies DurableSpaceUpdateResult;
      }
      const changedAt = emittedAt ?? this.#clock();
      next.updatedAt = timestamp(changedAt);
      let envelope: EventEnvelope | undefined;
      let memoryEnvelopes: readonly EventEnvelope[] | undefined;
      let boardEnvelopes: readonly EventEnvelope[] | undefined;
      if (archive) {
        requireNoLiveProducers(this.#database, spaceUid);
        memoryEnvelopes = [
          ...materializeExpiredMemoryInsideTransaction(this.#database, spaceUid, changedAt),
          appendMemoryStreamEndInsideTransaction(this.#database, 
            spaceUid,
            actorParticipantUid,
            changedAt,
            "space_archived"),
        ];
        next.status = SpaceStatus.ARCHIVED;
        next.archivedAt = timestamp(changedAt);
        updateEntity(this.#database, 
          "spaces",
          "space_uid",
          spaceUid,
          SpaceSchema,
          next);
        envelope = appendStreamEndInsideTransaction(this.#database, 
          spaceUid,
          actorParticipantUid,
          changedAt,
          "space_archived");
        boardEnvelopes = [
          appendBoardStreamEndInsideTransaction(this.#database, this.#boardEventMaxFrameBytes, 
            spaceUid,
            actorParticipantUid,
            changedAt,
            "space_archived"),
        ];
      } else {
        updateEntity(this.#database, 
          "spaces",
          "space_uid",
          spaceUid,
          SpaceSchema,
          next);
      }
      return {
        space: next,
        ...(envelope === undefined ? {} : { envelope }),
        ...(memoryEnvelopes === undefined ? {} : { memoryEnvelopes }),
        ...(boardEnvelopes === undefined ? {} : { boardEnvelopes }),
      } satisfies DurableSpaceUpdateResult;
    });
    try {
      const result = transaction.immediate();
      if (result.envelope !== undefined) {
        this.#publishCommit(spaceUid, [result.envelope]);
      }
      if (result.memoryEnvelopes !== undefined) {
        this.#publishMemoryCommit(spaceUid, result.memoryEnvelopes);
      }
      if (result.boardEnvelopes !== undefined) {
        this.#publishBoardCommit(spaceUid, result.boardEnvelopes);
      }
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  deleteSpaceIdempotencyResult(idempotency: DurableIdempotencyKey): DeleteSpaceResponse | undefined {
    return lg3DeleteSpaceIdempotencyResult(this.#lg3Value(), idempotency);
  }

  deleteSpaceIdempotent(spaceUid: string, deletedAt: Date, idempotency: DurableIdempotencyKey): IdempotentSpaceDeletionResult {
    return lg3DeleteSpaceIdempotent(this.#lg3Value(), spaceUid, deletedAt, idempotency);
  }

  append(spaceUid: string, append: DurableLedgerAppend): EventEnvelope {
    return this.appendBatch(spaceUid, [append])[0]!;
  }

  admitParticipant(spaceUid: string, participant: Participant): void {
    return lg3AdmitParticipant(this.#lg3Value(), spaceUid, participant);
  }

  appendBatch(
    spaceUid: string,
    appends: readonly DurableLedgerAppend[]): readonly EventEnvelope[] {
    requireUID(spaceUid, "space_uid");
    if (appends.length === 0) {
      throw new DurableLedgerInvariantError("append batch must not be empty");
    }
    const transaction = this.#database.transaction(() => {
      const envelopes = appends.map((append) =>
        appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, spaceUid, append));
      validateDispatchAggregates(this.#database, spaceUid);
      return envelopes;
    });
    try {
      const envelopes = transaction.immediate();
      this.#publishCommit(spaceUid, envelopes);
      return envelopes;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  wireAskOwner(askUid: string): DurableWireAskOwner | undefined {
    return lg3WireAskOwner(this.#lg3Value(), askUid);
  }

  listPendingWireAskDeadlines(): readonly DurableWireAskDeadline[] {
    return lg3ListPendingWireAskDeadlines(this.#lg3Value());
  }

  expireWireAskIfDue(askUid: string, at?: Date): Ask | undefined {
    requireTypedUID(askUid, "ask", "wire Ask ask_uid");
    const transaction = this.#database.transaction(() => {
      if (this.wireAskOwner(askUid) === undefined) {
        throw new DurableLedgerInvariantError(
          "Ask is not owned by the wire Ask runtime");
      }
      const ask = readRequired(this.#database, "asks", "ask_uid", askUid, AskSchema);
      if (ask.state !== AskState.PENDING) {
        return {
          ask,
          envelope: undefined,
          attentionSequence: undefined,
        };
      }
      const resolved = this.#resolveDueWireAskInsideTransaction(
        ask,
        at ?? this.trustedNow());
      return resolved === undefined
        ? {
          ask,
          envelope: undefined,
          attentionSequence: undefined,
        }
        : resolved;
    });
    try {
      const result = transaction.immediate();
      if (result.envelope !== undefined) {
        this.#publishCommit(result.ask.spaceUid, [result.envelope]);
        this.#publishAttentionChange(result.attentionSequence!);
      }
      return result.ask;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  raiseWireAskIdempotent(
    request: RaiseAskRequest,
    allocateAskUid: () => string,
    actor: DurableWireAskActor): DurableWireAskMutationResult<RaiseAskResponse> {
    if (typeof allocateAskUid !== "function") {
      throw new DurableLedgerInvariantError(
        "wire Ask UID allocator is invalid");
    }
    requireTypedUID(actor.principalUid, "pri", "wire Ask principal_uid");
    requireTypedUID(actor.participantUid, "prt", "wire Ask participant_uid");
    requireTypedUID(actor.sessionUid, "ses", "wire Ask session_uid");
    if (actor.clientUid !== undefined) {
      requireTypedUID(actor.clientUid, "clt", "wire Ask client_uid");
    }
    const requestBytes = canonicalProtoBytes(RaiseAskRequestSchema, request);
    const idempotency: DurableIdempotencyKey = {
      principalUid: actor.principalUid,
      method: RaiseAskRequestSchema.typeName,
      key: request.idempotencyKey,
      requestBytes,
    };
    requireUID(request.idempotencyKey, "wire Ask idempotency_key");

    const transaction = this.#database.transaction(() => {
      const existing = idempotencyRow(this.#database, idempotency);
      if (existing !== null) {
        requireMatchingIdempotency(existing,
          idempotency,
          RaiseAskResponseSchema.typeName);
        const response = decodeStoredCanonical(
          RaiseAskResponseSchema,
          existing.result,
          "stored wire RaiseAsk response is invalid");
        const ask = requireMessage(response.ask, "wire RaiseAsk response Ask");
        const owner = this.wireAskOwner(ask.askUid);
        if (
          owner?.principalUid !== actor.principalUid ||
          owner.participantUid !== ask.askingParticipantUid
        ) {
          throw new DurableLedgerInvariantError(
            "stored wire RaiseAsk owner is inconsistent");
        }
        return {
          response,
          replayed: true as const,
          envelope: undefined,
          attentionSequence: undefined,
        };
      }
      if (
        request.kind !== AskKind.QUESTION &&
        request.kind !== AskKind.CONFIRMATION &&
        request.kind !== AskKind.INPUT
      ) {
        throw new DurableLedgerInvariantError(
          "wire RaiseAsk kind is not externally ownable");
      }
      if (
        request.detail.case !== undefined &&
        request.detail.case !== "extension"
      ) {
        throw new DurableLedgerInvariantError(
          "wire RaiseAsk detail is controller-owned");
      }
      if (request.commitMode !== AnswerCommitMode.FORK_RESUME) {
        throw new DurableLedgerInvariantError(
          "wire RaiseAsk requires FORK_RESUME");
      }
      const participant = requireParticipant(this.#database, 
        request.spaceUid,
        actor.participantUid);
      if (
        participant.kind !== ParticipantKind.HUMAN ||
        participant.deactivatedAt !== undefined ||
        participant.principalUid !== actor.principalUid
      ) {
        throw new DurableLedgerInvariantError(
          "wire RaiseAsk requires its active human Principal participant");
      }
      const thread = readRequired(this.#database, 
        "threads",
        "thread_uid",
        request.threadUid,
        ThreadSchema);
      if (
        thread.spaceUid !== request.spaceUid ||
        thread.status !== ThreadStatus.ACTIVE
      ) {
        throw new DurableLedgerInvariantError(
          "wire RaiseAsk Thread is not active in the Space");
      }
      const acceptedAt = this.trustedNow();
      const createdAt = timestamp(acceptedAt);
      let expiresAt: MessageShape<typeof TimestampSchema> | undefined;
      if (request.timeoutMs !== undefined) {
        if (
          request.timeoutMs === 0n ||
          request.timeoutMs > BigInt(Number.MAX_SAFE_INTEGER)
        ) {
          throw new DurableLedgerInvariantError(
            "wire RaiseAsk timeout is invalid");
        }
        const expiresAtDate = new Date(
          acceptedAt.getTime() + Number(request.timeoutMs));
        if (!Number.isFinite(expiresAtDate.getTime())) {
          throw new DurableLedgerInvariantError(
            "wire RaiseAsk timeout is invalid");
        }
        expiresAt = timestamp(expiresAtDate);
      }
      const candidateAskUid = allocateAskUid();
      requireTypedUID(candidateAskUid, "ask", "wire Ask candidate ask_uid");
      const ask = create(AskSchema, {
        askUid: candidateAskUid,
        spaceUid: request.spaceUid,
        threadUid: request.threadUid,
        askingParticipantUid: actor.participantUid,
        turnUid: request.turnUid,
        dispatchUid: request.dispatchUid,
        kind: request.kind,
        state: AskState.PENDING,
        prompt: request.prompt,
        body: request.body,
        options: request.options.map((option) =>
          clone(AskOptionSchema, option)
        ),
        allowsFreeText: request.allowsFreeText,
        defaultOptionKey: request.defaultOptionKey,
        timeoutMs: request.timeoutMs,
        expiryBehavior: request.expiryBehavior,
        expiresAt,
        commitMode: AnswerCommitMode.FORK_RESUME,
        ...(request.detail.case === undefined
          ? {}
          : {
            detail: {
              case: "extension" as const,
              value: clone(ExtensionDetailSchema, request.detail.value),
            },
          }),
        createdAt,
      });
      const envelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, request.spaceUid, {
        participantUid: actor.participantUid,
        emittedAt: acceptedAt,
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "askRaised",
            value: create(AskRaisedEventSchema, { ask }),
          },
        }),
      });
      const projectedAsk = readRequired(this.#database, 
        "asks",
        "ask_uid",
        candidateAskUid,
        AskSchema);
      const response = create(RaiseAskResponseSchema, {
        ask: projectedAsk,
      });
      this.#database.query(
        `INSERT INTO wire_ask_owners(
           ask_uid, space_uid, thread_uid, owner_principal_uid,
           owner_participant_uid, accepted_session_uid,
           accepted_client_uid, raise_idempotency_key,
           raise_request_sha256, raised_space_seq, accepted_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        projectedAsk.askUid,
        projectedAsk.spaceUid,
        projectedAsk.threadUid,
        actor.principalUid,
        actor.participantUid,
        actor.sessionUid,
        actor.clientUid ?? null,
        request.idempotencyKey,
        sha256(requestBytes),
        encodeSequence(envelope.seq),
        canonicalProtoBytes(TimestampSchema, createdAt));
      insertIdempotencyResult(this.#database, 
        idempotency,
        RaiseAskResponseSchema.typeName,
        canonicalProtoBytes(RaiseAskResponseSchema, response));
      return {
        response,
        replayed: false as const,
        envelope,
        attentionSequence: this.#advanceAttentionSequenceInsideTransaction(),
      };
    });
    try {
      const result = transaction.immediate();
      if (!result.replayed) {
        this.#publishCommit(request.spaceUid, [result.envelope!]);
        this.#publishAttentionChange(result.attentionSequence!);
      }
      return {
        response: result.response,
        replayed: result.replayed,
      };
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  answerWireAskIdempotent(
    request: AnswerAskRequest,
    actor: DurableWireAskActor): DurableWireAskMutationResult<AnswerAskResponse> {
    requireTypedUID(actor.principalUid, "pri", "wire Ask principal_uid");
    requireTypedUID(actor.participantUid, "prt", "wire Ask participant_uid");
    requireTypedUID(actor.sessionUid, "ses", "wire Ask session_uid");
    if (actor.clientUid !== undefined) {
      requireTypedUID(actor.clientUid, "clt", "wire Ask client_uid");
    }
    const requestBytes = canonicalProtoBytes(AnswerAskRequestSchema, request);
    const idempotency: DurableIdempotencyKey = {
      principalUid: actor.principalUid,
      method: AnswerAskRequestSchema.typeName,
      key: request.idempotencyKey,
      requestBytes,
    };
    requireUID(request.idempotencyKey, "wire Ask idempotency_key");

    const transaction = this.#database.transaction(() => {
      const existing = idempotencyRow(this.#database, idempotency);
      if (existing !== null) {
        requireMatchingIdempotency(existing,
          idempotency,
          AnswerAskResponseSchema.typeName);
        const response = decodeStoredCanonical(
          AnswerAskResponseSchema,
          existing.result,
          "stored wire AnswerAsk response is invalid");
        const ask = requireMessage(response.ask, "wire AnswerAsk response Ask");
        if (this.wireAskOwner(ask.askUid) === undefined) {
          throw new DurableLedgerInvariantError(
            "stored wire AnswerAsk owner is missing");
        }
        return {
          case: "response" as const,
          response,
          replayed: true as const,
          envelope: undefined,
          attentionSequence: undefined,
        };
      }
      if (this.wireAskOwner(request.askUid) === undefined) {
        throw new DurableLedgerInvariantError(
          "AnswerAsk is not owned by the wire Ask runtime");
      }
      const ask = readRequired(this.#database, 
        "asks",
        "ask_uid",
        request.askUid,
        AskSchema);
      if (ask.state !== AskState.PENDING) {
        throw new DurableAskAlreadyResolvedError(ask);
      }
      const at = this.trustedNow();
      const expired = this.#resolveDueWireAskInsideTransaction(ask, at);
      if (expired !== undefined) {
        return { case: "expired" as const, ...expired };
      }
      const participant = requireParticipant(this.#database, 
        ask.spaceUid,
        actor.participantUid);
      if (
        participant.kind !== ParticipantKind.HUMAN ||
        participant.deactivatedAt !== undefined ||
        participant.principalUid !== actor.principalUid ||
        actor.participantUid === ask.askingParticipantUid
      ) {
        throw new DurableLedgerInvariantError(
          "wire AnswerAsk requires a different active human participant");
      }
      if (
        request.detail.case === "grant" ||
        request.detail.case === "autonomy"
      ) {
        throw new DurableLedgerInvariantError(
          "wire AnswerAsk detail is controller-owned");
      }
      const resolution = create(AskResolutionSchema, {
        outcome: {
          case: "answer",
          value: create(AskAnswerSchema, {
            selectedOptionKey: request.selectedOptionKey,
            text: request.text,
            answeringParticipantUid: actor.participantUid,
            answeringClientUid: actor.clientUid,
            committedMode: AnswerCommitMode.FORK_RESUME,
          }),
        },
        resolvedAt: timestamp(at),
      });
      const envelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, ask.spaceUid, {
        participantUid: actor.participantUid,
        emittedAt: at,
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "askResolved",
            value: create(AskResolvedEventSchema, {
              askUid: ask.askUid,
              state: AskState.ANSWERED,
              resolution,
            }),
          },
        }),
      });
      const resolvedAsk = readRequired(this.#database, 
        "asks",
        "ask_uid",
        ask.askUid,
        AskSchema);
      const response = create(AnswerAskResponseSchema, {
        ask: resolvedAsk,
      });
      insertIdempotencyResult(this.#database, 
        idempotency,
        AnswerAskResponseSchema.typeName,
        canonicalProtoBytes(AnswerAskResponseSchema, response));
      return {
        case: "response" as const,
        response,
        replayed: false as const,
        envelope,
        attentionSequence: this.#advanceAttentionSequenceInsideTransaction(),
      };
    });
    try {
      const result = transaction.immediate();
      if (result.case === "expired") {
        this.#publishCommit(result.ask.spaceUid, [result.envelope]);
        this.#publishAttentionChange(result.attentionSequence);
        throw new DurableAskAlreadyResolvedError(result.ask);
      }
      if (!result.replayed) {
        this.#publishCommit(result.response.ask!.spaceUid, [result.envelope!]);
        this.#publishAttentionChange(result.attentionSequence!);
      }
      return {
        response: result.response,
        replayed: result.replayed,
      };
    } catch (error) {
      if (error instanceof DurableAskAlreadyResolvedError) throw error;
      throw normalizeSQLiteError(error);
    }
  }

  cancelWireAskIdempotent(
    request: CancelAskRequest,
    actor: DurableWireAskActor): DurableWireAskMutationResult<CancelAskResponse> {
    requireTypedUID(actor.principalUid, "pri", "wire Ask principal_uid");
    requireTypedUID(actor.participantUid, "prt", "wire Ask participant_uid");
    requireTypedUID(actor.sessionUid, "ses", "wire Ask session_uid");
    if (actor.clientUid !== undefined) {
      requireTypedUID(actor.clientUid, "clt", "wire Ask client_uid");
    }
    const requestBytes = canonicalProtoBytes(CancelAskRequestSchema, request);
    const idempotency: DurableIdempotencyKey = {
      principalUid: actor.principalUid,
      method: CancelAskRequestSchema.typeName,
      key: request.idempotencyKey,
      requestBytes,
    };
    requireUID(request.idempotencyKey, "wire Ask idempotency_key");

    const transaction = this.#database.transaction(() => {
      const existing = idempotencyRow(this.#database, idempotency);
      if (existing !== null) {
        requireMatchingIdempotency(existing,
          idempotency,
          CancelAskResponseSchema.typeName);
        const response = decodeStoredCanonical(
          CancelAskResponseSchema,
          existing.result,
          "stored wire CancelAsk response is invalid");
        const ask = requireMessage(response.ask, "wire CancelAsk response Ask");
        const owner = this.wireAskOwner(ask.askUid);
        if (
          owner?.principalUid !== actor.principalUid ||
          owner.participantUid !== actor.participantUid
        ) {
          throw new DurableLedgerInvariantError(
            "stored wire CancelAsk owner is inconsistent");
        }
        return {
          case: "response" as const,
          response,
          replayed: true as const,
          envelope: undefined,
          attentionSequence: undefined,
        };
      }
      const owner = this.wireAskOwner(request.askUid);
      if (
        owner === undefined ||
        owner.principalUid !== actor.principalUid ||
        owner.participantUid !== actor.participantUid
      ) {
        throw new DurableLedgerInvariantError(
          "wire CancelAsk requires the exact raising participant");
      }
      const ask = readRequired(this.#database, 
        "asks",
        "ask_uid",
        request.askUid,
        AskSchema);
      if (ask.state !== AskState.PENDING) {
        throw new DurableAskAlreadyResolvedError(ask);
      }
      const participant = requireParticipant(this.#database, 
        ask.spaceUid,
        actor.participantUid);
      if (
        participant.deactivatedAt !== undefined ||
        participant.principalUid !== actor.principalUid
      ) {
        throw new DurableLedgerInvariantError(
          "wire CancelAsk owner is not active in the Space");
      }
      const at = this.trustedNow();
      const expired = this.#resolveDueWireAskInsideTransaction(ask, at);
      if (expired !== undefined) {
        return { case: "expired" as const, ...expired };
      }
      if (
        (request.reason === "superseded") !==
          (request.supersededByAskUid !== undefined)
      ) {
        throw new DurableLedgerInvariantError(
          "wire CancelAsk supersession shape is invalid");
      }
      if (request.supersededByAskUid !== undefined) {
        if (request.supersededByAskUid === request.askUid) {
          throw new DurableLedgerInvariantError(
            "wire CancelAsk cannot supersede itself");
        }
        const successor = readRequired(this.#database, 
          "asks",
          "ask_uid",
          request.supersededByAskUid,
          AskSchema);
        const successorOwner = this.wireAskOwner(successor.askUid);
        if (
          successor.state !== AskState.PENDING ||
          successor.spaceUid !== ask.spaceUid ||
          successor.threadUid !== ask.threadUid ||
          successorOwner?.principalUid !== owner.principalUid ||
          successorOwner.participantUid !== owner.participantUid
        ) {
          throw new DurableLedgerInvariantError(
            "wire CancelAsk successor is incompatible");
        }
      }
      const resolution = create(AskResolutionSchema, {
        outcome: {
          case: "cancellation",
          value: create(AskCancellationSchema, {
            reason: request.reason,
            supersededByAskUid: request.supersededByAskUid,
          }),
        },
        resolvedAt: timestamp(at),
      });
      const envelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, ask.spaceUid, {
        participantUid: actor.participantUid,
        emittedAt: at,
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "askResolved",
            value: create(AskResolvedEventSchema, {
              askUid: ask.askUid,
              state: AskState.CANCELLED,
              resolution,
            }),
          },
        }),
      });
      const resolvedAsk = readRequired(this.#database, 
        "asks",
        "ask_uid",
        ask.askUid,
        AskSchema);
      const response = create(CancelAskResponseSchema, {
        ask: resolvedAsk,
      });
      insertIdempotencyResult(this.#database, 
        idempotency,
        CancelAskResponseSchema.typeName,
        canonicalProtoBytes(CancelAskResponseSchema, response));
      return {
        case: "response" as const,
        response,
        replayed: false as const,
        envelope,
        attentionSequence: this.#advanceAttentionSequenceInsideTransaction(),
      };
    });
    try {
      const result = transaction.immediate();
      if (result.case === "expired") {
        this.#publishCommit(result.ask.spaceUid, [result.envelope]);
        this.#publishAttentionChange(result.attentionSequence);
        throw new DurableAskAlreadyResolvedError(result.ask);
      }
      if (!result.replayed) {
        this.#publishCommit(result.response.ask!.spaceUid, [result.envelope!]);
        this.#publishAttentionChange(result.attentionSequence!);
      }
      return {
        response: result.response,
        replayed: result.replayed,
      };
    } catch (error) {
      if (error instanceof DurableAskAlreadyResolvedError) throw error;
      throw normalizeSQLiteError(error);
    }
  }

  #resolveDueWireAskInsideTransaction(ask: Ask, at: Date): {
    readonly ask: Ask;
    readonly envelope: EventEnvelope;
    readonly attentionSequence: bigint;
  } | undefined {
    return lg3ResolveDueWireAskInsideTransaction(this.#lg3Value(), ask, at);
  }

  /** Stores one immutable, signed AGENT_TURN token beside its mutable Host CAS state. */
  issueAgentTurnExecutionLease(
    lease: ExecutionLease,
    agentSession: AgentSession,
    materializedContext: MaterializedExecutionContext): ExecutionLease {
    validateAgentTurnLeaseShape(lease);
    if (lease.predecessorExecutionLeaseUid !== undefined) {
      throw new DurableLedgerInvariantError(
        "initial AGENT_TURN lease cannot name a predecessor");
    }
    validateAgentSessionShape(agentSession);
    const trustedNow = this.#clock();
    const now = timestamp(trustedNow);
    if (
      lease.issuedAt === undefined ||
      lease.expiresAt === undefined ||
      compareTimestamps(lease.expiresAt, lease.issuedAt) <= 0 ||
      compareTimestamps(lease.expiresAt, now) <= 0
    ) {
      throw new DurableLedgerInvariantError("ExecutionLease expiry must follow issuance and be in the future");
    }
    if (
      lease.agentSessionUid !== agentSession.agentSessionUid ||
      lease.participantUid !== agentSession.participantUid
    ) {
      throw new DurableLedgerInvariantError("ExecutionLease and AgentSession attribution differ");
    }

    const transaction = this.#database.transaction(() => {
      let createdSession = false;
      const turn = readRequired(this.#database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
      const participant = readRequired(this.#database, 
        "participants",
        "participant_uid",
        lease.participantUid,
        ParticipantSchema);
      const dispatch = readRequired(this.#database, 
        "dispatches",
        "dispatch_uid",
        lease.dispatchUid!,
        DispatchSchema);
      validateDispatchLeaseTarget(turn, participant, dispatch, agentSession, lease);
      const autonomyAuthority = this.#validateAutonomyLeaseAuthority(
        lease,
        agentSession,
        turn,
        dispatch,
        trustedNow);
      const materializedContextBytes = this.#validateMaterializedExecutionContext(
        lease,
        agentSession,
        dispatch,
        materializedContext);
      const existingSession = this.#database.query(
        "SELECT message FROM agent_sessions WHERE agent_session_uid = ?").get(agentSession.agentSessionUid) as { message: SQLiteBlob } | null;
      if (existingSession === null) {
        const stateChangedAt = requireMessage(
          agentSession.updatedAt,
          "AgentSession.updated_at");
        this.#database.query(
          "INSERT INTO agent_sessions(agent_session_uid, space_uid, thread_uid, message) VALUES (?, ?, ?, ?)").run(
          agentSession.agentSessionUid,
          agentSession.spaceUid,
          agentSession.threadUid,
          toBinary(AgentSessionSchema, agentSession, { writeUnknownFields: false }));
        this.#database.query(
          `INSERT INTO agent_session_attention_states(
             agent_session_uid, state, state_changed_at
           ) VALUES (?, ?, ?)`).run(
          agentSession.agentSessionUid,
          agentSession.state,
          canonicalProtoBytes(TimestampSchema, stateChangedAt));
        createdSession = true;
      } else {
        const stored = fromBinary(AgentSessionSchema, existingSession.message);
        if (
          stored.spaceUid !== agentSession.spaceUid ||
          stored.threadUid !== agentSession.threadUid ||
          stored.participantUid !== agentSession.participantUid ||
          stored.agentUid !== agentSession.agentUid ||
          stored.harnessRef !== agentSession.harnessRef ||
          stored.providerRef !== agentSession.providerRef ||
          stored.modelRef !== agentSession.modelRef ||
          stored.providerSessionRef !== agentSession.providerSessionRef ||
          stored.providerSessionPersistence !== agentSession.providerSessionPersistence ||
          stored.providerStateRef !== agentSession.providerStateRef ||
          stored.workspaceCheckoutUid !== agentSession.workspaceCheckoutUid ||
          stored.state === AgentSessionState.COMPLETED ||
          stored.state === AgentSessionState.FAILED ||
          stored.state === AgentSessionState.ARCHIVED
        ) {
          throw new DurableLedgerInvariantError("AGENT_TURN lease cannot replace AgentSession identity or revive a terminal session");
        }
      }
      const pricingBasis = resolveInitialUsagePricingBasis(this.#usagePricingCatalog, 
        lease,
        agentSession);
      const budgetAdmission = lg3AdmitExecutionLeaseBudgetIssuance(this.#lg3Value(),
        lease,
        agentSession);
      if (
        (
          budgetAdmission.bindings.length > 0 ||
          budgetAdmission.aggregateBindings.length > 0
        ) &&
        lease.authority?.obligations?.reportUsage !== true
      ) {
        throw new DurableLedgerInvariantError(
          "usage-capped ExecutionLease must require structured usage reporting");
      }
      if (
        budgetAdmission.pricingBasisSha256 !== undefined &&
        (
          pricingBasis === undefined ||
          !bytesEqual(
            budgetAdmission.pricingBasisSha256,
            pricingBasis.sha256)
        )
      ) {
        throw new DurableLedgerInvariantError(
          "ExecutionLease pricing differs from its Budget admission plan");
      }
      this.#database.query(
        `INSERT INTO execution_leases(
           execution_lease_uid, agent_session_uid, space_uid, dispatch_uid, turn_uid,
           worker_ref, nonce, host_signature, expires_at, state, message,
           pricing_resolved, pricing_basis_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        lease.executionLeaseUid,
        lease.agentSessionUid!,
        agentSession.spaceUid,
        lease.dispatchUid!,
        lease.turnUid!,
        lease.workerRef,
        lease.nonce,
        lease.hostSignature,
        toBinary(TimestampSchema, lease.expiresAt!),
        ExecutionLeaseState.ISSUED,
        toBinary(ExecutionLeaseSchema, lease, { writeUnknownFields: false }),
        1,
        pricingBasis?.sha256 ?? null);
      insertExecutionLeaseGrantProjectionInsideTransaction(this.#database, lease);
      if (autonomyAuthority !== undefined) {
        insertAutonomyLeaseAuthorityInsideTransaction(this.#database, 
          lease.executionLeaseUid,
          autonomyAuthority);
      }
      if (pricingBasis !== undefined) {
        insertExecutionLeasePricingBinding(this.#database, 
          lease.executionLeaseUid,
          pricingBasis,
          now);
      }
      insertExecutionLeaseBudgetBindingsInsideTransaction(this.#database, 
        lease.executionLeaseUid,
        lease.turnUid!,
        budgetAdmission);
      this.#database.query(
        `INSERT INTO agent_turn_executions(
           turn_uid, agent_session_uid, current_execution_lease_uid,
           materialized_context_sha256, materialized_context, last_progress_seq
         ) VALUES (?, ?, ?, ?, ?, ?)`).run(
        lease.turnUid!,
        agentSession.agentSessionUid,
        lease.executionLeaseUid,
        lease.materializedContextSha256!,
        materializedContextBytes,
        ZERO_SEQUENCE);
      return {
        lease: clone(ExecutionLeaseSchema, lease),
        attentionSequence: createdSession
          ? this.#advanceAttentionSequenceInsideTransaction()
          : undefined,
      };
    });
    try {
      const result = transaction.immediate();
      if (result.attentionSequence !== undefined) {
        this.#publishAttentionChange(result.attentionSequence);
      }
      return result.lease;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  /** Atomically replaces a revoked bound execution with one exact-compatible signed epoch. */
  issueCompatibleAgentTurnSuccessorLease(lease: ExecutionLease): ExecutionLease {
    return lg3IssueCompatibleAgentTurnSuccessorLease(this.#lg3Value(), lease);
  }

  /**
   * Atomically replaces a partially spent usage-bound execution with an otherwise exact successor
   * whose token and/or cost authority is strictly narrower.
   */
  issueNarrowedAgentTurnSuccessorLease(lease: ExecutionLease): ExecutionLease {
    return lg3IssueNarrowedAgentTurnSuccessorLease(this.#lg3Value(), lease);
  }

  /**
   * Replaces one Budget-invalidated, never-consumed lease while preserving a pristine queued Turn.
   * Unlike crash recovery, consuming this successor emits the Turn's first TurnStarted.
   */
  issueNarrowedAgentTurnReplacementLease(lease: ExecutionLease): ExecutionLease {
    return lg3IssueNarrowedAgentTurnReplacementLease(this.#lg3Value(), lease);
  }

  consumeExecutionLease(
    request: ConsumeExecutionLeaseRequest): ConsumeExecutionLeaseResponse {
    requireUID(request.executionLeaseUid, "execution_lease_uid");
    const requestSha256 = sha256(
      canonicalProtoBytes(ConsumeExecutionLeaseRequestSchema, request));
    const grantAuditEnvelopes: EventEnvelope[] = [];
    const transaction = this.#database.transaction(() => {
      const consumedDate = this.#clock();
      const consumedAt = timestamp(consumedDate);
      const row = executionLeaseRow(this.#database, request.executionLeaseUid);
      if (executionLeaseHasBudgetInvalidation(this.#database, 
        request.executionLeaseUid)) {
        throw new DurableLedgerInvariantError(
          "ExecutionLease was invalidated by a Budget cap replan");
      }
      if (row.state !== ExecutionLeaseState.ISSUED) {
        throw new DurableLedgerInvariantError("ExecutionLease is not ISSUED");
      }
      const lease = fromBinary(ExecutionLeaseSchema, row.message);
      if (
        request.workerRef !== row.worker_ref ||
        !bytesEqual(request.nonce, row.nonce) ||
        !bytesEqual(request.hostSignature, row.host_signature)
      ) {
        throw new DurableLedgerInvariantError("ExecutionLease consume binding mismatch");
      }
      if (lease.expiresAt === undefined || compareTimestamps(lease.expiresAt, consumedAt) <= 0) {
        const committed = this.#revokeInitialIssuedAgentTurnInsideTransaction(
          lease,
          create(RevokeExecutionLeaseRequestSchema, {
            executionLeaseUid: lease.executionLeaseUid,
            reasonRef: "lease_expired",
          }),
          ExecutionLeaseState.EXPIRED,
          consumedAt,
          consumedDate);
        return {
          expired: true as const,
          committedEnvelope: committed.envelope,
          committedSpaceUid: committed.spaceUid,
          attentionSequence: committed.attentionSequence,
        };
      }
      const execution = agentTurnExecutionRow(this.#database, lease.turnUid!);
      if (execution.current_execution_lease_uid !== lease.executionLeaseUid) {
        throw new DurableLedgerInvariantError("ExecutionLease is not current for its Turn");
      }
      const materializedContext = fromBinary(
        MaterializedExecutionContextSchema,
        execution.materialized_context);
      const materializedBytes = canonicalProtoBytes(
        MaterializedExecutionContextSchema,
        materializedContext);
      if (
        !bytesEqual(execution.materialized_context, materializedBytes) ||
        !bytesEqual(
          execution.materialized_context_sha256,
          createHash("sha256").update(materializedBytes).digest()) ||
        !bytesEqual(execution.materialized_context_sha256, lease.materializedContextSha256!)
      ) {
        throw new DurableLedgerInvariantError("stored materialized context binding mismatch");
      }
      const turn = readRequired(this.#database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
      let session = readRequired(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        lease.agentSessionUid!,
        AgentSessionSchema);
      const dispatch = readRequired(this.#database, 
        "dispatches",
        "dispatch_uid",
        lease.dispatchUid!,
        DispatchSchema);
      this.#requireCurrentAutonomyLeaseAuthorityInsideTransaction(
        lease,
        session,
        turn,
        dispatch,
        consumedDate);
      readExecutionLeasePricingBinding(this.#database, lease, session);
      const budgetAdmission = lg3ValidateExecutionLeaseBudgetAdmissionForConsume(
        this.#lg3Value(),
        lease,
        session);
      validateExecutionLeaseBudgetBindingsInsideTransaction(this.#database, 
        lease.executionLeaseUid,
        lease.turnUid!,
        budgetAdmission);
      const providerTurnBinding = this.findAgentTurnProviderBinding(lease.turnUid!);
      if (
        providerTurnBinding !== undefined &&
        (providerTurnBinding.turnUid !== lease.turnUid ||
          providerTurnBinding.agentSessionUid !== lease.agentSessionUid ||
          providerTurnBinding.providerSessionRef !== session.providerSessionRef)
      ) {
        throw new DurableLedgerInvariantError("stored Agent Turn provider binding is inconsistent");
      }
      const preconsumeReplacement =
        isPreconsumeBudgetReplacement(this.#database, lease);
      if (preconsumeReplacement) {
        const predecessorUid = lease.predecessorExecutionLeaseUid!;
        const predecessor = decodeStoredCanonical(
          ExecutionLeaseSchema,
          executionLeaseRow(this.#database, predecessorUid).message,
          "stored pre-consume replacement predecessor is invalid");
        validateStoredPreconsumeBudgetReplacementInsideTransaction(this.#database, 
          predecessor,
          lease);
      }
      const recoverySuccessor =
        lease.predecessorExecutionLeaseUid !== undefined &&
        !preconsumeReplacement;
      const running = clone(TurnSchema, turn);
      if (recoverySuccessor) {
        if (
          turn.status !== TurnStatus.RUNNING ||
          turn.startedAt === undefined ||
          session.state !== AgentSessionState.DISCONNECTED ||
          session.providerSessionRef === undefined
        ) {
          throw new DurableLedgerInvariantError("recovery successor is not ready to resume");
        }
      } else {
        if (
          turn.status !== TurnStatus.QUEUED ||
          providerTurnBinding !== undefined ||
          (session.state !== AgentSessionState.READY &&
            session.state !== AgentSessionState.STARTING)
        ) {
          throw new DurableLedgerInvariantError("AgentSession is not ready to consume a lease");
        }
        running.status = TurnStatus.RUNNING;
        running.startedAt = clone(TimestampSchema, consumedAt);
      }
      running.providerRef = session.providerRef;
      running.modelRef = session.modelRef;
      const runningSession = clone(AgentSessionSchema, session);
      runningSession.state = AgentSessionState.RUNNING;
      runningSession.lastError = undefined;
      runningSession.updatedAt = clone(TimestampSchema, consumedAt);
      const response = create(ConsumeExecutionLeaseResponseSchema, {
        lease,
        consumedAt,
        state: ExecutionLeaseState.CONSUMED,
        materializedContext,
        agentSession: runningSession,
        acknowledgedProgressSeq: decodeSequence(execution.last_progress_seq),
        acknowledgedTurn: running,
        ...(providerTurnBinding === undefined ? {} : { providerTurnBinding }),
      });
      const outerResponse = create(WorkerLeaseExchangeResponseSchema, {
        response: { case: "consume", value: response },
      });
      if (
        canonicalProtoBytes(WorkerLeaseExchangeResponseSchema, outerResponse).byteLength >
          MAXIMUM_WORKER_BODY_BYTES
      ) {
        throw new DurableLedgerInvariantError("consume exchange exceeds Worker body limit");
      }
      const envelope = recoverySuccessor
        ? undefined
        : appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, session.spaceUid, {
          event: create(SpaceLedgerEventSchema, {
            event: {
              case: "turnStarted",
              value: create(TurnStartedSchema, { turn: running }),
            },
          }),
          participantUid: lease.participantUid,
          emittedAt: consumedDate,
        });
      session = runningSession;
      updateEntity(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        session.agentSessionUid,
        AgentSessionSchema,
        session);
      const autonomyActivity =
        recordAutonomySessionActivityInsideTransaction(this.#database, this.#autonomyHostUid, this.#grantAuditEventMaxFrameBytes, {
          lease,
          kind: AutonomyActivityKind.LEASE_CONSUMED,
          sourceSha256: requestSha256,
          acceptedAt: consumedAt,
          at: consumedDate,
        });
      if (autonomyActivity !== undefined) {
        grantAuditEnvelopes.push(autonomyActivity);
      }
      const changed = this.#database.query(
        `UPDATE execution_leases
         SET state = ?, consumed_at = ?,
             autonomy_activity_required = ?,
             autonomy_activity_audit_seq = ?
         WHERE execution_lease_uid = ? AND state = ?`).run(
        ExecutionLeaseState.CONSUMED,
        toBinary(TimestampSchema, consumedAt),
        autonomyActivity === undefined ? 0 : 1,
        autonomyActivity === undefined
          ? null
          : encodeSequence(autonomyActivity.seq),
        lease.executionLeaseUid,
        ExecutionLeaseState.ISSUED);
      if (changed.changes !== 1) {
        throw new DurableLedgerInvariantError("ExecutionLease consume CAS lost");
      }
      validateDispatchAggregates(this.#database, session.spaceUid);
      return {
        expired: false as const,
        response,
        envelope,
        spaceUid: session.spaceUid,
        attentionSequence:
          this.#advanceAttentionSequenceInsideTransaction(),
      };
    });
    try {
      const result = transaction.immediate();
      this.#publishGrantAuditCommit(grantAuditEnvelopes);
      if (result.expired) {
        this.#publishCommit(result.committedSpaceUid, [result.committedEnvelope]);
        if (result.attentionSequence !== undefined) {
          this.#publishAttentionChange(result.attentionSequence);
        }
        throw new DurableLedgerInvariantError("ExecutionLease is expired");
      }
      if (result.envelope !== undefined) {
        this.#publishCommit(result.spaceUid, [result.envelope]);
      }
      this.#publishAttentionChange(result.attentionSequence);
      return result.response;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  /**
   * Atomically binds one content-only Worker Ask to the exact live Agent-Turn runtime.
   *
   * The production coordinator keeps this foundation unreachable until terminal delivery,
   * interruption, and session-loss recovery own the matching WAITING_ASK lifecycle.
   */
  raiseAgentTurnAsk(
    input: DurableAgentTurnAskRaiseInput,
    at?: Date): DurableAgentTurnAskBinding {
    requireUID(input.askUid, "ask_uid");
    requireUID(input.request.executionLeaseUid, "execution_lease_uid");
    requireUID(input.request.idempotencyKey, "idempotency_key");
    if (
      input.workerGeneration <= 0n ||
      input.workerGeneration > MAX_UINT64
    ) {
      throw new DurableLedgerInvariantError(
        "Agent-Turn Ask Worker generation is invalid");
    }
    const intent = requireMessage(
      input.request.intent,
      "RequestAgentTurnAskRequest.intent");
    if (
      ![
        AskKind.QUESTION,
        AskKind.CONFIRMATION,
        AskKind.INPUT,
      ].includes(intent.kind)
    ) {
      throw new DurableLedgerInvariantError(
        "Worker may request only question, confirmation, or input Asks");
    }
    const requestBytes = canonicalProtoBytes(
      RequestAgentTurnAskRequestSchema,
      input.request);
    const requestSha256 = sha256(requestBytes);
    const timeoutMs = intent.timeoutMs;
    if (
      timeoutMs !== undefined &&
      (
        timeoutMs === 0n ||
        timeoutMs > BigInt(Number.MAX_SAFE_INTEGER)
      )
    ) {
      throw new DurableLedgerInvariantError(
        "Agent-Turn Ask timeout is invalid");
    }

    const transaction = this.#database.transaction(() => {
      const replay = this.#database.query(
        `SELECT ask_uid, worker_generation, request_sha256,
                runtime_binding_sha256,
                raised_space_ledger_seq
         FROM agent_turn_ask_bindings
         WHERE execution_lease_uid = ? AND request_idempotency_key = ?`).get(
        input.request.executionLeaseUid,
        input.request.idempotencyKey) as {
        ask_uid: string;
        worker_generation: SQLiteBlob;
        request_sha256: SQLiteBlob;
        runtime_binding_sha256: SQLiteBlob;
        raised_space_ledger_seq: SQLiteBlob;
      } | null;
      if (replay !== null) {
        if (
          decodeSequence(replay.worker_generation) !==
            input.workerGeneration ||
          !bytesEqual(replay.request_sha256, requestSha256)
        ) {
          throw new DurableLedgerInvariantError(
            "Agent-Turn Ask idempotency key conflicts");
        }
        const ask = readRequired(this.#database, 
          "asks",
          "ask_uid",
          replay.ask_uid,
          AskSchema);
        const binding = this.#database.query(
          `SELECT agent_session_uid FROM agent_turn_ask_bindings
           WHERE ask_uid = ?`).get(replay.ask_uid) as { agent_session_uid: string };
        return {
          ask,
          agentSession: readRequired(this.#database, 
            "agent_sessions",
            "agent_session_uid",
            binding.agent_session_uid,
            AgentSessionSchema),
          runtimeBindingSha256:
            new Uint8Array(replay.runtime_binding_sha256),
          raisedEnvelope: readLedgerEnvelopeAt(this.#database, 
            ask.spaceUid,
            decodeSequence(replay.raised_space_ledger_seq)),
          replayed: true as const,
          attentionSequence: undefined,
        };
      }

      const leaseRow = executionLeaseRow(this.#database, 
        input.request.executionLeaseUid);
      const lease = decodeStoredCanonical(
        ExecutionLeaseSchema,
        leaseRow.message,
        "stored Agent-Turn Ask ExecutionLease is invalid");
      const execution = agentTurnExecutionRow(this.#database, lease.turnUid!);
      const session = readRequired(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        lease.agentSessionUid!,
        AgentSessionSchema);
      const turn = readRequired(this.#database, 
        "turns",
        "turn_uid",
        lease.turnUid!,
        TurnSchema);
      const dispatch = readRequired(this.#database, 
        "dispatches",
        "dispatch_uid",
        lease.dispatchUid!,
        DispatchSchema);
      const generation = this.findExecutionLeaseWorkerGeneration(
        lease.executionLeaseUid);
      if (
        leaseRow.state !== ExecutionLeaseState.CONSUMED ||
        generation !== input.workerGeneration ||
        execution.current_execution_lease_uid !== lease.executionLeaseUid ||
        decodeSequence(execution.last_progress_seq) !==
          input.request.acknowledgedProgressSeq ||
        session.state !== AgentSessionState.RUNNING ||
        turn.status !== TurnStatus.RUNNING ||
        dispatch.status !== DispatchStatus.RUNNING ||
        session.agentSessionUid !== execution.agent_session_uid ||
        session.spaceUid !== turn.spaceUid ||
        session.spaceUid !== dispatch.spaceUid ||
        session.threadUid !== turn.threadUid ||
        session.threadUid !== dispatch.threadUid ||
        turn.dispatchUid !== dispatch.dispatchUid ||
        turn.participantUid !== lease.participantUid ||
        !dispatch.targets.some((target) =>
          target.turnUid === turn.turnUid &&
          target.participantUid === lease.participantUid &&
          target.turnStatus === TurnStatus.RUNNING
        )
      ) {
        throw new DurableLedgerInvariantError(
          "Agent-Turn Ask does not bind the exact live execution");
      }
      if (
        this.#database.query(
          `SELECT 1 FROM active_agent_turn_asks
           WHERE agent_session_uid = ?`).get(session.agentSessionUid) !== null
      ) {
        throw new DurableLedgerInvariantError(
          "AgentSession already owns a live Ask");
      }
      const raisedDate = at === undefined
        ? this.trustedNow()
        : new Date(at.getTime());
      const createdAt = timestamp(raisedDate);
      const expiresAt = timeoutMs === undefined
        ? undefined
        : timestamp(
          new Date(raisedDate.getTime() + Number(timeoutMs)));
      const ask = create(AskSchema, {
        askUid: input.askUid,
        spaceUid: session.spaceUid,
        threadUid: session.threadUid,
        askingParticipantUid: lease.participantUid,
        turnUid: turn.turnUid,
        dispatchUid: dispatch.dispatchUid,
        kind: intent.kind,
        state: AskState.PENDING,
        prompt: intent.prompt,
        body: intent.body,
        options: intent.options.map((option) =>
          clone(AskOptionSchema, option)
        ),
        allowsFreeText: intent.allowsFreeText,
        defaultOptionKey: intent.defaultOptionKey,
        timeoutMs,
        expiryBehavior: intent.expiryBehavior,
        expiresAt,
        commitMode: AnswerCommitMode.IN_PLACE,
        ...(intent.extension === undefined
          ? {}
          : {
            detail: {
              case: "extension",
              value: clone(ExtensionDetailSchema, intent.extension),
            },
          }),
        createdAt,
      });
      const raisedEnvelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, session.spaceUid, {
        participantUid: lease.participantUid,
        emittedAt: raisedDate,
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "askRaised",
            value: create(AskRaisedEventSchema, { ask }),
          },
        }),
      });
      const projectedAsk = readRequired(this.#database, 
        "asks",
        "ask_uid",
        input.askUid,
        AskSchema);
      const raisedEnvelopeSha256 = sha256(
        canonicalProtoBytes(EventEnvelopeSchema, raisedEnvelope));
      const runtimeBindingSha256 = agentTurnAskRuntimeBindingSha256({
        ask: projectedAsk,
        executionLeaseUid: lease.executionLeaseUid,
        agentSessionUid: session.agentSessionUid,
        workerGeneration: input.workerGeneration,
        acknowledgedProgressSeq: input.request.acknowledgedProgressSeq,
        requestSha256,
        materializedContextSha256:
          new Uint8Array(execution.materialized_context_sha256),
        raisedEnvelopeSha256,
      });
      const waitingSession = clone(AgentSessionSchema, session);
      waitingSession.state = AgentSessionState.WAITING_ASK;
      waitingSession.updatedAt = clone(TimestampSchema, createdAt);
      updateEntity(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        waitingSession.agentSessionUid,
        AgentSessionSchema,
        waitingSession);
      this.#database.query(
        `INSERT INTO agent_turn_ask_bindings(
           ask_uid, execution_lease_uid, worker_generation,
           agent_session_uid, space_uid, thread_uid, dispatch_uid, turn_uid,
           asking_participant_uid, acknowledged_progress_seq,
           request_idempotency_key, request_sha256, request,
           materialized_context_sha256, raised_space_ledger_seq,
           raised_envelope_sha256, runtime_binding_sha256, raised_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        projectedAsk.askUid,
        lease.executionLeaseUid,
        encodeSequence(input.workerGeneration),
        session.agentSessionUid,
        session.spaceUid,
        session.threadUid,
        dispatch.dispatchUid,
        turn.turnUid,
        lease.participantUid,
        encodeSequence(input.request.acknowledgedProgressSeq),
        input.request.idempotencyKey,
        requestSha256,
        requestBytes,
        execution.materialized_context_sha256,
        encodeSequence(projectedAsk.raisedSeq),
        raisedEnvelopeSha256,
        runtimeBindingSha256,
        canonicalProtoBytes(TimestampSchema, createdAt));
      this.#database.query(
        `INSERT INTO active_agent_turn_asks(
           agent_session_uid, ask_uid, execution_lease_uid, space_uid,
           thread_uid, turn_uid
         ) VALUES (?, ?, ?, ?, ?, ?)`).run(
        session.agentSessionUid,
        projectedAsk.askUid,
        lease.executionLeaseUid,
        session.spaceUid,
        session.threadUid,
        turn.turnUid);
      const attentionSequence =
        this.#advanceAttentionSequenceInsideTransaction();
      return {
        ask: projectedAsk,
        agentSession: waitingSession,
        runtimeBindingSha256,
        raisedEnvelope,
        replayed: false as const,
        attentionSequence,
      };
    });
    try {
      const result = transaction.immediate();
      if (!result.replayed) {
        this.#publishCommit(result.ask.spaceUid, [result.raisedEnvelope]);
        this.#publishAttentionChange(result.attentionSequence!);
      }
      return {
        ask: result.ask,
        agentSession: result.agentSession,
        runtimeBindingSha256:
          new Uint8Array(result.runtimeBindingSha256),
        raisedEnvelope: result.raisedEnvelope,
        replayed: result.replayed,
      };
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  /**
   * Atomically reserves one authenticated public answer as the source of an
   * inert Agent-Turn Ask preparation. The public result does not exist until
   * the exact Worker acknowledgement commits final Ask truth.
   */
  prepareAgentTurnAskAnswer(
    request: AnswerAskRequest,
    actor: DurableAgentTurnAskAnswerActor,
    at?: Date): DurableAgentTurnAskAnswerClaim {
    requireUID(request.askUid, "ask_uid");
    requireUID(request.idempotencyKey, "idempotency_key");
    requireUID(actor.sessionUid, "answering session_uid");
    requireUID(actor.principalUid, "answering principal_uid");
    requireUID(actor.participantUid, "answering participant_uid");
    if (actor.clientUid !== undefined) {
      requireUID(actor.clientUid, "answering client_uid");
    }
    if (request.detail.case !== undefined) {
      throw new DurableLedgerInvariantError(
        "ordinary Agent-Turn AnswerAsk detail is invalid");
    }
    const requestBytes = canonicalProtoBytes(AnswerAskRequestSchema, request);
    const replay = this.#database.query(
      `SELECT request, result_type, result
       FROM idempotency_results
       WHERE principal_uid = ? AND method = ? AND idempotency_key = ?`).get(
      actor.principalUid,
      AnswerAskRequestSchema.typeName,
      request.idempotencyKey) as {
      request: SQLiteBlob;
      result_type: string;
      result: SQLiteBlob;
    } | null;
    if (replay !== null) {
      if (
        replay.result_type !== AnswerAskResponseSchema.typeName ||
        !bytesEqual(replay.request, requestBytes)
      ) {
        throw new DurableLedgerInvariantError(
          "AnswerAsk idempotency key conflicts with a different request");
      }
      return {
        case: "completed",
        response: decodeStoredCanonical(
          AnswerAskResponseSchema,
          replay.result,
          "stored Agent-Turn AnswerAsk response is invalid"),
        replayed: true,
      };
    }
    const answer = create(AskAnswerSchema, {
      ...(request.selectedOptionKey === undefined
        ? {}
        : { selectedOptionKey: request.selectedOptionKey }),
      ...(request.text === undefined ? {} : { text: request.text }),
      answeringParticipantUid: actor.participantUid,
      ...(actor.clientUid === undefined
        ? {}
        : { answeringClientUid: actor.clientUid }),
      committedMode: AnswerCommitMode.IN_PLACE,
    });
    const candidate: DurableAgentTurnAskResolutionCandidate = {
      askUid: request.askUid,
      state: AskState.ANSWERED,
      outcome: { case: "answer", value: answer },
      envelopeParticipantUid: actor.participantUid,
    };
    try {
      const prepared = this.prepareAgentTurnAskResolution(
        candidate,
        at,
        { case: "publicAnswer", request, actor });
      return {
        case: prepared.sourceDisposition === "owned"
          ? "owned"
          : "competing",
        prepared,
      };
    } catch (error) {
      if (
        error instanceof DurableLedgerInvariantError &&
        error.message === "due Agent-Turn Ask requires timeout expiry"
      ) {
        return {
          case: "competing",
          prepared: this.prepareDueAgentTurnAskTimeout(
            request.askUid,
            at),
        };
      }
      if (
        error instanceof DurableAskAlreadyResolvedError ||
        (
          error instanceof DurableLedgerInvariantError &&
          error.message ===
            "AnswerAsk idempotency key conflicts with a different request"
        )
      ) {
        const completed = this.#database.query(
          `SELECT request, result_type, result
           FROM idempotency_results
           WHERE principal_uid = ? AND method = ? AND idempotency_key = ?`).get(
          actor.principalUid,
          AnswerAskRequestSchema.typeName,
          request.idempotencyKey) as {
          request: SQLiteBlob;
          result_type: string;
          result: SQLiteBlob;
        } | null;
        if (
          completed !== null &&
          completed.result_type === AnswerAskResponseSchema.typeName &&
          bytesEqual(completed.request, requestBytes)
        ) {
          return {
            case: "completed",
            response: decodeStoredCanonical(
              AnswerAskResponseSchema,
              completed.result,
              "stored Agent-Turn AnswerAsk response is invalid"),
            replayed: true,
          };
        }
      }
      throw error;
    }
  }

  /**
   * Claims a due timeout/default source at deadline equality and prepares its
   * actorless delivery. A public answer that reaches the write lock after the
   * deadline uses this same contender.
   */
  prepareDueAgentTurnAskTimeout(
    askUid: string,
    at?: Date): DurableAgentTurnAskPreparedResolution {
    requireUID(askUid, "ask_uid");
    const ask = readRequired(this.#database, "asks", "ask_uid", askUid, AskSchema);
    const schedule = this.#database.query(
      `SELECT schedule_sha256 FROM ask_expiry_schedule WHERE ask_uid = ?`).get(askUid) as { schedule_sha256: SQLiteBlob } | null;
    if (ask.expiresAt === undefined || schedule === null) {
      throw new DurableLedgerInvariantError(
        "Agent-Turn Ask has no timeout schedule");
    }
    return this.prepareAgentTurnAskResolution({
      askUid,
      state: AskState.EXPIRED,
      outcome: {
        case: "expiry",
        value: create(AskExpirySchema, {
          ...(ask.expiryBehavior === AskExpiryBehavior.RESOLVE_DEFAULT
            ? { appliedDefaultOptionKey: ask.defaultOptionKey }
            : {}),
          reason: "timeout",
        }),
      },
    }, at, {
      case: "timeout",
      expiryScheduleSha256: new Uint8Array(schedule.schedule_sha256),
    });
  }

  findAgentTurnAskPreparedResolution(askUid: string): DurableAgentTurnAskPreparedResolution | undefined {
    return lg3FindAgentTurnAskPreparedResolution(this.#lg3Value(), askUid);
  }

  /**
   * Reserves one ordinary resolution for delivery to the exact blocked Worker generation.
   *
   * Preparation is deliberately inert: the Ask remains PENDING, the AgentSession remains
   * WAITING_ASK, and active ownership remains installed until acknowledgement or a stronger
   * interruption/session-loss winner commits.
   */
  prepareAgentTurnAskResolution(
    candidate: DurableAgentTurnAskResolutionCandidate,
    at?: Date,
    source?: DurableAgentTurnAskResolutionSource): DurableAgentTurnAskPreparedResolution {
    requireUID(candidate.askUid, "ask_uid");
    if (candidate.envelopeParticipantUid !== undefined) {
      requireUID(
        candidate.envelopeParticipantUid,
        "envelope_participant_uid");
    }
    const normalizedOutcome = normalizedAgentTurnAskResolutionOutcome(
      candidate.state,
      candidate.outcome);
    const transaction = this.#database.transaction(() => {
      const binding = this.#database.query(
        `SELECT execution_lease_uid, worker_generation, agent_session_uid,
                request_sha256, runtime_binding_sha256
         FROM agent_turn_ask_bindings WHERE ask_uid = ?`).get(candidate.askUid) as {
        execution_lease_uid: string;
        worker_generation: SQLiteBlob;
        agent_session_uid: string;
        request_sha256: SQLiteBlob;
        runtime_binding_sha256: SQLiteBlob;
      } | null;
      if (binding === null) {
        throw new DurableLedgerInvariantError(
          "Agent-Turn Ask has no runtime binding");
      }
      const candidateSha256 = agentTurnAskResolutionCandidateSha256({
        askUid: candidate.askUid,
        state: candidate.state,
        outcome: normalizedOutcome,
        ...(candidate.envelopeParticipantUid === undefined
          ? {}
          : {
            envelopeParticipantUid: candidate.envelopeParticipantUid,
          }),
        requestSha256: new Uint8Array(binding.request_sha256),
        runtimeBindingSha256:
          new Uint8Array(binding.runtime_binding_sha256),
      });
      const sourceRequestBytes = source?.case === "publicAnswer"
        ? canonicalProtoBytes(AnswerAskRequestSchema, source.request)
        : undefined;
      if (source?.case === "publicAnswer") {
        const completedKey = this.#database.query(
          `SELECT request, result_type
           FROM idempotency_results
           WHERE principal_uid = ? AND method = ? AND idempotency_key = ?`).get(
          source.actor.principalUid,
          AnswerAskRequestSchema.typeName,
          source.request.idempotencyKey) as {
          request: SQLiteBlob;
          result_type: string;
        } | null;
        if (completedKey !== null) {
          throw new DurableLedgerInvariantError(
            "AnswerAsk idempotency key conflicts with a different request");
        }
        const keyed = this.#database.query(
          `SELECT ask_uid, source_request_sha256, source_request
           FROM agent_turn_ask_resolution_sources
           WHERE source_kind = ? AND source_principal_uid = ?
             AND source_method = ? AND source_idempotency_key = ?`).get(
          AGENT_TURN_ASK_SOURCE_PUBLIC_ANSWER,
          source.actor.principalUid,
          AnswerAskRequestSchema.typeName,
          source.request.idempotencyKey) as {
          ask_uid: string;
          source_request_sha256: SQLiteBlob;
          source_request: SQLiteBlob;
        } | null;
        if (
          keyed !== null &&
          (
            keyed.ask_uid !== candidate.askUid ||
            !bytesEqual(
              keyed.source_request_sha256,
              sha256(sourceRequestBytes!)) ||
            !bytesEqual(keyed.source_request, sourceRequestBytes!)
          )
        ) {
          throw new DurableLedgerInvariantError(
            "AnswerAsk idempotency key conflicts with a different request");
        }
        const grantKey = this.#database.query(
          `SELECT ask_uid FROM grant_prompt_resolutions
           WHERE answering_principal_uid = ? AND answer_idempotency_key = ?`).get(
          source.actor.principalUid,
          source.request.idempotencyKey) as { ask_uid: string } | null;
        const autonomyKey = this.#database.query(
          `SELECT ask_uid FROM autonomy_answer_results
           WHERE principal_uid = ? AND idempotency_key = ?`).get(
          source.actor.principalUid,
          source.request.idempotencyKey) as { ask_uid: string } | null;
        if (grantKey !== null || autonomyKey !== null) {
          throw new DurableLedgerInvariantError(
            "AnswerAsk idempotency key conflicts with a different request");
        }
      }
      const existing = this.#database.query(
        `SELECT candidate_sha256, response
         FROM agent_turn_ask_prepared_resolutions WHERE ask_uid = ?`).get(candidate.askUid) as {
        candidate_sha256: SQLiteBlob;
        response: SQLiteBlob;
      } | null;
      if (existing !== null) {
        if (
          source === undefined &&
          !bytesEqual(existing.candidate_sha256, candidateSha256)
        ) {
          throw new DurableLedgerInvariantError(
            "Agent-Turn Ask resolution candidate conflicts");
        }
        const replayAsk = readRequired(this.#database, 
          "asks",
          "ask_uid",
          candidate.askUid,
          AskSchema);
        if (replayAsk.state !== AskState.PENDING) {
          throw new DurableAskAlreadyResolvedError(replayAsk);
        }
        const existingSource = this.#database.query(
          `SELECT source_kind, source_session_uid, source_principal_uid,
                  source_participant_uid, source_client_uid, source_method,
                  source_idempotency_key, source_request_sha256,
                  source_request, expiry_schedule_sha256, candidate_sha256
           FROM agent_turn_ask_resolution_sources WHERE ask_uid = ?`).get(candidate.askUid) as AgentTurnAskResolutionSourceIdentityRow | null;
        const sourceDisposition = source === undefined
          ? undefined
          : agentTurnAskResolutionSourceMatches(
              existingSource,
              source,
              candidateSha256)
          ? "owned" as const
          : "competing" as const;
        if (
          source?.case === "publicAnswer" &&
          sourceDisposition === "competing"
        ) {
          const contenderAt = timestamp(
            at === undefined ? this.trustedNow() : new Date(at.getTime()));
          const contenderResolution = create(AskResolutionSchema, {
            outcome: normalizedOutcome,
            resolvedAt: contenderAt,
          });
          validateAskResolution(
            replayAsk,
            candidate.state,
            contenderResolution);
          validateAgentTurnAskResolutionAttribution(
            replayAsk,
            candidate.state,
            contenderResolution,
            candidate.envelopeParticipantUid,
            this);
          validateAgentTurnAskResolutionSource(
            replayAsk,
            contenderResolution,
            candidateSha256,
            source,
            this);
        }
        return {
          response: decodeStoredCanonical(
            RequestAgentTurnAskResponseSchema,
            existing.response,
            "stored Agent-Turn Ask prepared response is invalid"),
          replayed: true as const,
          ...(sourceDisposition === undefined ? {} : { sourceDisposition }),
        };
      }

      const ask = readRequired(this.#database, 
        "asks",
        "ask_uid",
        candidate.askUid,
        AskSchema);
      const session = readRequired(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        binding.agent_session_uid,
        AgentSessionSchema);
      const leaseRow = executionLeaseRow(this.#database, binding.execution_lease_uid);
      const active = this.#database.query(
        `SELECT agent_session_uid, execution_lease_uid
         FROM active_agent_turn_asks WHERE ask_uid = ?`).get(candidate.askUid) as {
        agent_session_uid: string;
        execution_lease_uid: string;
      } | null;
      if (
        ask.state !== AskState.PENDING ||
        session.state !== AgentSessionState.WAITING_ASK ||
        leaseRow.state !== ExecutionLeaseState.CONSUMED ||
        active?.agent_session_uid !== binding.agent_session_uid ||
        active.execution_lease_uid !== binding.execution_lease_uid ||
        this.findExecutionLeaseWorkerGeneration(
            binding.execution_lease_uid) !== decodeSequence(binding.worker_generation) ||
        this.#database.query(
          `SELECT 1 FROM execution_lease_interruptions
           WHERE execution_lease_uid = ?`).get(binding.execution_lease_uid) !== null
      ) {
        throw new DurableAskAlreadyResolvedError(ask);
      }
      const preparedDate = at === undefined
        ? this.trustedNow()
        : new Date(at.getTime());
      const preparedAt = timestamp(preparedDate);
      const resolution = create(AskResolutionSchema, {
        outcome: normalizedOutcome,
        resolvedAt: clone(TimestampSchema, preparedAt),
      });
      const createdAt = requireMessage(
        ask.createdAt,
        "Agent-Turn Ask.created_at");
      if (compareTimestamps(preparedAt, createdAt) < 0) {
        throw new DurableLedgerInvariantError(
          "Agent-Turn Ask preparation predates its raise");
      }
      validateAskResolution(ask, candidate.state, resolution);
      validatePreparedAgentTurnAskExpiry(ask, resolution, preparedAt);
      validateAgentTurnAskResolutionAttribution(
        ask,
        candidate.state,
        resolution,
        candidate.envelopeParticipantUid,
        this);
      validateAgentTurnAskResolutionSource(
        ask,
        resolution,
        candidateSha256,
        source,
        this);
      const deliverySha256 = agentTurnAskResolutionDeliverySha256({
        askUid: ask.askUid,
        executionLeaseUid: binding.execution_lease_uid,
        workerGeneration: decodeSequence(binding.worker_generation),
        state: candidate.state,
        resolution,
        committedMode: AnswerCommitMode.IN_PLACE,
        requestSha256: new Uint8Array(binding.request_sha256),
        runtimeBindingSha256:
          new Uint8Array(binding.runtime_binding_sha256),
        candidateSha256,
        preparedAt,
      });
      const prepared = create(PreparedAgentTurnAskResolutionSchema, {
        askUid: ask.askUid,
        executionLeaseUid: binding.execution_lease_uid,
        workerGeneration: decodeSequence(binding.worker_generation),
        state: candidate.state,
        resolution,
        committedMode: AnswerCommitMode.IN_PLACE,
        runtimeBindingSha256:
          new Uint8Array(binding.runtime_binding_sha256),
        deliverySha256,
        preparedAt,
      });
      const response = create(RequestAgentTurnAskResponseSchema, {
        preparedResolution: prepared,
      });
      const resolutionBytes = canonicalProtoBytes(
        AskResolutionSchema,
        resolution);
      const preparedBytes = canonicalProtoBytes(
        PreparedAgentTurnAskResolutionSchema,
        prepared);
      const responseBytes = canonicalProtoBytes(
        RequestAgentTurnAskResponseSchema,
        response);
      this.#database.query(
        `INSERT INTO agent_turn_ask_prepared_resolutions(
           ask_uid, execution_lease_uid, worker_generation, state,
           envelope_participant_uid, resolution_sha256, resolution,
           committed_mode, candidate_sha256, delivery_sha256,
           prepared_sha256, prepared, response_sha256, response, prepared_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        ask.askUid,
        binding.execution_lease_uid,
        binding.worker_generation,
        candidate.state,
        candidate.envelopeParticipantUid ?? null,
        sha256(resolutionBytes),
        resolutionBytes,
        AnswerCommitMode.IN_PLACE,
        candidateSha256,
        deliverySha256,
        sha256(preparedBytes),
        preparedBytes,
        sha256(responseBytes),
        responseBytes,
        canonicalProtoBytes(TimestampSchema, preparedAt));
      {
        const sourceKind = source === undefined
          ? AGENT_TURN_ASK_SOURCE_INTERNAL
          : source.case === "publicAnswer"
          ? AGENT_TURN_ASK_SOURCE_PUBLIC_ANSWER
          : AGENT_TURN_ASK_SOURCE_TIMEOUT;
        const sourceMethod = source?.case === "publicAnswer"
          ? AnswerAskRequestSchema.typeName
          : null;
        const sourceIdempotencyKey = source?.case === "publicAnswer"
          ? source.request.idempotencyKey
          : null;
        const sourceRequestSha256 = sourceRequestBytes === undefined
          ? null
          : sha256(sourceRequestBytes);
        const expiryScheduleSha256 = source?.case === "timeout"
          ? source.expiryScheduleSha256
          : null;
        const sourceSha256 = agentTurnAskResolutionSourceSha256({
          askUid: ask.askUid,
          executionLeaseUid: binding.execution_lease_uid,
          workerGeneration: decodeSequence(binding.worker_generation),
          runtimeBindingSha256:
            new Uint8Array(binding.runtime_binding_sha256),
          sourceKind,
          ...(source?.case === "publicAnswer"
            ? {
              sessionUid: source.actor.sessionUid,
              principalUid: source.actor.principalUid,
              participantUid: source.actor.participantUid,
              ...(source.actor.clientUid === undefined
                ? {}
                : { clientUid: source.actor.clientUid }),
              method: AnswerAskRequestSchema.typeName,
              idempotencyKey: source.request.idempotencyKey,
              requestSha256: sourceRequestSha256!,
            }
            : source?.case === "timeout"
            ? {
              expiryScheduleSha256: source.expiryScheduleSha256,
            }
            : {}),
          candidateSha256,
          sourceAt: preparedAt,
        });
        this.#database.query(
          `INSERT INTO agent_turn_ask_resolution_sources(
             ask_uid, execution_lease_uid, worker_generation,
             runtime_binding_sha256, source_kind, source_session_uid,
             source_principal_uid, source_participant_uid, source_client_uid,
             source_method, source_idempotency_key, source_request_sha256,
             source_request, expiry_schedule_sha256, candidate_sha256,
             source_at, source_sha256
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          ask.askUid,
          binding.execution_lease_uid,
          binding.worker_generation,
          binding.runtime_binding_sha256,
          sourceKind,
          source?.case === "publicAnswer" ? source.actor.sessionUid : null,
          source?.case === "publicAnswer" ? source.actor.principalUid : null,
          source?.case === "publicAnswer" ? source.actor.participantUid : null,
          source?.case === "publicAnswer"
            ? source.actor.clientUid ?? null
            : null,
          sourceMethod,
          sourceIdempotencyKey,
          sourceRequestSha256,
          sourceRequestBytes ?? null,
          expiryScheduleSha256,
          candidateSha256,
          canonicalProtoBytes(TimestampSchema, preparedAt),
          sourceSha256);
      }
      return {
        response,
        replayed: false as const,
        ...(source === undefined
          ? {}
          : { sourceDisposition: "owned" as const }),
      };
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  /**
   * Commits a prepared ordinary outcome only after the exact Worker generation echoes delivery.
   */
  acknowledgeAgentTurnAskResolution(
    request: AcknowledgeAgentTurnAskResolutionRequest,
    workerGeneration: bigint,
    at?: Date): DurableAgentTurnAskAcknowledgement {
    requireUID(request.askUid, "ask_uid");
    requireUID(request.executionLeaseUid, "execution_lease_uid");
    requireUID(request.idempotencyKey, "idempotency_key");
    if (
      request.deliverySha256.byteLength !== 32 ||
      workerGeneration <= 0n ||
      workerGeneration > MAX_UINT64
    ) {
      throw new DurableLedgerInvariantError(
        "Agent-Turn Ask acknowledgement binding is invalid");
    }
    const requestBytes = canonicalProtoBytes(
      AcknowledgeAgentTurnAskResolutionRequestSchema,
      request);
    const requestSha256 = sha256(requestBytes);
    const transaction = this.#database.transaction(() => {
      const stored = this.#database.query(
        `SELECT ask_uid, worker_generation, request_sha256, request, response
         FROM agent_turn_ask_resolution_receipts
         WHERE execution_lease_uid = ? AND worker_generation = ?
           AND request_idempotency_key = ?`).get(
        request.executionLeaseUid,
        encodeSequence(workerGeneration),
        request.idempotencyKey) as {
        ask_uid: string;
        worker_generation: SQLiteBlob;
        request_sha256: SQLiteBlob;
        request: SQLiteBlob;
        response: SQLiteBlob;
      } | null;
      if (stored !== null) {
        if (
          stored.ask_uid !== request.askUid ||
          decodeSequence(stored.worker_generation) !== workerGeneration ||
          !bytesEqual(stored.request_sha256, requestSha256) ||
          !bytesEqual(stored.request, requestBytes)
        ) {
          throw new DurableLedgerInvariantError(
            "Agent-Turn Ask acknowledgement replay conflicts");
        }
        return {
          response: decodeStoredCanonical(
            AcknowledgeAgentTurnAskResolutionResponseSchema,
            stored.response,
            "stored Agent-Turn Ask acknowledgement response is invalid"),
          replayed: true as const,
          envelope: undefined,
          attentionSequence: undefined,
        };
      }
      if (
        this.#database.query(
          `SELECT 1 FROM agent_turn_ask_resolution_receipts
           WHERE ask_uid = ?`).get(request.askUid) !== null
      ) {
        throw new DurableLedgerInvariantError(
          "Agent-Turn Ask acknowledgement replay conflicts");
      }

      const preparedRow = this.#database.query(
        `SELECT execution_lease_uid, worker_generation, state,
                envelope_participant_uid, resolution, delivery_sha256,
                prepared_at
         FROM agent_turn_ask_prepared_resolutions WHERE ask_uid = ?`).get(request.askUid) as {
        execution_lease_uid: string;
        worker_generation: SQLiteBlob;
        state: number;
        envelope_participant_uid: string | null;
        resolution: SQLiteBlob;
        delivery_sha256: SQLiteBlob;
        prepared_at: SQLiteBlob;
      } | null;
      if (preparedRow === null) {
        throw new DurableLedgerInvariantError(
          "Agent-Turn Ask has no prepared resolution");
      }
      const binding = this.#database.query(
        `SELECT agent_session_uid, space_uid, turn_uid
         FROM agent_turn_ask_bindings WHERE ask_uid = ?`).get(request.askUid) as {
        agent_session_uid: string;
        space_uid: string;
        turn_uid: string;
      };
      const ask = readRequired(this.#database, 
        "asks",
        "ask_uid",
        request.askUid,
        AskSchema);
      const session = readRequired(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        binding.agent_session_uid,
        AgentSessionSchema);
      const leaseRow = executionLeaseRow(this.#database, request.executionLeaseUid);
      const active = this.#database.query(
        `SELECT agent_session_uid, execution_lease_uid
         FROM active_agent_turn_asks WHERE ask_uid = ?`).get(request.askUid) as {
        agent_session_uid: string;
        execution_lease_uid: string;
      } | null;
      if (ask.state !== AskState.PENDING) {
        throw new DurableAskAlreadyResolvedError(ask);
      }
      if (
        preparedRow.execution_lease_uid !== request.executionLeaseUid ||
        decodeSequence(preparedRow.worker_generation) !== workerGeneration ||
        !bytesEqual(preparedRow.delivery_sha256, request.deliverySha256) ||
        session.state !== AgentSessionState.WAITING_ASK ||
        leaseRow.state !== ExecutionLeaseState.CONSUMED ||
        active?.agent_session_uid !== binding.agent_session_uid ||
        active.execution_lease_uid !== request.executionLeaseUid ||
        this.findExecutionLeaseWorkerGeneration(request.executionLeaseUid) !==
          workerGeneration ||
        this.#database.query(
          `SELECT 1 FROM execution_lease_interruptions
           WHERE execution_lease_uid = ?`).get(request.executionLeaseUid) !== null
      ) {
        throw new DurableLedgerInvariantError(
          "Agent-Turn Ask acknowledgement does not match its live binding");
      }
      const acknowledgedDate = at === undefined
        ? this.trustedNow()
        : new Date(at.getTime());
      const acknowledgedAt = timestamp(acknowledgedDate);
      const preparedAt = decodeStoredCanonical(
        TimestampSchema,
        preparedRow.prepared_at,
        "stored Agent-Turn Ask preparation time is invalid");
      if (compareTimestamps(acknowledgedAt, preparedAt) < 0) {
        throw new DurableLedgerInvariantError(
          "Agent-Turn Ask acknowledgement predates preparation");
      }
      const resolution = decodeStoredCanonical(
        AskResolutionSchema,
        preparedRow.resolution,
        "stored Agent-Turn Ask resolution is invalid");
      const envelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, binding.space_uid, {
        ...(preparedRow.envelope_participant_uid === null
          ? {}
          : { participantUid: preparedRow.envelope_participant_uid }),
        emittedAt: acknowledgedDate,
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "askResolved",
            value: create(AskResolvedEventSchema, {
              askUid: ask.askUid,
              state: preparedRow.state,
              resolution,
            }),
          },
        }),
      });
      const removed = this.#database.query(
        `DELETE FROM active_agent_turn_asks
         WHERE ask_uid = ? AND agent_session_uid = ?
           AND execution_lease_uid = ?`).run(
        ask.askUid,
        binding.agent_session_uid,
        request.executionLeaseUid);
      if (removed.changes !== 1) {
        throw new DurableLedgerInvariantError(
          "Agent-Turn Ask acknowledgement lost active ownership");
      }
      session.state = AgentSessionState.RUNNING;
      session.updatedAt = clone(TimestampSchema, acknowledgedAt);
      updateEntity(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        session.agentSessionUid,
        AgentSessionSchema,
        session);
      const committedAsk = readRequired(this.#database, 
        "asks",
        "ask_uid",
        ask.askUid,
        AskSchema);
      const response = create(
        AcknowledgeAgentTurnAskResolutionResponseSchema,
        {
          ask: committedAsk,
          agentSession: session,
          committedSpaceLedgerSeq: envelope.seq,
          acknowledgedAt,
        });
      const responseBytes = canonicalProtoBytes(
        AcknowledgeAgentTurnAskResolutionResponseSchema,
        response);
      const envelopeSha256 = sha256(
        canonicalProtoBytes(EventEnvelopeSchema, envelope));
      const responseSha256 = sha256(responseBytes);
      const receiptSha256 = agentTurnAskResolutionReceiptSha256({
        askUid: ask.askUid,
        executionLeaseUid: request.executionLeaseUid,
        workerGeneration,
        deliverySha256: request.deliverySha256,
        requestSha256,
        responseSha256,
        resolvedSpaceLedgerSeq: envelope.seq,
        resolvedEnvelopeSha256: envelopeSha256,
        acknowledgedAt,
      });
      this.#database.query(
        `INSERT INTO agent_turn_ask_resolution_receipts(
           ask_uid, execution_lease_uid, worker_generation,
           request_idempotency_key, delivery_sha256,
           request_sha256, request, response_sha256, response,
           space_uid, resolved_space_ledger_seq, resolved_envelope_sha256,
           acknowledged_at, receipt_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        ask.askUid,
        request.executionLeaseUid,
        encodeSequence(workerGeneration),
        request.idempotencyKey,
        request.deliverySha256,
        requestSha256,
        requestBytes,
        responseSha256,
        responseBytes,
        binding.space_uid,
        encodeSequence(envelope.seq),
        envelopeSha256,
        canonicalProtoBytes(TimestampSchema, acknowledgedAt),
        receiptSha256);
      const source = this.#database.query(
        `SELECT source_kind, source_principal_uid, source_method,
                source_idempotency_key, source_request
         FROM agent_turn_ask_resolution_sources WHERE ask_uid = ?`).get(ask.askUid) as {
        source_kind: number;
        source_principal_uid: string | null;
        source_method: string | null;
        source_idempotency_key: string | null;
        source_request: SQLiteBlob | null;
      } | null;
      if (source === null) {
        throw new DurableLedgerInvariantError(
          "Agent-Turn Ask acknowledgement lost its resolution source");
      }
      if (source.source_kind === AGENT_TURN_ASK_SOURCE_PUBLIC_ANSWER) {
        if (
          source.source_principal_uid === null ||
          source.source_method !== AnswerAskRequestSchema.typeName ||
          source.source_idempotency_key === null ||
          source.source_request === null
        ) {
          throw new DurableLedgerInvariantError(
            "Agent-Turn Ask public answer source is incomplete");
        }
        const publicResponse = create(AnswerAskResponseSchema, {
          ask: committedAsk,
        });
        this.#database.query(
          `INSERT INTO idempotency_results(
             principal_uid, method, idempotency_key, request,
             result_type, result
           ) VALUES (?, ?, ?, ?, ?, ?)`).run(
          source.source_principal_uid,
          source.source_method,
          source.source_idempotency_key,
          source.source_request,
          AnswerAskResponseSchema.typeName,
          canonicalProtoBytes(AnswerAskResponseSchema, publicResponse));
      }
      const attentionSequence =
        this.#advanceAttentionSequenceInsideTransaction();
      return {
        response,
        replayed: false as const,
        envelope,
        attentionSequence,
      };
    });
    try {
      const result = transaction.immediate();
      if (!result.replayed) {
        this.#publishCommit(result.response.ask!.spaceUid, [result.envelope!]);
        this.#publishAttentionChange(result.attentionSequence!);
      }
      return { response: result.response, replayed: result.replayed };
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  listPendingAgentTurnAskSessionLossCandidates(): DurableAgentTurnAskSessionLossCandidate[] {
    return lg3ListPendingAgentTurnAskSessionLossCandidates(this.#lg3Value());
  }

  recoverAgentTurnAskSessionLoss(
    input: {
      readonly askUid: string;
      readonly executionLeaseUid: string;
      readonly absence: VerifiedNativeWorkerAbsence;
      readonly idempotencyKey: string;
      readonly error: ProtocolError;
    },
    at: Date = this.#clock()): DurableAgentTurnAskSessionLossResult {
    requireUID(input.askUid, "ask_uid");
    requireUID(input.executionLeaseUid, "execution_lease_uid");
    requireUID(input.idempotencyKey, "idempotency_key");
    const trustedAbsence = requireVerifiedNativeWorkerAbsence(input.absence);
    const replay = findAgentTurnAskSessionLossReceipt(this.#database, input.askUid);
    if (replay !== undefined) {
      if (
        replay.executionLeaseUid !== input.executionLeaseUid ||
        replay.workerGeneration !== trustedAbsence.workerGeneration ||
        replay.idempotencyKey !== input.idempotencyKey ||
        !bytesEqual(replay.nativeProof, trustedAbsence.nativeProof) ||
        !bytesEqual(
          replay.errorSha256,
          sha256(canonicalProtoBytes(ErrorSchema, input.error)))
      ) {
        throw new DurableLedgerInvariantError(
          "Agent-Turn Ask session-loss replay conflicts");
      }
      return replay.result;
    }
    const binding = this.#database.query(
      `SELECT agent_session_uid, turn_uid
       FROM agent_turn_ask_bindings
       WHERE ask_uid = ? AND execution_lease_uid = ?`).get(input.askUid, input.executionLeaseUid) as {
      agent_session_uid: string;
      turn_uid: string;
    } | null;
    if (binding === null) {
      throw new DurableLedgerInvariantError(
        "Agent-Turn Ask session loss has no exact binding");
    }
    const session = readRequired(this.#database, 
      "agent_sessions",
      "agent_session_uid",
      binding.agent_session_uid,
      AgentSessionSchema);
    const providerTurnBinding = this.findAgentTurnProviderBinding(
      binding.turn_uid);
    const resumable =
      session.providerSessionPersistence ===
        AgentProviderSessionPersistence.PERSISTENT &&
      session.providerStateRef !== undefined &&
      session.providerStateRef.length > 0 &&
      providerTurnBinding?.providerSessionPersistence ===
        AgentProviderSessionPersistence.PERSISTENT &&
      providerTurnBinding.providerStateRef === session.providerStateRef;
    return resumable
      ? this.#disconnectAgentTurnForSessionLoss(
        input,
        trustedAbsence,
        at)
      : this.#completeAgentTurnForSessionLoss(
        input,
        trustedAbsence,
        at);
  }

  #retireAgentTurnAskForInterruptionInsideTransaction(lease: ExecutionLease, session: AgentSession, workerGeneration: bigint, reasonRef: string, requestingParticipantUid: string | undefined, interruptedAt: MessageShape<typeof TimestampSchema>, interruptedDate: Date, postRetirementState:
      | AgentSessionState.RUNNING
      | AgentSessionState.INTERRUPTING = AgentSessionState.INTERRUPTING): {
    readonly askUid?: string;
    readonly envelope?: EventEnvelope;
    readonly attentionSequence?: bigint;
  } {
    return lg3RetireAgentTurnAskForInterruptionInsideTransaction(this.#lg3Value(), lease, session, workerGeneration, reasonRef, requestingParticipantUid, interruptedAt, interruptedDate, postRetirementState);
  }

  #retireAgentTurnAskForLostRuntimeInsideTransaction(lease: ExecutionLease, session: AgentSession, resolutionKind: "agent_detached" | "session_lost", resolvedAt: MessageShape<typeof TimestampSchema>, resolvedDate: Date): {
    readonly askUid?: string;
    readonly envelope?: EventEnvelope;
    readonly attentionSequence?: bigint;
  } {
    return lg3RetireAgentTurnAskForLostRuntimeInsideTransaction(this.#lg3Value(), lease, session, resolutionKind, resolvedAt, resolvedDate);
  }

  /** Atomically records revoke/expiry truth before a consumed AGENT_TURN interruption is delivered. */
  beginAgentTurnExecutionLeaseInterruption(
    request: RevokeExecutionLeaseRequest,
    state: ExecutionLeaseState.REVOKED | ExecutionLeaseState.EXPIRED,
    workerGeneration?: bigint,
    forceAt?: MessageShape<typeof TimestampSchema>,
    at: Date = this.#clock(),
    options: ExecutionLeaseInterruptionOptions = {}): ExecutionLeaseInterruptionResult {
    requireUID(request.executionLeaseUid, "execution_lease_uid");
    requireInterruptionReason(state, request.reasonRef);
    if (
      request.reasonRef === "budget_cap_decreased" ||
      request.reasonRef === "accounting_cap_exceeded"
    ) {
      throw new DurableLedgerInvariantError(
        "nonterminal accounting interruption requires its owning transaction");
    }
    if (options.requestingParticipantUid !== undefined) {
      requireUID(options.requestingParticipantUid, "requesting_participant_uid");
    }
    if (
      workerGeneration !== undefined &&
      (workerGeneration <= 0n || workerGeneration > MAX_UINT64)
    ) {
      throw new DurableLedgerInvariantError("interruption Worker generation is invalid");
    }
    const requestedAt = timestamp(at);
    if (forceAt !== undefined) timestampScalar(forceAt, "interruption force_at");
    const requestBytes = canonicalProtoBytes(RevokeExecutionLeaseRequestSchema, request);
    const requestSha256 = createHash("sha256").update(requestBytes).digest();
    const transaction = this.#database.transaction((): ExecutionLeaseInterruptionResult & {
      readonly committedEnvelope?: EventEnvelope;
      readonly committedSpaceUid?: string;
      readonly committedAttentionSequence?: bigint;
    } => {
      const stored = this.#database.query(
        `SELECT prior_state, state, reason_ref, requesting_participant_uid,
                revoke_request_sha256, revoke_request,
                worker_generation, force_at,
                requested_at,
                retired_agent_turn_ask_uid,
                interruption_sha256, interruption
         FROM execution_lease_interruptions WHERE execution_lease_uid = ?`).get(request.executionLeaseUid) as {
        prior_state: number;
        state: number;
        reason_ref: string;
        requesting_participant_uid: string | null;
        revoke_request_sha256: SQLiteBlob;
        revoke_request: SQLiteBlob;
        worker_generation: SQLiteBlob | null;
        force_at: SQLiteBlob | null;
        requested_at: SQLiteBlob;
        retired_agent_turn_ask_uid: string | null;
        interruption_sha256: SQLiteBlob | null;
        interruption: SQLiteBlob | null;
      } | null;
      if (stored !== null) {
        const storedRequest = decodeStoredCanonical(
          RevokeExecutionLeaseRequestSchema,
          stored.revoke_request,
          "stored RevokeExecutionLeaseRequest is invalid");
        const storedLeaseRow = executionLeaseRow(this.#database, request.executionLeaseUid);
        const storedLease = decodeStoredCanonical(
          ExecutionLeaseSchema,
          storedLeaseRow.message,
          "stored ExecutionLease is invalid");
        const storedTurn = readRequired(this.#database, 
          "turns",
          "turn_uid",
          storedLease.turnUid!,
          TurnSchema);
        if (
          stored.requesting_participant_uid !==
            (options.requestingParticipantUid ?? null) ||
          (stored.requesting_participant_uid !== null &&
            this.participantInSpace(
                storedTurn.spaceUid,
                stored.requesting_participant_uid) === undefined)
        ) {
          throw new DurableLedgerInvariantError("ExecutionLease interruption replay conflicts");
        }
        if (stored.prior_state === ExecutionLeaseState.ISSUED) {
          validateAgentTurnLeaseShape(storedLease);
          const execution = agentTurnExecutionRow(this.#database, storedLease.turnUid!);
          const turn = readRequired(this.#database, "turns", "turn_uid", storedLease.turnUid!, TurnSchema);
          const dispatch = readRequired(this.#database, 
            "dispatches",
            "dispatch_uid",
            storedLease.dispatchUid!,
            DispatchSchema);
          const storedRequestedAt = decodeStoredCanonical(
            TimestampSchema,
            stored.requested_at,
            "stored issued ExecutionLease revocation timestamp is invalid");
          if (
            stored.state !== state || storedLeaseRow.state !== state ||
            stored.reason_ref !== request.reasonRef ||
            storedRequest.executionLeaseUid !== request.executionLeaseUid ||
            storedRequest.reasonRef !== request.reasonRef ||
            !bytesEqual(stored.revoke_request_sha256, requestSha256) ||
            !bytesEqual(stored.revoke_request, requestBytes) ||
            stored.worker_generation !== null || stored.force_at !== null ||
            stored.retired_agent_turn_ask_uid !== null ||
            stored.interruption_sha256 !== null || stored.interruption !== null ||
            (storedLease.predecessorExecutionLeaseUid !== undefined &&
              !isPreconsumeBudgetReplacement(this.#database, storedLease)) ||
            execution.current_execution_lease_uid !== storedLease.executionLeaseUid ||
            turn.status !== TurnStatus.CANCELLED || turn.parts.length !== 0 ||
            turn.providerRef !== undefined || turn.modelRef !== undefined ||
            turn.usage !== undefined || turn.error !== undefined ||
            turn.guardrail !== undefined || turn.startedAt !== undefined ||
            turn.completedAt === undefined ||
            !equals(TimestampSchema, turn.completedAt, storedRequestedAt) ||
            turn.durationMs !== undefined ||
            !dispatch.targets.some((target) =>
              target.turnUid === turn.turnUid &&
              target.participantUid === turn.participantUid &&
              target.turnStatus === TurnStatus.CANCELLED
            )
          ) {
            throw new DurableLedgerInvariantError("ExecutionLease interruption replay conflicts");
          }
          validateDispatchAggregates(this.#database, turn.spaceUid);
          return {
            revocation: create(RevokeExecutionLeaseResponseSchema, {
              lease: storedLease,
              state,
            }),
            ...(stored.requesting_participant_uid === null
              ? {}
              : { requestingParticipantUid: stored.requesting_participant_uid }),
            issuedBeforeConsume: true,
            replayed: true,
            completionWon: false,
            deliveryRequired: false,
          };
        }
        if (
          stored.prior_state !== ExecutionLeaseState.CONSUMED ||
          stored.worker_generation === null || stored.force_at === null ||
          stored.interruption_sha256 === null || stored.interruption === null ||
          workerGeneration === undefined || forceAt === undefined
        ) {
          throw new DurableLedgerInvariantError("ExecutionLease interruption replay conflicts");
        }
        const interruption = decodeStoredCanonical(
          ExecutionLeaseInterruptionSchema,
          stored.interruption,
          "stored ExecutionLeaseInterruption is invalid");
        const storedForceAt = decodeStoredCanonical(
          TimestampSchema,
          stored.force_at,
          "stored ExecutionLeaseInterruption force_at is invalid");
        const storedRequestedAt = decodeStoredCanonical(
          TimestampSchema,
          stored.requested_at,
          "stored ExecutionLeaseInterruption requested_at is invalid");
        const digest = createHash("sha256").update(stored.interruption).digest();
        if (
          stored.state !== state || stored.reason_ref !== request.reasonRef ||
          !bytesEqual(stored.revoke_request_sha256, requestSha256) ||
          !bytesEqual(stored.revoke_request, requestBytes) ||
          decodeSequence(stored.worker_generation) !== workerGeneration ||
          !equals(TimestampSchema, storedForceAt, forceAt) ||
          !validInterruptionGrace(storedRequestedAt, storedForceAt) ||
          interruption.lease === undefined ||
          !equals(ExecutionLeaseSchema, interruption.lease, storedLease) ||
          interruption.state !== stored.state ||
          interruption.reasonRef !== stored.reason_ref ||
          interruption.workerGeneration !== workerGeneration ||
          interruption.forceAt === undefined ||
          !equals(TimestampSchema, interruption.forceAt, forceAt) ||
          !bytesEqual(stored.interruption_sha256, digest)
        ) {
          throw new DurableLedgerInvariantError("ExecutionLease interruption replay conflicts");
        }
        const finalization = this.#database.query(
          `SELECT cleanup_disposition, idempotency_key, request_sha256, request,
                  response, committed_space_ledger_seq
           FROM execution_lease_interruption_finalizations
           WHERE execution_lease_uid = ?`).get(request.executionLeaseUid) as {
          cleanup_disposition: number;
          idempotency_key: string;
          request_sha256: SQLiteBlob;
          request: SQLiteBlob;
          response: SQLiteBlob;
          committed_space_ledger_seq: SQLiteBlob;
        } | null;
        let finalized = false;
        if (finalization !== null) {
          const acknowledgement = decodeStoredCanonical(
            AcknowledgeExecutionLeaseInterruptionRequestSchema,
            finalization.request,
            "stored interruption acknowledgement request is invalid");
          const response = decodeStoredCanonical(
            AcknowledgeExecutionLeaseInterruptionResponseSchema,
            finalization.response,
            "stored interruption acknowledgement response is invalid");
          const finalRequestDigest = createHash("sha256").update(finalization.request).digest();
          if (
            acknowledgement.executionLeaseUid !== request.executionLeaseUid ||
            !bytesEqual(acknowledgement.interruptionSha256, digest) ||
            acknowledgement.cleanupDisposition !== finalization.cleanup_disposition ||
            acknowledgement.idempotencyKey !== finalization.idempotency_key ||
            !bytesEqual(finalization.request_sha256, finalRequestDigest) ||
            response.lease === undefined ||
            !equals(ExecutionLeaseSchema, response.lease, storedLease) ||
            response.state !== stored.state || response.turn === undefined ||
            response.turn.turnUid !== storedLease.turnUid ||
            response.turn.status !== TurnStatus.CANCELLED || response.agentSession === undefined ||
            response.agentSession.agentSessionUid !== storedLease.agentSessionUid ||
            response.committedSpaceLedgerSeq !==
              decodeSequence(finalization.committed_space_ledger_seq)
          ) {
            throw new DurableLedgerInvariantError(
              "stored interruption finalization binding is invalid");
          }
          finalized = true;
        } else {
          const execution = agentTurnExecutionRow(this.#database, storedLease.turnUid!);
          const turn = readRequired(this.#database, 
            "turns",
            "turn_uid",
            storedLease.turnUid!,
            TurnSchema);
          const session = readRequired(this.#database, 
            "agent_sessions",
            "agent_session_uid",
            storedLease.agentSessionUid!,
            AgentSessionSchema);
          if (
            execution.current_execution_lease_uid !== storedLease.executionLeaseUid ||
            turn.status !== TurnStatus.RUNNING ||
            !(
              session.state === AgentSessionState.RUNNING ||
              (
                session.state === AgentSessionState.INTERRUPTING &&
                interruptionOwnsRetiredAgentTurnAsk(this.#database, 
                  storedLease.executionLeaseUid,
                  session.agentSessionUid,
                  stored.retired_agent_turn_ask_uid)
              )
            )
          ) {
            throw new DurableLedgerInvariantError(
              "unfinished interruption lost its current running execution");
          }
        }
        return {
          revocation: create(RevokeExecutionLeaseResponseSchema, {
            lease: interruption.lease,
            state: interruption.state,
          }),
          ...(finalized ? {} : { interruption, interruptionSha256: digest }),
          ...(stored.requesting_participant_uid === null
            ? {}
            : { requestingParticipantUid: stored.requesting_participant_uid }),
          issuedBeforeConsume: false,
          replayed: true,
          completionWon: false,
          deliveryRequired: !finalized,
        };
      }

      const row = executionLeaseRow(this.#database, request.executionLeaseUid);
      const lease = fromBinary(ExecutionLeaseSchema, row.message);
      validateAgentTurnLeaseShape(lease);
      const leaseTurn = readRequired(this.#database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
      if (
        options.requestingParticipantUid !== undefined &&
        this.participantInSpace(
            leaseTurn.spaceUid,
            options.requestingParticipantUid) === undefined
      ) {
        throw new DurableLedgerInvariantError(
          "requesting participant is not admitted to the lease Space");
      }
      if (row.state === ExecutionLeaseState.COMPLETED) {
        return {
          revocation: create(RevokeExecutionLeaseResponseSchema, {
            lease,
            state: ExecutionLeaseState.COMPLETED,
          }),
          ...(options.requestingParticipantUid === undefined
            ? {}
            : { requestingParticipantUid: options.requestingParticipantUid }),
          issuedBeforeConsume: false,
          replayed: true,
          completionWon: true,
          deliveryRequired: false,
        };
      }
      if (row.state === ExecutionLeaseState.ISSUED) {
        const committed = this.#revokeInitialIssuedAgentTurnInsideTransaction(
          lease,
          request,
          state,
          requestedAt,
          at,
          options.requestingParticipantUid);
        return {
          revocation: create(RevokeExecutionLeaseResponseSchema, { lease, state }),
          ...(options.requestingParticipantUid === undefined
            ? {}
            : { requestingParticipantUid: options.requestingParticipantUid }),
          issuedBeforeConsume: true,
          replayed: false,
          completionWon: false,
          deliveryRequired: false,
          committedEnvelope: committed.envelope,
          committedSpaceUid: committed.spaceUid,
          ...(committed.attentionSequence === undefined
            ? {}
            : {
              committedAttentionSequence:
                committed.attentionSequence,
            }),
        };
      }
      if (row.state !== ExecutionLeaseState.CONSUMED) {
        throw new DurableLedgerInvariantError("ExecutionLease is not CONSUMED");
      }
      if (workerGeneration === undefined || forceAt === undefined) {
        throw new DurableLedgerInvariantError(
          "consumed ExecutionLease interruption requires Worker control binding");
      }
      if (!validInterruptionGrace(requestedAt, forceAt)) {
        throw new DurableLedgerInvariantError("interruption cleanup grace is invalid");
      }
      const execution = agentTurnExecutionRow(this.#database, lease.turnUid!);
      const turn = readRequired(this.#database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
      const session = readRequired(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        lease.agentSessionUid!,
        AgentSessionSchema);
      if (
        execution.current_execution_lease_uid !== lease.executionLeaseUid ||
        turn.status !== TurnStatus.RUNNING ||
        (
          session.state !== AgentSessionState.RUNNING &&
          session.state !== AgentSessionState.WAITING_ASK
        )
      ) {
        throw new DurableLedgerInvariantError("interruption lost its current running execution");
      }
      const retiredAsk =
        this.#retireAgentTurnAskForInterruptionInsideTransaction(
          lease,
          session,
          workerGeneration,
          request.reasonRef,
          options.requestingParticipantUid,
          requestedAt,
          at);
      const interruption = create(ExecutionLeaseInterruptionSchema, {
        lease,
        state,
        reasonRef: request.reasonRef,
        workerGeneration,
        forceAt,
      });
      const interruptionBytes = canonicalProtoBytes(
        ExecutionLeaseInterruptionSchema,
        interruption);
      const interruptionSha256 = createHash("sha256").update(interruptionBytes).digest();
      const changed = this.#database.query(
        `UPDATE execution_leases SET state = ?
         WHERE execution_lease_uid = ? AND state = ?`).run(state, lease.executionLeaseUid, ExecutionLeaseState.CONSUMED);
      if (changed.changes !== 1) {
        throw new DurableLedgerInvariantError("ExecutionLease interruption CAS lost");
      }
      this.#database.query(
        `INSERT INTO execution_lease_interruptions(
         execution_lease_uid, prior_state, state, reason_ref, requesting_participant_uid,
         revoke_request_sha256, revoke_request, worker_generation, force_at,
         interruption_sha256, interruption, requested_at,
         retired_agent_turn_ask_uid
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        lease.executionLeaseUid,
        ExecutionLeaseState.CONSUMED,
        state,
        request.reasonRef,
        options.requestingParticipantUid ?? null,
        requestSha256,
        requestBytes,
        encodeSequence(workerGeneration),
        toBinary(TimestampSchema, forceAt, { writeUnknownFields: false }),
        interruptionSha256,
        interruptionBytes,
        toBinary(TimestampSchema, requestedAt, { writeUnknownFields: false }),
        retiredAsk.askUid ?? null);
      return {
        revocation: create(RevokeExecutionLeaseResponseSchema, { lease, state }),
        interruption,
        interruptionSha256,
        ...(options.requestingParticipantUid === undefined
          ? {}
          : { requestingParticipantUid: options.requestingParticipantUid }),
        issuedBeforeConsume: false,
        replayed: false,
        completionWon: false,
        deliveryRequired: true,
        ...(retiredAsk.envelope === undefined
          ? {}
          : {
            committedEnvelope: retiredAsk.envelope,
            committedSpaceUid: session.spaceUid,
            committedAttentionSequence: retiredAsk.attentionSequence,
          }),
      };
    });
    try {
      const {
        committedEnvelope,
        committedSpaceUid,
        committedAttentionSequence,
        ...result
      } = transaction.immediate();
      if (committedEnvelope !== undefined && committedSpaceUid !== undefined) {
        if (options.deferPublish === true) {
          return {
            ...result,
            deferredCommit: {
              spaceUid: committedSpaceUid,
              envelope: committedEnvelope,
              ...(committedAttentionSequence === undefined
                ? {}
                : { attentionSequence: committedAttentionSequence }),
            },
          };
        }
        this.#publishCommit(committedSpaceUid, [committedEnvelope]);
        if (committedAttentionSequence !== undefined) {
          this.#publishAttentionChange(committedAttentionSequence);
        }
      }
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  /** Finalizes one revoked/expired AGENT_TURN only after trusted graceful cleanup evidence. */
  acknowledgeAgentTurnExecutionLeaseInterruption(
    request: AcknowledgeExecutionLeaseInterruptionRequest,
    workerGeneration: bigint,
    at: Date = this.#clock()): AcknowledgeExecutionLeaseInterruptionResponse {
    if (
      request.cleanupDisposition !==
        ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED &&
      request.cleanupDisposition !== ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED
    ) {
      throw new DurableLedgerInvariantError(
        "Worker interruption acknowledgement cleanup disposition is invalid");
    }
    return this.#finalizeAgentTurnExecutionLeaseInterruption(
      request,
      workerGeneration,
      "worker",
      at);
  }

  /** Finalizes only from digest-bound native proof after the stored force deadline. */
  finalizeAgentTurnExecutionLeaseForcedCleanup(
    executionLeaseUid: string,
    workerGeneration: bigint,
    interruptionSha256: Uint8Array,
    at: Date = this.#clock()): AcknowledgeExecutionLeaseInterruptionResponse {
    requireUID(executionLeaseUid, "execution_lease_uid");
    if (interruptionSha256.byteLength !== 32) {
      throw new DurableLedgerInvariantError("forced-cleanup proof binding is invalid");
    }
    const request = create(AcknowledgeExecutionLeaseInterruptionRequestSchema, {
      executionLeaseUid,
      interruptionSha256: Uint8Array.from(interruptionSha256),
      cleanupDisposition:
        ExecutionInterruptionCleanupDisposition.FORCED_PROCESS_GROUP_TERMINATION,
      idempotencyKey: `forced-process-group-termination:${workerGeneration}:${
        Buffer.from(interruptionSha256).toString("hex")
      }`,
    });
    return this.#finalizeAgentTurnExecutionLeaseInterruption(
      request,
      workerGeneration,
      "trustedSupervisor",
      at);
  }

  acknowledgeBudgetConsumedLeaseSupersession(
    request: AcknowledgeExecutionLeaseInterruptionRequest,
    workerGeneration: bigint,
    at: Date = this.#clock()): AcknowledgeExecutionLeaseInterruptionResponse {
    if (
      request.cleanupDisposition !==
        ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED &&
      request.cleanupDisposition !==
        ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED
    ) {
      throw new DurableLedgerInvariantError(
        "Budget supersession acknowledgement cleanup disposition is invalid");
    }
    return this.#finalizeBudgetConsumedLeaseSupersession(
      request,
      workerGeneration,
      "worker",
      at);
  }

  finalizeBudgetConsumedLeaseForcedCleanup(
    executionLeaseUid: string,
    workerGeneration: bigint,
    interruptionSha256: Uint8Array,
    at: Date = this.#clock()): AcknowledgeExecutionLeaseInterruptionResponse {
    requireUID(executionLeaseUid, "execution_lease_uid");
    if (interruptionSha256.byteLength !== 32) {
      throw new DurableLedgerInvariantError(
        "Budget supersession forced-cleanup proof binding is invalid");
    }
    return this.#finalizeBudgetConsumedLeaseSupersession(
      create(AcknowledgeExecutionLeaseInterruptionRequestSchema, {
        executionLeaseUid,
        interruptionSha256: Uint8Array.from(interruptionSha256),
        cleanupDisposition:
          ExecutionInterruptionCleanupDisposition
            .FORCED_PROCESS_GROUP_TERMINATION,
        idempotencyKey:
          `budget-forced-process-group-termination:${workerGeneration}:${
            Buffer.from(interruptionSha256).toString("hex")
          }`,
      }),
      workerGeneration,
      "trustedSupervisor",
      at);
  }

  acknowledgeAccountingCapSiblingSuspension(
    request: AcknowledgeExecutionLeaseInterruptionRequest,
    workerGeneration: bigint,
    at: Date = this.#clock()): AcknowledgeExecutionLeaseInterruptionResponse {
    if (
      request.cleanupDisposition !==
        ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED &&
      request.cleanupDisposition !==
        ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED
    ) {
      throw new DurableLedgerInvariantError(
        "accounting suspension acknowledgement cleanup disposition is invalid");
    }
    return this.#finalizeAccountingCapSiblingSuspension(
      request,
      workerGeneration,
      "worker",
      at);
  }

  finalizeAccountingCapSiblingForcedCleanup(
    executionLeaseUid: string,
    workerGeneration: bigint,
    interruptionSha256: Uint8Array,
    at: Date = this.#clock()): AcknowledgeExecutionLeaseInterruptionResponse {
    requireUID(executionLeaseUid, "execution_lease_uid");
    if (interruptionSha256.byteLength !== 32) {
      throw new DurableLedgerInvariantError(
        "accounting suspension forced-cleanup proof binding is invalid");
    }
    return this.#finalizeAccountingCapSiblingSuspension(
      create(AcknowledgeExecutionLeaseInterruptionRequestSchema, {
        executionLeaseUid,
        interruptionSha256: Uint8Array.from(interruptionSha256),
        cleanupDisposition:
          ExecutionInterruptionCleanupDisposition
            .FORCED_PROCESS_GROUP_TERMINATION,
        idempotencyKey:
          `accounting-cap-forced-process-group-termination:${workerGeneration}:${
            Buffer.from(interruptionSha256).toString("hex")
          }`,
      }),
      workerGeneration,
      "trustedSupervisor",
      at);
  }

  #finalizeAccountingCapSiblingSuspension(
    request: AcknowledgeExecutionLeaseInterruptionRequest,
    workerGeneration: bigint,
    authority: "worker" | "trustedSupervisor",
    at: Date): AcknowledgeExecutionLeaseInterruptionResponse {
    requireUID(request.executionLeaseUid, "execution_lease_uid");
    if (
      request.interruptionSha256.byteLength !== 32 ||
      request.idempotencyKey.length === 0 ||
      workerGeneration <= 0n ||
      workerGeneration > MAX_UINT64 ||
      (
        authority === "trustedSupervisor" &&
        request.cleanupDisposition !==
          ExecutionInterruptionCleanupDisposition
            .FORCED_PROCESS_GROUP_TERMINATION
      )
    ) {
      throw new DurableLedgerInvariantError(
        "accounting suspension finalization binding is invalid");
    }
    const requestBytes = canonicalProtoBytes(
      AcknowledgeExecutionLeaseInterruptionRequestSchema,
      request);
    const requestSha256 = createHash("sha256")
      .update(requestBytes)
      .digest();
    const finalizedAt = timestamp(at);
    const transaction = this.#database.transaction(() => {
      const validatedInterruption = this.findExecutionLeaseInterruption(
        request.executionLeaseUid);
      if (
        validatedInterruption === undefined ||
        validatedInterruption.request.reasonRef !==
          "accounting_cap_exceeded"
      ) {
        throw new DurableLedgerInvariantError(
          "ExecutionLease has no valid accounting suspension interruption");
      }
      const row = this.#database.query(
        `SELECT suspension.worker_generation,
                suspension.interruption_sha256,
                suspension.requested_at,
                interruption.force_at, interruption.reason_ref,
                finalization.cleanup_disposition,
                finalization.idempotency_key,
                finalization.request_sha256,
                finalization.request, finalization.response
         FROM accounting_cap_sibling_suspensions AS suspension
         JOIN execution_lease_interruptions AS interruption
           ON interruption.execution_lease_uid =
                suspension.execution_lease_uid
         LEFT JOIN accounting_cap_sibling_suspension_finalizations
           AS finalization
           ON finalization.execution_lease_uid =
                suspension.execution_lease_uid
         WHERE suspension.execution_lease_uid = ?
           AND suspension.prior_lease_state = ?`).get(
        request.executionLeaseUid,
        ExecutionLeaseState.CONSUMED) as {
        worker_generation: SQLiteBlob;
        interruption_sha256: SQLiteBlob;
        requested_at: SQLiteBlob;
        force_at: SQLiteBlob;
        reason_ref: string;
        cleanup_disposition: number | null;
        idempotency_key: string | null;
        request_sha256: SQLiteBlob | null;
        request: SQLiteBlob | null;
        response: SQLiteBlob | null;
      } | null;
      if (
        row === null ||
        row.reason_ref !== "accounting_cap_exceeded" ||
        decodeSequence(row.worker_generation) !== workerGeneration ||
        !bytesEqual(
          row.interruption_sha256,
          request.interruptionSha256)
      ) {
        throw new DurableLedgerInvariantError(
          "ExecutionLease has no matching accounting suspension");
      }
      if (row.response !== null) {
        if (
          row.cleanup_disposition !== request.cleanupDisposition ||
          row.idempotency_key !== request.idempotencyKey ||
          row.request_sha256 === null ||
          row.request === null ||
          !bytesEqual(row.request_sha256, requestSha256) ||
          !bytesEqual(row.request, requestBytes)
        ) {
          throw new DurableLedgerInvariantError(
            "accounting suspension finalization replay conflicts");
        }
        return {
          response: decodeStoredCanonical(
            AcknowledgeExecutionLeaseInterruptionResponseSchema,
            row.response,
            "stored accounting suspension response is invalid"),
          attentionSequence: undefined,
        };
      }
      const requestedAt = decodeStoredCanonical(
        TimestampSchema,
        row.requested_at,
        "stored accounting suspension cutoff is invalid");
      const forceAt = decodeStoredCanonical(
        TimestampSchema,
        row.force_at,
        "stored accounting suspension deadline is invalid");
      const deadlineComparison = compareTimestamps(finalizedAt, forceAt);
      if (
        !validInterruptionGrace(requestedAt, forceAt) ||
        (authority === "worker" && deadlineComparison >= 0) ||
        (authority === "trustedSupervisor" && deadlineComparison < 0)
      ) {
        throw new DurableLedgerInvariantError(
          "accounting suspension finalization missed its durable deadline");
      }
      const leaseRow = executionLeaseRow(this.#database, 
        request.executionLeaseUid);
      const lease = decodeStoredCanonical(
        ExecutionLeaseSchema,
        leaseRow.message,
        "stored accounting suspension ExecutionLease is invalid");
      const execution = agentTurnExecutionRow(this.#database, lease.turnUid!);
      const turn = readRequired(this.#database, 
        "turns",
        "turn_uid",
        lease.turnUid!,
        TurnSchema);
      const session = readRequired(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        lease.agentSessionUid!,
        AgentSessionSchema);
      const dispatch = readRequired(this.#database, 
        "dispatches",
        "dispatch_uid",
        lease.dispatchUid!,
        DispatchSchema);
      if (
        leaseRow.state !== ExecutionLeaseState.REVOKED ||
        execution.current_execution_lease_uid !==
          lease.executionLeaseUid ||
        turn.status !== TurnStatus.RUNNING ||
        session.state !== AgentSessionState.RUNNING ||
        dispatch.status !== DispatchStatus.RUNNING
      ) {
        throw new DurableLedgerInvariantError(
          "accounting suspension lost its running sibling");
      }
      session.state = AgentSessionState.DISCONNECTED;
      session.lastError = create(ErrorSchema, {
        code: ErrorCode.FAILED_PRECONDITION,
        message: "execution suspended after shared accounting cap exhaustion",
        retryable: true,
      });
      session.updatedAt = clone(TimestampSchema, finalizedAt);
      updateEntity(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        session.agentSessionUid,
        AgentSessionSchema,
        session);
      const response = create(
        AcknowledgeExecutionLeaseInterruptionResponseSchema,
        {
          lease,
          state: ExecutionLeaseState.REVOKED,
          turn,
          agentSession: session,
          committedSpaceLedgerSeq: this.lastSequence(turn.spaceUid),
        });
      const responseBytes = canonicalProtoBytes(
        AcknowledgeExecutionLeaseInterruptionResponseSchema,
        response);
      const responseSha256 = createHash("sha256")
        .update(responseBytes)
        .digest();
      const finalizationSha256 =
        accountingCapSiblingSuspensionFinalizationDigest({
          executionLeaseUid: lease.executionLeaseUid,
          cleanupDisposition: request.cleanupDisposition,
          requestSha256,
          responseSha256,
          workerGeneration,
          interruptionSha256: row.interruption_sha256,
          finalizedAt,
        });
      this.#database.query(
        `INSERT INTO accounting_cap_sibling_suspension_finalizations(
           execution_lease_uid, cleanup_disposition, idempotency_key,
           request_sha256, request, response_sha256, response,
           worker_generation, interruption_sha256, finalized_at,
           finalization_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        lease.executionLeaseUid,
        request.cleanupDisposition,
        request.idempotencyKey,
        requestSha256,
        requestBytes,
        responseSha256,
        responseBytes,
        encodeSequence(workerGeneration),
        row.interruption_sha256,
        canonicalProtoBytes(TimestampSchema, finalizedAt),
        finalizationSha256);
      return {
        response,
        attentionSequence:
          this.#advanceAttentionSequenceInsideTransaction(),
      };
    });
    try {
      const result = transaction.immediate();
      if (result.attentionSequence !== undefined) {
        this.#publishAttentionChange(result.attentionSequence);
      }
      return result.response;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  #finalizeAgentTurnExecutionLeaseInterruption(
    request: AcknowledgeExecutionLeaseInterruptionRequest,
    workerGeneration: bigint,
    authority: "worker" | "trustedSupervisor",
    at: Date): AcknowledgeExecutionLeaseInterruptionResponse {
    requireUID(request.executionLeaseUid, "execution_lease_uid");
    if (request.interruptionSha256.byteLength !== 32 || request.idempotencyKey.length === 0) {
      throw new DurableLedgerInvariantError("interruption acknowledgement binding is invalid");
    }
    if (authority === "trustedSupervisor" && request.cleanupDisposition !==
      ExecutionInterruptionCleanupDisposition.FORCED_PROCESS_GROUP_TERMINATION) {
      throw new DurableLedgerInvariantError(
        "trusted forced-cleanup disposition is invalid");
    }
    if (workerGeneration <= 0n || workerGeneration > MAX_UINT64) {
      throw new DurableLedgerInvariantError(
        "interruption acknowledgement Worker generation is invalid");
    }
    const requestBytes = canonicalProtoBytes(
      AcknowledgeExecutionLeaseInterruptionRequestSchema,
      request);
    const requestSha256 = createHash("sha256").update(requestBytes).digest();
    const finalizedAt = timestamp(at);
    const transaction = this.#database.transaction(() => {
      const interruptionRow = this.#database.query(
        `SELECT state, reason_ref, requesting_participant_uid,
                worker_generation, force_at, requested_at,
                retired_agent_turn_ask_uid,
                interruption_sha256, interruption
         FROM execution_lease_interruptions WHERE execution_lease_uid = ?`).get(request.executionLeaseUid) as {
        state: number;
        reason_ref: string;
        requesting_participant_uid: string | null;
        worker_generation: SQLiteBlob;
        force_at: SQLiteBlob;
        requested_at: SQLiteBlob;
        retired_agent_turn_ask_uid: string | null;
        interruption_sha256: SQLiteBlob;
        interruption: SQLiteBlob;
      } | null;
      if (interruptionRow === null) {
        throw new DurableLedgerInvariantError("ExecutionLease has no active interruption");
      }
      if (
        interruptionRow.reason_ref === "budget_cap_decreased" ||
        interruptionRow.reason_ref === "accounting_cap_exceeded"
      ) {
        throw new DurableLedgerInvariantError(
          "nonterminal accounting suspension cannot use terminal interruption finalization");
      }
      const interruption = decodeStoredCanonical(
        ExecutionLeaseInterruptionSchema,
        interruptionRow.interruption,
        "stored ExecutionLeaseInterruption is invalid");
      const interruptionDigest = createHash("sha256")
        .update(interruptionRow.interruption)
        .digest();
      if (decodeSequence(interruptionRow.worker_generation) !== workerGeneration) {
        throw new DurableLedgerInvariantError(
          "interruption acknowledgement Worker generation mismatch");
      }
      if (
        !bytesEqual(interruptionRow.interruption_sha256, interruptionDigest) ||
        !bytesEqual(request.interruptionSha256, interruptionDigest)
      ) {
        throw new DurableLedgerInvariantError("interruption acknowledgement digest mismatch");
      }
      const leaseRow = executionLeaseRow(this.#database, request.executionLeaseUid);
      const lease = fromBinary(ExecutionLeaseSchema, leaseRow.message);
      validateAgentTurnLeaseShape(lease);
      const forceAt = decodeStoredCanonical(
        TimestampSchema,
        interruptionRow.force_at,
        "stored ExecutionLeaseInterruption force_at is invalid");
      const requestedAt = decodeStoredCanonical(
        TimestampSchema,
        interruptionRow.requested_at,
        "stored ExecutionLeaseInterruption requested_at is invalid");
      if (
        (leaseRow.state !== ExecutionLeaseState.REVOKED &&
          leaseRow.state !== ExecutionLeaseState.EXPIRED) ||
        leaseRow.state !== interruptionRow.state ||
        interruption.state !== leaseRow.state || interruption.lease === undefined ||
        !equals(ExecutionLeaseSchema, interruption.lease, lease) ||
        interruption.reasonRef !== interruptionRow.reason_ref ||
        interruption.workerGeneration !== workerGeneration ||
        interruption.forceAt === undefined || !equals(TimestampSchema, interruption.forceAt, forceAt) ||
        !validInterruptionGrace(requestedAt, forceAt)
      ) {
        throw new DurableLedgerInvariantError("interruption acknowledgement lost revoked truth");
      }
      const storedFinalization = this.#database.query(
        `SELECT cleanup_disposition, idempotency_key, request_sha256, request,
                response, committed_space_ledger_seq
         FROM execution_lease_interruption_finalizations
         WHERE execution_lease_uid = ?`).get(request.executionLeaseUid) as {
        cleanup_disposition: number;
        idempotency_key: string;
        request_sha256: SQLiteBlob;
        request: SQLiteBlob;
        response: SQLiteBlob;
        committed_space_ledger_seq: SQLiteBlob;
      } | null;
      if (storedFinalization !== null) {
        const response = decodeStoredCanonical(
          AcknowledgeExecutionLeaseInterruptionResponseSchema,
          storedFinalization.response,
          "stored interruption acknowledgement response is invalid");
        const durableTurn = readRequired(this.#database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
        const responseSession = response.agentSession;
        const expectedSessionState = responseSession?.providerSessionRef === undefined ||
            storedFinalization.cleanup_disposition ===
              ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED
          ? AgentSessionState.READY
          : AgentSessionState.DISCONNECTED;
        const exactReplay =
          storedFinalization.cleanup_disposition === request.cleanupDisposition &&
          storedFinalization.idempotency_key === request.idempotencyKey &&
          bytesEqual(storedFinalization.request_sha256, requestSha256) &&
          bytesEqual(storedFinalization.request, requestBytes);
        if (
          (!exactReplay && authority !== "trustedSupervisor") ||
          response.lease === undefined || !equals(ExecutionLeaseSchema, response.lease, lease) ||
          response.state !== leaseRow.state || response.turn === undefined ||
          !equals(TurnSchema, response.turn, durableTurn) || responseSession === undefined ||
          responseSession.agentSessionUid !== lease.agentSessionUid ||
          responseSession.participantUid !== lease.participantUid ||
          responseSession.spaceUid !== durableTurn.spaceUid ||
          responseSession.threadUid !== durableTurn.threadUid ||
          responseSession.state !== expectedSessionState ||
          response.committedSpaceLedgerSeq !==
            decodeSequence(storedFinalization.committed_space_ledger_seq)
        ) {
          throw new DurableLedgerInvariantError(
            "ExecutionLease interruption acknowledgement replay conflicts");
        }
        return {
          replayed: true as const,
          response,
          envelopes: [] as EventEnvelope[],
          spaceUid: undefined,
          attentionSequence: undefined,
        };
      }
      const deadlineComparison = compareTimestamps(finalizedAt, forceAt);
      if (authority === "worker" && deadlineComparison >= 0) {
        throw new DurableLedgerInvariantError(
          "Worker interruption acknowledgement missed its cleanup deadline");
      }
      if (authority === "trustedSupervisor" && deadlineComparison < 0) {
        throw new DurableLedgerInvariantError(
          "forced cleanup preceded its durable deadline");
      }
      const execution = agentTurnExecutionRow(this.#database, lease.turnUid!);
      const session = readRequired(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        lease.agentSessionUid!,
        AgentSessionSchema);
      const turn = readRequired(this.#database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
      if (
        interruptionRow.requesting_participant_uid !== null &&
        this.participantInSpace(
            turn.spaceUid,
            interruptionRow.requesting_participant_uid) === undefined
      ) {
        throw new DurableLedgerInvariantError(
          "stored interruption requesting participant is not admitted to the lease Space");
      }
      if (
        execution.current_execution_lease_uid !== lease.executionLeaseUid ||
        !(
          session.state === AgentSessionState.RUNNING ||
          (
            session.state === AgentSessionState.INTERRUPTING &&
            interruptionOwnsRetiredAgentTurnAsk(this.#database, 
              lease.executionLeaseUid,
              session.agentSessionUid,
              interruptionRow.retired_agent_turn_ask_uid)
          )
        ) ||
        turn.status !== TurnStatus.RUNNING ||
        turn.dispatchUid !== lease.dispatchUid || turn.participantUid !== lease.participantUid
      ) {
        throw new DurableLedgerInvariantError("interruption finalization lost its running Turn");
      }
      const dispatch = readRequired(this.#database, 
        "dispatches",
        "dispatch_uid",
        lease.dispatchUid!,
        DispatchSchema);
      const targets = dispatch.targets.map((target) =>
        create(DispatchTargetSchema, {
          participantUid: target.participantUid,
          turnUid: target.turnUid,
          turnStatus: target.turnUid === turn.turnUid
            ? TurnStatus.CANCELLED
            : target.turnStatus,
        })
      );
      const dispatchStatus = aggregateDispatchStatus(targets.map((target) => target.turnStatus));
      const dispatchSnapshot = create(DispatchStatusChangedSchema, {
        dispatchUid: dispatch.dispatchUid,
        status: dispatchStatus,
        targets,
        ...(terminalDispatch(dispatchStatus) ? { completedAt: finalizedAt } : {}),
      });
      let terminalUsage = turn.usage;
      if (lease.authority?.obligations?.reportUsage === true) {
        const usageState = this.#database.query(
          `SELECT cumulative_usage FROM execution_lease_usage_state
           WHERE execution_lease_uid = ?`).get(lease.executionLeaseUid) as { cumulative_usage: SQLiteBlob } | null;
        const finalLeaseUsage = usageState === null
          ? create(TurnUsageSchema)
          : decodeStoredCanonical(
            TurnUsageSchema,
            usageState.cumulative_usage,
            "stored interrupted lease cumulative usage is invalid");
        terminalUsage = accountTerminalAgentTurnUsageInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, 
          lease,
          session,
          turn,
          finalLeaseUsage,
          finalizedAt,
          requestedAt);
      }
      const envelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, session.spaceUid, {
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "turnCancelled",
            value: create(TurnCancelledSchema, {
              turnUid: turn.turnUid,
              ...(terminalUsage === undefined ? {} : { usage: terminalUsage }),
              error: harnessInterruptionError(
                interruptionRow.reason_ref,
                session),
              completedAt: finalizedAt,
              dispatchStatusChanged: dispatchSnapshot,
            }),
          },
        }),
        ...(
          interruptionRow.state === ExecutionLeaseState.EXPIRED &&
            interruptionRow.reason_ref === "lease_expired" &&
            interruptionRow.requesting_participant_uid === null
            ? {}
            : {
              participantUid:
                interruptionRow.requesting_participant_uid ??
                  lease.participantUid,
            }
        ),
        emittedAt: at,
      });
      validateDispatchAggregates(this.#database, session.spaceUid);
      const bound = session.providerSessionRef !== undefined;
      const confirmedReady = request.cleanupDisposition ===
        ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED;
      session.state = !bound || confirmedReady
        ? AgentSessionState.READY
        : AgentSessionState.DISCONNECTED;
      session.lastError = session.state === AgentSessionState.DISCONNECTED
        ? create(ErrorSchema, {
          code: ErrorCode.CANCELLED,
          message: "execution interrupted before provider readiness was confirmed",
          retryable: true,
        })
        : undefined;
      session.updatedAt = clone(TimestampSchema, finalizedAt);
      updateEntity(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        session.agentSessionUid,
        AgentSessionSchema,
        session);
      const committedTurn = readRequired(this.#database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
      const response = create(AcknowledgeExecutionLeaseInterruptionResponseSchema, {
        lease,
        state: leaseRow.state,
        turn: committedTurn,
        agentSession: session,
        committedSpaceLedgerSeq: envelope.seq,
      });
      const responseBytes = canonicalProtoBytes(
        AcknowledgeExecutionLeaseInterruptionResponseSchema,
        response);
      this.#database.query(
        `INSERT INTO execution_lease_interruption_finalizations(
           execution_lease_uid, cleanup_disposition, idempotency_key,
           request_sha256, request, response, committed_space_ledger_seq, finalized_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        lease.executionLeaseUid,
        request.cleanupDisposition,
        request.idempotencyKey,
        requestSha256,
        requestBytes,
        responseBytes,
        encodeSequence(envelope.seq),
        toBinary(TimestampSchema, finalizedAt, { writeUnknownFields: false }));
      return {
        replayed: false as const,
        response,
        envelopes: [envelope],
        spaceUid: session.spaceUid,
        attentionSequence:
          this.#advanceAttentionSequenceInsideTransaction(),
      };
    });
    try {
      const result = transaction.immediate();
      if (!result.replayed && result.spaceUid !== undefined) {
        this.#publishCommit(result.spaceUid, result.envelopes);
        this.#publishAttentionChange(result.attentionSequence!);
      }
      if (result.replayed) {
        const validated = this.findExecutionLeaseInterruptionFinalization(
          request.executionLeaseUid);
        if (
          validated === undefined ||
          !equals(
            AcknowledgeExecutionLeaseInterruptionResponseSchema,
            validated,
            result.response)
        ) {
          throw new DurableLedgerInvariantError(
            "stored interruption finalization replay is invalid");
        }
      }
      return result.response;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  #finalizeBudgetConsumedLeaseSupersession(
    request: AcknowledgeExecutionLeaseInterruptionRequest,
    workerGeneration: bigint,
    authority: "worker" | "trustedSupervisor",
    at: Date): AcknowledgeExecutionLeaseInterruptionResponse {
    requireUID(request.executionLeaseUid, "execution_lease_uid");
    if (
      request.interruptionSha256.byteLength !== 32 ||
      request.idempotencyKey.length === 0 ||
      workerGeneration <= 0n ||
      workerGeneration > MAX_UINT64
    ) {
      throw new DurableLedgerInvariantError(
        "Budget supersession acknowledgement binding is invalid");
    }
    if (
      authority === "trustedSupervisor" &&
      request.cleanupDisposition !==
        ExecutionInterruptionCleanupDisposition
          .FORCED_PROCESS_GROUP_TERMINATION
    ) {
      throw new DurableLedgerInvariantError(
        "Budget supersession trusted cleanup disposition is invalid");
    }
    const requestBytes = canonicalProtoBytes(
      AcknowledgeExecutionLeaseInterruptionRequestSchema,
      request);
    const requestSha256 = createHash("sha256")
      .update(requestBytes)
      .digest();
    const finalizedAt = timestamp(at);
    const transaction = this.#database.transaction(() => {
      const validatedInterruption = this.findExecutionLeaseInterruption(
        request.executionLeaseUid);
      if (
        validatedInterruption === undefined ||
        validatedInterruption.request.reasonRef !== "budget_cap_decreased"
      ) {
        throw new DurableLedgerInvariantError(
          "ExecutionLease has no valid Budget supersession interruption");
      }
      const row = this.#database.query(
        `SELECT supersession.budget_uid, supersession.revision_count,
                supersession.invalidation_sha256,
                supersession.worker_generation,
                supersession.interruption_sha256,
                supersession.requested_at,
                supersession.supersession_sha256,
                interruption.state, interruption.reason_ref,
                interruption.force_at, interruption.interruption
         FROM budget_consumed_lease_supersessions AS supersession
         JOIN execution_lease_interruptions AS interruption
           ON interruption.execution_lease_uid =
              supersession.execution_lease_uid
         WHERE supersession.execution_lease_uid = ?`).get(request.executionLeaseUid) as {
        budget_uid: string;
        revision_count: number;
        invalidation_sha256: SQLiteBlob;
        worker_generation: SQLiteBlob;
        interruption_sha256: SQLiteBlob;
        requested_at: SQLiteBlob;
        supersession_sha256: SQLiteBlob;
        state: number;
        reason_ref: string;
        force_at: SQLiteBlob;
        interruption: SQLiteBlob;
      } | null;
      if (row === null) {
        throw new DurableLedgerInvariantError(
          "ExecutionLease has no Budget supersession");
      }
      const interruption = decodeStoredCanonical(
        ExecutionLeaseInterruptionSchema,
        row.interruption,
        "stored Budget supersession interruption is invalid");
      const requestedAt = decodeStoredCanonical(
        TimestampSchema,
        row.requested_at,
        "stored Budget supersession cutoff is invalid");
      const forceAt = decodeStoredCanonical(
        TimestampSchema,
        row.force_at,
        "stored Budget supersession force deadline is invalid");
      if (
        row.state !== ExecutionLeaseState.REVOKED ||
        row.reason_ref !== "budget_cap_decreased" ||
        decodeSequence(row.worker_generation) !== workerGeneration ||
        !bytesEqual(row.interruption_sha256, request.interruptionSha256) ||
        !bytesEqual(
          row.interruption_sha256,
          createHash("sha256").update(row.interruption).digest()) ||
        interruption.lease === undefined ||
        interruption.lease.executionLeaseUid !==
          request.executionLeaseUid ||
        interruption.state !== ExecutionLeaseState.REVOKED ||
        interruption.reasonRef !== "budget_cap_decreased" ||
        interruption.workerGeneration !== workerGeneration ||
        interruption.forceAt === undefined ||
        !equals(TimestampSchema, interruption.forceAt, forceAt) ||
        !validInterruptionGrace(requestedAt, forceAt) ||
        !bytesEqual(
          row.supersession_sha256,
          budgetConsumedLeaseSupersessionDigest({
            executionLeaseUid: request.executionLeaseUid,
            budgetUid: row.budget_uid,
            revisionCount: row.revision_count,
            invalidationSha256: row.invalidation_sha256,
            workerGeneration,
            interruptionSha256: row.interruption_sha256,
            requestedAt,
          }))
      ) {
        throw new DurableLedgerInvariantError(
          "stored Budget supersession binding is inconsistent");
      }
      const existing = this.#database.query(
        `SELECT cleanup_disposition, idempotency_key, request_sha256,
                request, response
         FROM budget_consumed_lease_supersession_finalizations
         WHERE execution_lease_uid = ?`).get(request.executionLeaseUid) as {
        cleanup_disposition: number;
        idempotency_key: string;
        request_sha256: SQLiteBlob;
        request: SQLiteBlob;
        response: SQLiteBlob;
      } | null;
      if (existing !== null) {
        if (
          existing.cleanup_disposition !== request.cleanupDisposition ||
          existing.idempotency_key !== request.idempotencyKey ||
          !bytesEqual(existing.request_sha256, requestSha256) ||
          !bytesEqual(existing.request, requestBytes)
        ) {
          throw new DurableLedgerInvariantError(
            "Budget supersession finalization replay conflicts");
        }
        return {
          response: decodeStoredCanonical(
            AcknowledgeExecutionLeaseInterruptionResponseSchema,
            existing.response,
            "stored Budget supersession response is invalid"),
          attentionSequence: undefined,
        };
      }
      if (
        this.#database.query(
          `SELECT 1 FROM execution_lease_interruption_finalizations
           WHERE execution_lease_uid = ?`).get(request.executionLeaseUid) !== null
      ) {
        throw new DurableLedgerInvariantError(
          "Budget supersession already used terminal finalization");
      }
      const deadlineComparison = compareTimestamps(finalizedAt, forceAt);
      if (authority === "worker" && deadlineComparison >= 0) {
        throw new DurableLedgerInvariantError(
          "Worker Budget supersession acknowledgement missed its deadline");
      }
      if (authority === "trustedSupervisor" && deadlineComparison < 0) {
        throw new DurableLedgerInvariantError(
          "Budget supersession forced cleanup preceded its deadline");
      }
      const leaseRow = executionLeaseRow(this.#database, request.executionLeaseUid);
      const lease = decodeStoredCanonical(
        ExecutionLeaseSchema,
        leaseRow.message,
        "stored Budget supersession ExecutionLease is invalid");
      const execution = agentTurnExecutionRow(this.#database, lease.turnUid!);
      const turn = readRequired(this.#database, 
        "turns",
        "turn_uid",
        lease.turnUid!,
        TurnSchema);
      const session = readRequired(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        lease.agentSessionUid!,
        AgentSessionSchema);
      const dispatch = readRequired(this.#database, 
        "dispatches",
        "dispatch_uid",
        lease.dispatchUid!,
        DispatchSchema);
      if (
        leaseRow.state !== ExecutionLeaseState.REVOKED ||
        execution.current_execution_lease_uid !== lease.executionLeaseUid ||
        turn.status !== TurnStatus.RUNNING ||
        session.state !== AgentSessionState.RUNNING ||
        dispatch.status !== DispatchStatus.RUNNING ||
        !dispatch.targets.some((target) =>
          target.turnUid === turn.turnUid &&
          target.participantUid === turn.participantUid &&
          target.turnStatus === TurnStatus.RUNNING
        )
      ) {
        throw new DurableLedgerInvariantError(
          "Budget supersession finalization lost its running execution");
      }
      session.state = AgentSessionState.DISCONNECTED;
      session.lastError = create(ErrorSchema, {
        code: ErrorCode.FAILED_PRECONDITION,
        message: "execution suspended after Budget cap decrease",
        retryable: true,
      });
      session.updatedAt = clone(TimestampSchema, finalizedAt);
      updateEntity(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        session.agentSessionUid,
        AgentSessionSchema,
        session);
      const ledgerHead = this.lastSequence(turn.spaceUid);
      const response = create(
        AcknowledgeExecutionLeaseInterruptionResponseSchema,
        {
          lease,
          state: ExecutionLeaseState.REVOKED,
          turn,
          agentSession: session,
          committedSpaceLedgerSeq: ledgerHead,
        });
      const responseBytes = canonicalProtoBytes(
        AcknowledgeExecutionLeaseInterruptionResponseSchema,
        response);
      const responseSha256 = createHash("sha256")
        .update(responseBytes)
        .digest();
      const finalizationSha256 =
        budgetConsumedLeaseSupersessionFinalizationDigest({
          executionLeaseUid: lease.executionLeaseUid,
          cleanupDisposition: request.cleanupDisposition,
          requestSha256,
          responseSha256,
          workerGeneration,
          interruptionSha256: row.interruption_sha256,
          finalizedAt,
        });
      this.#database.query(
        `INSERT INTO budget_consumed_lease_supersession_finalizations(
           execution_lease_uid, cleanup_disposition, idempotency_key,
           request_sha256, request, response_sha256, response,
           worker_generation, interruption_sha256, finalized_at,
           finalization_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        lease.executionLeaseUid,
        request.cleanupDisposition,
        request.idempotencyKey,
        requestSha256,
        requestBytes,
        responseSha256,
        responseBytes,
        encodeSequence(workerGeneration),
        row.interruption_sha256,
        canonicalProtoBytes(TimestampSchema, finalizedAt),
        finalizationSha256);
      return {
        response,
        attentionSequence:
          this.#advanceAttentionSequenceInsideTransaction(),
      };
    });
    try {
      const result = transaction.immediate();
      if (result.attentionSequence !== undefined) {
        this.#publishAttentionChange(result.attentionSequence);
      }
      return result.response;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  bindAgentSessionProvider(
    request: BindAgentSessionProviderRequest): BindAgentSessionProviderResponse {
    requireUID(request.executionLeaseUid, "execution_lease_uid");
    if (request.providerSessionRef.length === 0 || request.idempotencyKey.length === 0) {
      throw new DurableLedgerInvariantError("provider binding requires a ref and idempotency key");
    }
    const requestBytes = canonicalProtoBytes(BindAgentSessionProviderRequestSchema, request);
    const requestSha256 = createHash("sha256").update(requestBytes).digest();
    const boundAt = timestamp(this.#clock());
    const transaction = this.#database.transaction(() => {
      const leaseRow = executionLeaseRow(this.#database, request.executionLeaseUid);
      const lease = fromBinary(ExecutionLeaseSchema, leaseRow.message);
      validateAgentTurnLeaseShape(lease);
      const execution = agentTurnExecutionRow(this.#database, lease.turnUid!);
      const existing = this.#database.query(
        "SELECT request FROM agent_session_provider_bindings WHERE agent_session_uid = ?").get(lease.agentSessionUid!) as { request: SQLiteBlob } | null;
      if (existing !== null) {
        if (!bytesEqual(existing.request, requestBytes)) {
          throw new DurableLedgerInvariantError("AgentSession provider binding conflicts");
        }
        const response = this.findAgentSessionProviderBinding(lease.agentSessionUid!);
        if (response === undefined) {
          throw new DurableLedgerInvariantError(
            "AgentSession provider binding disappeared");
        }
        return {
          response,
          attentionSequence: undefined,
        };
      }
      if (
        request.providerSessionPersistence !== AgentProviderSessionPersistence.EPHEMERAL &&
        request.providerSessionPersistence !== AgentProviderSessionPersistence.PERSISTENT
      ) {
        throw new DurableLedgerInvariantError(
          "new provider binding requires explicit persistence");
      }
      if (
        leaseRow.state !== ExecutionLeaseState.CONSUMED ||
        execution.current_execution_lease_uid !== lease.executionLeaseUid
      ) {
        throw new DurableLedgerInvariantError("provider binding requires the current consumed lease");
      }
      const session = readRequired(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        lease.agentSessionUid!,
        AgentSessionSchema);
      const turn = readRequired(this.#database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
      const sessionPersistence = session.providerSessionPersistence;
      const persistenceMatches = sessionPersistence === request.providerSessionPersistence ||
        (
          sessionPersistence === AgentProviderSessionPersistence.UNSPECIFIED &&
          request.providerSessionPersistence === AgentProviderSessionPersistence.EPHEMERAL
        );
      if (
        session.state !== AgentSessionState.RUNNING ||
        session.providerSessionRef !== undefined ||
        !persistenceMatches ||
        (
          request.providerSessionPersistence === AgentProviderSessionPersistence.PERSISTENT
            ? session.providerStateRef === undefined || session.providerStateRef.length === 0
            : session.providerStateRef !== undefined
        ) ||
        turn.status !== TurnStatus.RUNNING ||
        turn.dispatchUid !== lease.dispatchUid ||
        turn.participantUid !== lease.participantUid
      ) {
        throw new DurableLedgerInvariantError("provider binding lost its running Agent Turn");
      }
      session.providerSessionRef = request.providerSessionRef;
      session.providerSessionPersistence = request.providerSessionPersistence;
      session.updatedAt = clone(TimestampSchema, boundAt);
      updateEntity(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        session.agentSessionUid,
        AgentSessionSchema,
        session);
      const response = create(BindAgentSessionProviderResponseSchema, { agentSession: session });
      const responseBytes = canonicalProtoBytes(BindAgentSessionProviderResponseSchema, response);
      this.#database.query(
        `INSERT INTO agent_session_provider_bindings(
           agent_session_uid, execution_lease_uid, harness_ref, provider_ref,
           provider_session_ref, provider_session_persistence, provider_state_ref,
           idempotency_key, request_sha256, request, response, bound_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        session.agentSessionUid,
        lease.executionLeaseUid,
        session.harnessRef,
        session.providerRef,
        request.providerSessionRef,
        request.providerSessionPersistence,
        session.providerStateRef ?? null,
        request.idempotencyKey,
        requestSha256,
        requestBytes,
        responseBytes,
        toBinary(TimestampSchema, boundAt));
      return {
        response,
        attentionSequence:
          this.#advanceAttentionSequenceInsideTransaction(),
      };
    });
    try {
      const result = transaction.immediate();
      if (result.attentionSequence !== undefined) {
        this.#publishAttentionChange(result.attentionSequence);
      }
      return result.response;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  findAgentSessionProviderBinding(agentSessionUid: string): BindAgentSessionProviderResponse | undefined {
    return lg3FindAgentSessionProviderBinding(this.#lg3Value(), agentSessionUid);
  }

  bindAgentTurnProvider(request: BindAgentTurnProviderRequest): BindAgentTurnProviderResponse {
    return lg3BindAgentTurnProvider(this.#lg3Value(), request);
  }

  findAgentTurnProviderBinding(turnUid: string): AgentTurnProviderBinding | undefined {
    return lg3FindAgentTurnProviderBinding(this.#lg3Value(), turnUid);
  }

  recordAgentTurnProviderTerminal(verifiedEvidence: VerifiedProviderTerminalEvidence): RecordAgentTurnProviderTerminalResponse {
    return lg3RecordAgentTurnProviderTerminal(this.#lg3Value(), verifiedEvidence);
  }

  findAgentTurnProviderTerminalReceipt(turnUid: string): AgentTurnProviderTerminalReceipt | undefined {
    return lg3FindAgentTurnProviderTerminalReceipt(this.#lg3Value(), turnUid);
  }

  findAgentTurnProviderTerminalResponse(turnUid: string, predecessorExecutionLeaseUid: string, idempotencyKey: string): RecordAgentTurnProviderTerminalResponse | undefined {
    return lg3FindAgentTurnProviderTerminalResponse(this.#lg3Value(), turnUid, predecessorExecutionLeaseUid, idempotencyKey);
  }

  reportAgentTurnProgress(
    request: ReportAgentTurnProgressRequest): ReportAgentTurnProgressResponse {
    requireUID(request.executionLeaseUid, "execution_lease_uid");
    if (request.progressSeq < 1n || request.progressSeq > MAX_UINT64) {
      throw new DurableLedgerInvariantError("progress_seq is outside the Turn sequence range");
    }
    const progress = request.progress?.progress;
    if (progress?.case === undefined) {
      throw new DurableLedgerInvariantError("Agent Turn progress has no recognized arm");
    }
    const requestBytes = canonicalProtoBytes(ReportAgentTurnProgressRequestSchema, request);
    const requestSha256 = createHash("sha256").update(requestBytes).digest();
    const grantAuditEnvelopes: EventEnvelope[] = [];
    const transaction = this.#database.transaction(() => {
      const leaseRow = executionLeaseRow(this.#database, request.executionLeaseUid);
      const lease = fromBinary(ExecutionLeaseSchema, leaseRow.message);
      validateAgentTurnLeaseShape(lease);
      const execution = agentTurnExecutionRow(this.#database, lease.turnUid!);
      const sequenceBytes = encodeSequence(request.progressSeq);
      const existing = this.#database.query(
        "SELECT request, response FROM agent_turn_progress WHERE turn_uid = ? AND progress_seq = ?").get(lease.turnUid!, sequenceBytes) as { request: SQLiteBlob; response: SQLiteBlob } | null;
      if (existing !== null) {
        if (!bytesEqual(existing.request, requestBytes)) {
          throw new DurableLedgerInvariantError("Agent Turn progress sequence conflicts");
        }
        return {
          response: fromBinary(ReportAgentTurnProgressResponseSchema, existing.response),
          envelope: undefined,
          spaceUid: undefined,
        };
      }
      const acknowledgedDate = this.#clock();
      const acknowledgedAt = timestamp(acknowledgedDate);
      if (leaseRow.state !== ExecutionLeaseState.CONSUMED) {
        throw new DurableLedgerInvariantError("ExecutionLease is not CONSUMED");
      }
      if (
        execution.current_execution_lease_uid !== lease.executionLeaseUid ||
        request.progressSeq !== decodeSequence(execution.last_progress_seq) + 1n
      ) {
        throw new DurableLedgerInvariantError("Agent Turn progress is not the next current report");
      }
      const session = readRequired(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        lease.agentSessionUid!,
        AgentSessionSchema);
      const turn = readRequired(this.#database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
      if (
        session.state !== AgentSessionState.RUNNING ||
        session.providerSessionRef === undefined ||
        turn.status !== TurnStatus.RUNNING
      ) {
        throw new DurableLedgerInvariantError("Agent Turn progress requires a bound running session");
      }
      let event: MessageShape<typeof SpaceLedgerEventSchema> | undefined;
      switch (progress.case) {
        case "heartbeat":
          break;
        case "partAdded":
          if (progress.value.turnUid !== lease.turnUid) {
            throw new DurableLedgerInvariantError("progress part add targets another Turn");
          }
          event = create(SpaceLedgerEventSchema, {
            event: { case: "partAdded", value: progress.value },
          });
          break;
        case "partDelta":
          if (progress.value.turnUid !== lease.turnUid) {
            throw new DurableLedgerInvariantError("progress part delta targets another Turn");
          }
          event = create(SpaceLedgerEventSchema, {
            event: { case: "partDelta", value: progress.value },
          });
          break;
        case "partUpdated":
          if (progress.value.turnUid !== lease.turnUid) {
            throw new DurableLedgerInvariantError("progress part update targets another Turn");
          }
          event = create(SpaceLedgerEventSchema, {
            event: { case: "partUpdated", value: progress.value },
          });
          break;
      }
      if (event !== undefined) {
        const dispatch = readRequired(this.#database, 
          "dispatches",
          "dispatch_uid",
          lease.dispatchUid!,
          DispatchSchema);
        this.#requireCurrentAutonomyLeaseAuthorityInsideTransaction(
          lease,
          session,
          turn,
          dispatch,
          acknowledgedDate);
      }
      const envelope = event === undefined ? undefined : appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, 
        session.spaceUid,
        { event, participantUid: lease.participantUid, emittedAt: acknowledgedDate });
      const response = create(ReportAgentTurnProgressResponseSchema, {
        acknowledgedProgressSeq: request.progressSeq,
        ...(envelope === undefined ? {} : { committedSpaceLedgerSeq: envelope.seq }),
        acknowledgedAt,
      });
      const responseBytes = canonicalProtoBytes(ReportAgentTurnProgressResponseSchema, response);
      const autonomyActivity = event === undefined
        ? undefined
        : recordAutonomySessionActivityInsideTransaction(this.#database, this.#autonomyHostUid, this.#grantAuditEventMaxFrameBytes, {
          lease,
          kind: AutonomyActivityKind.PROGRESS_ACCEPTED,
          sourceSha256: requestSha256,
          sourceSeq: request.progressSeq,
          acceptedAt: acknowledgedAt,
          at: acknowledgedDate,
        });
      if (autonomyActivity !== undefined) {
        grantAuditEnvelopes.push(autonomyActivity);
      }
      this.#database.query(
        `INSERT INTO agent_turn_progress(
           turn_uid, progress_seq, agent_session_uid, execution_lease_uid,
           provider_event_ref, request_sha256, request, response,
           committed_space_ledger_seq, acknowledged_at,
           autonomy_activity_required, autonomy_activity_audit_seq
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        lease.turnUid!,
        sequenceBytes,
        session.agentSessionUid,
        lease.executionLeaseUid,
        request.progress?.providerEventRef ?? null,
        requestSha256,
        requestBytes,
        responseBytes,
        envelope === undefined ? null : encodeSequence(envelope.seq),
        toBinary(TimestampSchema, acknowledgedAt),
        autonomyActivity === undefined ? 0 : 1,
        autonomyActivity === undefined
          ? null
          : encodeSequence(autonomyActivity.seq));
      const progressed = this.#database.query(
        `UPDATE agent_turn_executions SET last_progress_seq = ?
         WHERE turn_uid = ? AND last_progress_seq = ?`).run(
        sequenceBytes,
        lease.turnUid!,
        execution.last_progress_seq);
      if (progressed.changes !== 1) {
        throw new DurableLedgerInvariantError(
          "Agent Turn progress head CAS lost");
      }
      return { response, envelope, spaceUid: session.spaceUid };
    });
    try {
      const result = transaction.immediate();
      this.#publishGrantAuditCommit(grantAuditEnvelopes);
      if (result.envelope !== undefined && result.spaceUid !== undefined) {
        this.#publishCommit(result.spaceUid, [result.envelope]);
      }
      return result.response;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  completeExecutionLease(
    request: CompleteExecutionLeaseRequest): CompleteExecutionLeaseResponse {
    validateOrdinaryWorkerFailureCompletion(request);
    return this.#completeAgentTurnExecutionLease(
      request,
      undefined,
      AgentSessionState.READY,
      undefined,
      true).response;
  }

  /** E8 crash reconciliation: terminalizes a consumed nonresumable turn once. */
  reconcileNonresumableAgentTurnCrash(
    executionLeaseUid: string,
    error: ProtocolError,
    at: Date = this.#clock()): CompleteExecutionLeaseResponse {
    const row = executionLeaseRow(this.#database, executionLeaseUid);
    const lease = fromBinary(ExecutionLeaseSchema, row.message);
    if (row.state === ExecutionLeaseState.COMPLETED) {
      return create(CompleteExecutionLeaseResponseSchema, {
        lease,
        state: ExecutionLeaseState.COMPLETED,
      });
    }
    const completion = create(AgentTurnCompletionSchema, {
      terminalStatus: TurnStatus.FAILED,
      error,
    });
    const execution = agentTurnExecutionRow(this.#database, lease.turnUid!);
    const usageRow = this.#database.query(
      `SELECT cumulative_usage FROM execution_lease_usage_state
       WHERE execution_lease_uid = ?`).get(executionLeaseUid) as { cumulative_usage: SQLiteBlob } | null;
    const finalLeaseCumulativeUsage = usageRow === null
      ? create(TurnUsageSchema)
      : decodeStoredCanonical(
        TurnUsageSchema,
        usageRow.cumulative_usage,
        "stored crash-reconciliation usage is invalid");
    return this.#completeAgentTurnExecutionLease({
      $typeName: "spaces.v1.CompleteExecutionLeaseRequest",
      executionLeaseUid,
      resultSha256: createHash("sha256")
        .update(canonicalProtoBytes(AgentTurnCompletionSchema, completion))
        .digest(),
      agentTurn: completion,
      finalLeaseCumulativeUsage,
      idempotencyKey: `crash:${executionLeaseUid}`,
      finalProgressSeq: decodeSequence(execution.last_progress_seq),
    }, at, AgentSessionState.FAILED, "agent_detached").response;
  }

  #completeAgentTurnForSessionLoss(
    input: {
      readonly askUid: string;
      readonly executionLeaseUid: string;
      readonly idempotencyKey: string;
      readonly error: ProtocolError;
    },
    absence: {
      readonly workerGeneration: bigint;
      readonly nativeProof: Uint8Array;
    },
    at: Date): DurableAgentTurnAskSessionLossResult {
    const leaseRow = executionLeaseRow(this.#database, input.executionLeaseUid);
    const lease = decodeStoredCanonical(
      ExecutionLeaseSchema,
      leaseRow.message,
      "session-loss ExecutionLease is invalid");
    validateAgentTurnLeaseShape(lease);
    const execution = agentTurnExecutionRow(this.#database, lease.turnUid!);
    const usageRow = this.#database.query(
      `SELECT cumulative_usage FROM execution_lease_usage_state
       WHERE execution_lease_uid = ?`).get(input.executionLeaseUid) as {
      cumulative_usage: SQLiteBlob;
    } | null;
    const finalLeaseCumulativeUsage = usageRow === null
      ? create(TurnUsageSchema)
      : decodeStoredCanonical(
        TurnUsageSchema,
        usageRow.cumulative_usage,
        "stored session-loss usage is invalid");
    const completion = create(AgentTurnCompletionSchema, {
      terminalStatus: TurnStatus.FAILED,
      error: input.error,
    });
    const completionResult = this.#completeAgentTurnExecutionLease({
      $typeName: "spaces.v1.CompleteExecutionLeaseRequest",
      executionLeaseUid: input.executionLeaseUid,
      resultSha256: sha256(
        canonicalProtoBytes(AgentTurnCompletionSchema, completion)),
      agentTurn: completion,
      finalLeaseCumulativeUsage,
      idempotencyKey: `session-loss:${input.idempotencyKey}`,
      finalProgressSeq: decodeSequence(execution.last_progress_seq),
    }, at, AgentSessionState.FAILED, {
      kind: "session_lost",
      askUid: input.askUid,
      workerGeneration: absence.workerGeneration,
      nativeProof: absence.nativeProof,
      idempotencyKey: input.idempotencyKey,
    });
    const receipt = findAgentTurnAskSessionLossReceipt(this.#database, input.askUid);
    if (receipt === undefined) {
      throw new DurableLedgerInvariantError(
        "nonresumable Agent-Turn Ask session-loss receipt disappeared");
    }
    return { ...receipt.result, replayed: completionResult.replayed };
  }

  /** Preserves a durably bound foreign conversation for a future compatible successor lease. */
  disconnectResumableAgentTurnExecution(
    executionLeaseUid: string,
    error: ProtocolError,
    at: Date = this.#clock()): AgentSession {
    requireUID(executionLeaseUid, "execution_lease_uid");
    const disconnectedAt = timestamp(at);
    const transaction = this.#database.transaction(() => {
      const row = executionLeaseRow(this.#database, executionLeaseUid);
      const lease = fromBinary(ExecutionLeaseSchema, row.message);
      validateAgentTurnLeaseShape(lease);
      const execution = agentTurnExecutionRow(this.#database, lease.turnUid!);
      const session = readRequired(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        lease.agentSessionUid!,
        AgentSessionSchema);
      if (
        row.state === ExecutionLeaseState.REVOKED &&
        session.state === AgentSessionState.DISCONNECTED
      ) {
        return {
          session,
          envelope: undefined,
          attentionSequence: undefined,
        };
      }
      if (
        row.state !== ExecutionLeaseState.CONSUMED ||
        execution.current_execution_lease_uid !== executionLeaseUid ||
        (
          session.state !== AgentSessionState.RUNNING &&
          session.state !== AgentSessionState.WAITING_ASK
        ) ||
        session.providerSessionRef === undefined ||
        session.providerSessionPersistence !== AgentProviderSessionPersistence.PERSISTENT ||
        session.providerStateRef === undefined ||
        session.providerStateRef.length === 0 ||
        this.#database.query(
          `SELECT 1 AS present FROM agent_turn_provider_bindings
           WHERE turn_uid = ?
             AND provider_session_persistence = ?
             AND provider_state_ref = ?`).get(
          lease.turnUid!,
          AgentProviderSessionPersistence.PERSISTENT,
          session.providerStateRef) === null
      ) {
        throw new DurableLedgerInvariantError(
          "resumable disconnect requires the current provider-Turn-bound execution");
      }
      const retiredAsk =
        this.#retireAgentTurnAskForLostRuntimeInsideTransaction(
          lease,
          session,
          "agent_detached",
          disconnectedAt,
          at);
      const changed = this.#database.query(
        `UPDATE execution_leases SET state = ?
         WHERE execution_lease_uid = ? AND state = ?`).run(
        ExecutionLeaseState.REVOKED,
        executionLeaseUid,
        ExecutionLeaseState.CONSUMED);
      if (changed.changes !== 1) {
        throw new DurableLedgerInvariantError("resumable disconnect lease CAS lost");
      }
      session.state = AgentSessionState.DISCONNECTED;
      session.lastError = clone(ErrorSchema, error);
      session.updatedAt = clone(TimestampSchema, disconnectedAt);
      updateEntity(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        session.agentSessionUid,
        AgentSessionSchema,
        session);
      return {
        session,
        envelope: retiredAsk.envelope,
        attentionSequence: retiredAsk.attentionSequence ??
          this.#advanceAttentionSequenceInsideTransaction(),
      };
    });
    try {
      const result = transaction.immediate();
      if (result.envelope !== undefined) {
        this.#publishCommit(result.session.spaceUid, [result.envelope]);
      }
      if (result.attentionSequence !== undefined) {
        this.#publishAttentionChange(result.attentionSequence);
      }
      return result.session;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  #disconnectAgentTurnForSessionLoss(
    input: {
      readonly askUid: string;
      readonly executionLeaseUid: string;
      readonly idempotencyKey: string;
      readonly error: ProtocolError;
    },
    absence: {
      readonly workerGeneration: bigint;
      readonly nativeProof: Uint8Array;
    },
    at: Date): DurableAgentTurnAskSessionLossResult {
    const recordedDate = new Date(at.getTime());
    const recordedAt = timestamp(recordedDate);
    const transaction = this.#database.transaction(() => {
      const replay = findAgentTurnAskSessionLossReceipt(this.#database, input.askUid);
      if (replay !== undefined) {
        if (
          replay.executionLeaseUid !== input.executionLeaseUid ||
          replay.workerGeneration !== absence.workerGeneration ||
          replay.idempotencyKey !== input.idempotencyKey ||
          !bytesEqual(replay.nativeProof, absence.nativeProof) ||
          !bytesEqual(
            replay.errorSha256,
            sha256(canonicalProtoBytes(ErrorSchema, input.error)))
        ) {
          throw new DurableLedgerInvariantError(
            "Agent-Turn Ask session-loss replay conflicts");
        }
        return { result: replay.result, envelope: undefined };
      }
      const row = executionLeaseRow(this.#database, input.executionLeaseUid);
      const lease = decodeStoredCanonical(
        ExecutionLeaseSchema,
        row.message,
        "session-loss ExecutionLease is invalid");
      validateAgentTurnLeaseShape(lease);
      const execution = agentTurnExecutionRow(this.#database, lease.turnUid!);
      const binding = this.#database.query(
        `SELECT agent_session_uid, worker_generation
         FROM agent_turn_ask_bindings
         WHERE ask_uid = ? AND execution_lease_uid = ?`).get(input.askUid, input.executionLeaseUid) as {
        agent_session_uid: string;
        worker_generation: SQLiteBlob;
      } | null;
      const session = readRequired(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        lease.agentSessionUid!,
        AgentSessionSchema);
      const providerTurnBinding =
        this.findAgentTurnProviderBinding(lease.turnUid!);
      const turn = readRequired(this.#database, 
        "turns",
        "turn_uid",
        lease.turnUid!,
        TurnSchema);
      if (
        binding === null ||
        binding.agent_session_uid !== session.agentSessionUid ||
        decodeSequence(binding.worker_generation) !== absence.workerGeneration ||
        row.state !== ExecutionLeaseState.CONSUMED ||
        execution.current_execution_lease_uid !== input.executionLeaseUid ||
        this.findExecutionLeaseWorkerGeneration(input.executionLeaseUid) !==
          absence.workerGeneration ||
        session.state !== AgentSessionState.WAITING_ASK ||
        session.providerSessionRef === undefined ||
        session.providerSessionPersistence !==
          AgentProviderSessionPersistence.PERSISTENT ||
        session.providerStateRef === undefined ||
        session.providerStateRef.length === 0 ||
        providerTurnBinding?.providerSessionPersistence !==
          AgentProviderSessionPersistence.PERSISTENT ||
        providerTurnBinding.providerStateRef !== session.providerStateRef ||
        turn.status !== TurnStatus.RUNNING ||
        this.#database.query(
          `SELECT 1 FROM execution_lease_interruptions
           WHERE execution_lease_uid = ?`).get(input.executionLeaseUid) !== null ||
        this.#database.query(
          `SELECT 1 FROM execution_lease_completions
           WHERE execution_lease_uid = ?`).get(input.executionLeaseUid) !== null
      ) {
        throw new DurableLedgerInvariantError(
          "resumable Agent-Turn Ask session loss lost its exact live binding");
      }
      validateNativeWorkerAbsenceProof(
        absence.workerGeneration,
        absence.nativeProof);
      const retired = this.#retireAgentTurnAskForLostRuntimeInsideTransaction(
        lease,
        session,
        "session_lost",
        recordedAt,
        recordedDate);
      if (
        retired.askUid !== input.askUid ||
        retired.envelope === undefined ||
        retired.attentionSequence === undefined
      ) {
        throw new DurableLedgerInvariantError(
          "resumable Agent-Turn Ask session loss retired no Ask");
      }
      const changed = this.#database.query(
        `UPDATE execution_leases SET state = ?
         WHERE execution_lease_uid = ? AND state = ?`).run(
        ExecutionLeaseState.REVOKED,
        input.executionLeaseUid,
        ExecutionLeaseState.CONSUMED);
      if (changed.changes !== 1) {
        throw new DurableLedgerInvariantError(
          "resumable Agent-Turn Ask session-loss lease CAS lost");
      }
      session.state = AgentSessionState.DISCONNECTED;
      session.lastError = clone(ErrorSchema, input.error);
      session.updatedAt = clone(TimestampSchema, recordedAt);
      updateEntity(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        session.agentSessionUid,
        AgentSessionSchema,
        session);
      const result =
        insertAgentTurnAskSessionLossReceiptInsideTransaction(this.#database, {
          askUid: input.askUid,
          executionLeaseUid: input.executionLeaseUid,
          workerGeneration: absence.workerGeneration,
          nativeProof: absence.nativeProof,
          error: input.error,
          idempotencyKey: input.idempotencyKey,
          disposition: AGENT_TURN_ASK_SESSION_LOSS_RESUMABLE,
          envelope: retired.envelope,
          observedAt: recordedAt,
          recordedAt,
          agentSession: session,
          turn,
          leaseState: ExecutionLeaseState.REVOKED,
          attentionSequence: retired.attentionSequence,
        });
      return { result, envelope: retired.envelope };
    });
    try {
      const committed = transaction.immediate();
      if (!committed.result.replayed) {
        this.#publishCommit(
          committed.result.ask.spaceUid,
          [committed.envelope!]);
        this.#publishAttentionChange(committed.result.attentionSequence);
      }
      return committed.result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  findExecutionLease(executionLeaseUid: string): {
    readonly lease: ExecutionLease;
    readonly state: ExecutionLeaseState;
  } | undefined {
    return lg3FindExecutionLease(this.#lg3Value(), executionLeaseUid);
  }

  /**
   * Allocates one database-wide Worker generation before native start. Every attempt receives a
   * fresh value, including a retry of the same still-ISSUED lease, so generations are never reused
   * after abort or Host restart.
   */
  allocateExecutionLeaseWorkerGeneration(executionLeaseUid: string, at: Date = this.#clock(), installedCodexSeal?: Uint8Array | InstalledProviderSeal): bigint {
    return lg3AllocateExecutionLeaseWorkerGeneration(this.#lg3Value(), executionLeaseUid, at, installedCodexSeal);
  }

  findExecutionLeaseWorkerGeneration(executionLeaseUid: string): bigint | undefined {
    return lg3FindExecutionLeaseWorkerGeneration(this.#lg3Value(), executionLeaseUid);
  }

  findExecutionLeaseWorkerGenerationSeal(executionLeaseUid: string, workerGeneration?: bigint): ExecutionLeaseWorkerGenerationSeal | undefined {
    return lg3FindExecutionLeaseWorkerGenerationSeal(this.#lg3Value(), executionLeaseUid, workerGeneration);
  }

  listPendingAutonomyGenerationTeardowns(): readonly AutonomyGenerationTeardownRequest[] {
    return lg3ListPendingAutonomyGenerationTeardowns(this.#lg3Value());
  }

  findAutonomyGenerationTeardown(executionLeaseUid: string): AutonomyGenerationTeardownRequest | AutonomyGenerationTeardownReceipt | undefined {
    return lg3FindAutonomyGenerationTeardown(this.#lg3Value(), executionLeaseUid);
  }

  confirmAutonomyGenerationTeardown(executionLeaseUid: string, teardown: VerifiedWorkerGenerationTeardown, at: Date = this.#clock()): AutonomyGenerationTeardownReceipt {
    return lg3ConfirmAutonomyGenerationTeardown(this.#lg3Value(), executionLeaseUid, teardown, at);
  }

  listPendingGrantGenerationTeardowns(): readonly GrantGenerationTeardownRequest[] {
    return lg3ListPendingGrantGenerationTeardowns(this.#lg3Value());
  }

  findGrantGenerationTeardown(executionLeaseUid: string): GrantGenerationTeardownRequest | GrantGenerationTeardownReceipt |
    undefined {
    return lg3FindGrantGenerationTeardown(this.#lg3Value(), executionLeaseUid);
  }

  confirmGrantGenerationTeardown(executionLeaseUid: string, teardown: VerifiedWorkerGenerationTeardown, at: Date = this.#clock()): GrantGenerationTeardownReceipt {
    return lg3ConfirmGrantGenerationTeardown(this.#lg3Value(), executionLeaseUid, teardown, at);
  }

  listPendingGrantExpiryGenerationTeardowns(): readonly GrantExpiryGenerationTeardownRequest[] {
    return lg3ListPendingGrantExpiryGenerationTeardowns(this.#lg3Value());
  }

  findGrantExpiryGenerationTeardown(executionLeaseUid: string): GrantExpiryGenerationTeardownRequest |
    GrantExpiryGenerationTeardownReceipt | undefined {
    return lg3FindGrantExpiryGenerationTeardown(this.#lg3Value(), executionLeaseUid);
  }

  confirmGrantExpiryGenerationTeardown(executionLeaseUid: string, teardown: VerifiedWorkerGenerationTeardown, at: Date = this.#clock()): GrantExpiryGenerationTeardownReceipt {
    return lg3ConfirmGrantExpiryGenerationTeardown(this.#lg3Value(), executionLeaseUid, teardown, at);
  }

  beginBudgetPreconsumeGenerationTeardown(predecessorExecutionLeaseUid: string, idempotencyKey: string, at: Date = this.#clock()): BudgetPreconsumeGenerationTeardownRequest {
    return lg3BeginBudgetPreconsumeGenerationTeardown(this.#lg3Value(), predecessorExecutionLeaseUid, idempotencyKey, at);
  }

  findBudgetPreconsumeGenerationTeardown(predecessorExecutionLeaseUid: string): BudgetPreconsumeGenerationTeardown | undefined {
    return lg3FindBudgetPreconsumeGenerationTeardown(this.#lg3Value(), predecessorExecutionLeaseUid);
  }

  listPendingBudgetPreconsumeGenerationTeardowns(): readonly BudgetPreconsumeGenerationTeardownRequest[] {
    return lg3ListPendingBudgetPreconsumeGenerationTeardowns(this.#lg3Value());
  }

  confirmBudgetPreconsumeGenerationTeardown(predecessorExecutionLeaseUid: string, teardown: VerifiedWorkerGenerationTeardown, at: Date = this.#clock()): BudgetPreconsumeGenerationTeardownReceipt {
    return lg3ConfirmBudgetPreconsumeGenerationTeardown(this.#lg3Value(), predecessorExecutionLeaseUid, teardown, at);
  }

  recordNativeWorkerAbsence(input: Omit<RecordNativeWorkerAbsenceInput, "absence" | "observedAt"> & {
      readonly absence: VerifiedNativeWorkerAbsence;
    }): NativeWorkerAbsenceReceipt {
    return lg3RecordNativeWorkerAbsence(this.#lg3Value(), input);
  }

  findNativeWorkerAbsenceReceipt(successorExecutionLeaseUid: string): NativeWorkerAbsenceReceipt | undefined {
    return lg3FindNativeWorkerAbsenceReceipt(this.#lg3Value(), successorExecutionLeaseUid);
  }

  recordRecoverySuccessorCleanupProof(successorExecutionLeaseUid: string, idempotencyKey: string): RecoverySuccessorCleanupProof {
    return lg3RecordRecoverySuccessorCleanupProof(this.#lg3Value(), successorExecutionLeaseUid, idempotencyKey);
  }

  findRecoverySuccessorCleanupProof(successorExecutionLeaseUid: string): RecoverySuccessorCleanupProof | undefined {
    return lg3FindRecoverySuccessorCleanupProof(this.#lg3Value(), successorExecutionLeaseUid);
  }

  cancelRecoverySuccessorWithProof(
    request: RecoverySuccessorCancellationRequestFields,
    at: Date = this.#clock()): RecoverySuccessorCancellationResult {
    const transaction = this.#database.transaction(() =>
      this.#cancelRecoverySuccessorWithProofInsideTransaction(request, at)
    );
    try {
      const result: RecoverySuccessorCancellationResult = transaction.immediate();
      if (result.envelope !== undefined) {
        this.#publishCommit(result.agentSession.spaceUid, [result.envelope]);
      }
      if (result.attentionSequence !== undefined) {
        this.#publishAttentionChange(result.attentionSequence);
      }
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  #cancelRecoverySuccessorWithProofInsideTransaction(request: RecoverySuccessorCancellationRequestFields, at: Date): RecoverySuccessorCancellationResult {
    return lg3CancelRecoverySuccessorWithProofInsideTransaction(this.#lg3Value(), request, at);
  }

  findRecoverySuccessorPendingGenerationTeardown(successorExecutionLeaseUid: string): RecoverySuccessorPendingGenerationTeardown | undefined {
    return lg3FindRecoverySuccessorPendingGenerationTeardown(this.#lg3Value(), successorExecutionLeaseUid);
  }

  listPendingRecoverySuccessorGenerationTeardowns(): readonly RecoverySuccessorPendingGenerationTeardown[] {
    return lg3ListPendingRecoverySuccessorGenerationTeardowns(this.#lg3Value());
  }

  confirmRecoverySuccessorPendingGenerationTeardown(successorExecutionLeaseUid: string, teardown: VerifiedRecoverySuccessorTeardown, at: Date = this.#clock()): RecoverySuccessorPendingGenerationTeardown {
    return lg3ConfirmRecoverySuccessorPendingGenerationTeardown(this.#lg3Value(), successorExecutionLeaseUid, teardown, at);
  }

  /**
   * Accepts one cumulative usage snapshot from the authenticated Worker bound to the lease.
   *
   * Ordinary reports require live consumed authority. One generation/digest-bound report may
   * settle the immutable interruption cutoff before force_at. Neither path can claim a Turn
   * transition; completion or interruption finalization folds terminal usage atomically.
   */
  reportAgentTurnLeaseUsage(
    workerRef: string,
    request: ReportUsageRequest,
    settlementBinding?: ExecutionLeaseUsageSettlementBinding): ReportUsageResponse {
    requireUID(workerRef, "worker_ref");
    requireUID(request.executionLeaseUid, "execution_lease_uid");
    if (request.idempotencyKey.length === 0) {
      throw new DurableLedgerInvariantError("ReportUsage requires an idempotency key");
    }
    if (request.settlementAfterRevocation !== (settlementBinding !== undefined)) {
      throw new DurableLedgerInvariantError("ReportUsage settlement binding is invalid");
    }
    if (
      settlementBinding !== undefined &&
      (
        settlementBinding.workerGeneration <= 0n ||
        settlementBinding.workerGeneration > MAX_UINT64 ||
        settlementBinding.interruptionSha256.byteLength !== 32
      )
    ) {
      throw new DurableLedgerInvariantError("ReportUsage settlement control binding is invalid");
    }
    const cumulative = request.leaseCumulativeUsage;
    if (cumulative === undefined) {
      throw new DurableLedgerInvariantError("ReportUsage requires lease_cumulative_usage");
    }
    validateCumulativeTurnUsage(cumulative, "ReportUsage lease cumulative usage");
    if (cumulative.cost !== undefined) {
      throw new DurableLedgerInvariantError(
        "ReportUsage must not supply Worker-originated cost");
    }
    if (
      request.sourceEvidenceSha256 !== undefined &&
      request.sourceEvidenceSha256.byteLength !== 32
    ) {
      throw new DurableLedgerInvariantError(
        "ReportUsage source_evidence_sha256 must be 32 bytes");
    }
    if (
      turnUsageHasNonzeroValue(cumulative) &&
      request.sourceEvidenceSha256 === undefined
    ) {
      throw new DurableLedgerInvariantError(
        "nonzero ReportUsage requires structured source evidence");
    }
    const requestBytes = canonicalProtoBytes(ReportUsageRequestSchema, request);
    if (requestBytes.byteLength > MAXIMUM_WORKER_BODY_BYTES) {
      throw new DurableLedgerInvariantError("ReportUsage request exceeds the Worker body limit");
    }
    const requestSha256 = createHash("sha256").update(requestBytes).digest();
    const thresholdEnvelopes: EventEnvelope[] = [];
    const retiredAskCommits: RetiredAgentTurnAskCommit[] = [];
    const accountingAttentionSequences: bigint[] = [];
    const grantAuditEnvelopes: EventEnvelope[] = [];
    const transaction = this.#database.transaction(() => {
      const replay = this.#database.query(
        `SELECT request_sha256, request, response, accounted_at,
                settlement_after_revocation, worker_generation, interruption_sha256
         FROM execution_lease_usage_reports
         WHERE execution_lease_uid = ? AND idempotency_key = ?`).get(request.executionLeaseUid, request.idempotencyKey) as {
        request_sha256: SQLiteBlob;
        request: SQLiteBlob;
        response: SQLiteBlob;
        accounted_at: SQLiteBlob;
        settlement_after_revocation: number;
        worker_generation: SQLiteBlob | null;
        interruption_sha256: SQLiteBlob | null;
      } | null;
      if (replay !== null) {
        const storedRequest = decodeStoredCanonical(
          ReportUsageRequestSchema,
          replay.request,
          "stored ReportUsageRequest is invalid");
        if (
          !bytesEqual(replay.request_sha256, requestSha256) ||
          !bytesEqual(
            replay.request_sha256,
            createHash("sha256").update(replay.request).digest()) ||
          !bytesEqual(replay.request, requestBytes) ||
          storedRequest.executionLeaseUid !== request.executionLeaseUid ||
          storedRequest.idempotencyKey !== request.idempotencyKey ||
          replay.settlement_after_revocation !==
            (request.settlementAfterRevocation ? 1 : 0) ||
          (settlementBinding === undefined
            ? replay.worker_generation !== null ||
              replay.interruption_sha256 !== null
            : replay.worker_generation === null ||
              replay.interruption_sha256 === null ||
              decodeSequence(replay.worker_generation) !==
                settlementBinding.workerGeneration ||
              !bytesEqual(
                replay.interruption_sha256,
                settlementBinding.interruptionSha256))
        ) {
          throw new DurableLedgerInvariantError("ReportUsage replay conflicts");
        }
        const replayLeaseRow = executionLeaseRow(this.#database, request.executionLeaseUid);
        const replayLease = fromBinary(ExecutionLeaseSchema, replayLeaseRow.message);
        validateAgentTurnLeaseShape(replayLease);
        if (
          replayLease.workerRef !== workerRef ||
          replayLease.authority?.obligations?.reportUsage !== true
        ) {
          throw new DurableLedgerInvariantError(
            "ReportUsage replay is outside the consumed lease authority");
        }
        const replaySession = readRequired(this.#database, 
          "agent_sessions",
          "agent_session_uid",
          replayLease.agentSessionUid!,
          AgentSessionSchema);
        readExecutionLeasePricingBinding(this.#database, replayLease, replaySession);
        const response = decodeStoredCanonical(
          ReportUsageResponseSchema,
          replay.response,
          "stored ReportUsageResponse is invalid");
        const attribution = response.attribution;
        const storedAccountedAt = decodeStoredCanonical(
          TimestampSchema,
          replay.accounted_at,
          "stored ReportUsage accounting time is invalid");
        if (
          attribution === undefined ||
          attribution.executionLeaseUid !== request.executionLeaseUid ||
          attribution.turnUid.length === 0 ||
          attribution.usageRevisionCount === 0 ||
          attribution.terminal ||
          attribution.accountedAt === undefined ||
          !equals(TimestampSchema, attribution.accountedAt, storedAccountedAt)
        ) {
          throw new DurableLedgerInvariantError(
            "stored ReportUsageResponse lost its report binding");
        }
        const revision = this.#database.query(
          `SELECT message, accounted_at FROM usage_attribution_revisions
           WHERE turn_uid = ? AND revision_count = ?`).get(attribution.turnUid, attribution.usageRevisionCount) as {
          message: SQLiteBlob;
          accounted_at: SQLiteBlob;
        } | null;
        if (
          revision === null ||
          !bytesEqual(
            revision.message,
            canonicalProtoBytes(UsageAttributionRevisionSchema, attribution)) ||
          !bytesEqual(revision.accounted_at, replay.accounted_at)
        ) {
          throw new DurableLedgerInvariantError(
            "stored ReportUsage attribution mirror is inconsistent");
        }
        validateBudgetChargeSetForAttributionInsideTransaction(this.#database, 
          attribution);
        validateDispatchAggregateChargeSetForAttributionInsideTransaction(this.#database, 
          attribution);
        return response;
      }

      const accountedDate = this.trustedNow();
      const accountedAt = timestamp(accountedDate);
      const leaseRow = executionLeaseRow(this.#database, request.executionLeaseUid);
      const lease = fromBinary(ExecutionLeaseSchema, leaseRow.message);
      validateAgentTurnLeaseShape(lease);
      if (
        lease.workerRef !== workerRef ||
        lease.authority?.obligations?.reportUsage !== true
      ) {
        throw new DurableLedgerInvariantError(
          "ReportUsage is outside the consumed lease authority");
      }
      if (
        settlementBinding === undefined &&
        executionLeaseHasBudgetInvalidation(this.#database, 
          lease.executionLeaseUid)
      ) {
        throw new DurableLedgerInvariantError(
          "ReportUsage requires Budget replan settlement after invalidation");
      }
      if (
        settlementBinding === undefined &&
        (
          lease.expiresAt === undefined ||
          compareTimestamps(accountedAt, lease.expiresAt) >= 0
        )
      ) {
        throw new DurableLedgerInvariantError(
          "ReportUsage requires interruption settlement at or after lease expiry");
      }
      let occurredAt = accountedAt;
      if (settlementBinding === undefined) {
        if (leaseRow.state !== ExecutionLeaseState.CONSUMED) {
          throw new DurableLedgerInvariantError("ReportUsage lease is not CONSUMED");
        }
      } else {
        if (
          leaseRow.state !== ExecutionLeaseState.REVOKED &&
          leaseRow.state !== ExecutionLeaseState.EXPIRED
        ) {
          throw new DurableLedgerInvariantError(
            "ReportUsage settlement lease is not interrupted");
        }
        const interruption = this.#database.query(
          `SELECT prior_state, state, worker_generation, requested_at, force_at,
                  interruption_sha256
           FROM execution_lease_interruptions WHERE execution_lease_uid = ?`).get(lease.executionLeaseUid) as {
          prior_state: number;
          state: number;
          worker_generation: SQLiteBlob | null;
          requested_at: SQLiteBlob;
          force_at: SQLiteBlob | null;
          interruption_sha256: SQLiteBlob | null;
        } | null;
        const finalization = this.#database.query(
          `SELECT 1 AS present
           FROM (
             SELECT execution_lease_uid
             FROM execution_lease_interruption_finalizations
             UNION ALL
             SELECT execution_lease_uid
             FROM budget_consumed_lease_supersession_finalizations
           )
           WHERE execution_lease_uid = ?`).get(lease.executionLeaseUid) as { present: number } | null;
        if (
          interruption === null ||
          interruption.prior_state !== ExecutionLeaseState.CONSUMED ||
          interruption.state !== leaseRow.state ||
          interruption.worker_generation === null ||
          interruption.force_at === null ||
          interruption.interruption_sha256 === null ||
          decodeSequence(interruption.worker_generation) !==
            settlementBinding.workerGeneration ||
          !bytesEqual(
            interruption.interruption_sha256,
            settlementBinding.interruptionSha256) ||
          finalization !== null
        ) {
          throw new DurableLedgerInvariantError(
            "ReportUsage settlement lost its interruption binding");
        }
        const cutoffAt = decodeStoredCanonical(
          TimestampSchema,
          interruption.requested_at,
          "stored ReportUsage settlement cutoff is invalid");
        const deadlineAt = decodeStoredCanonical(
          TimestampSchema,
          interruption.force_at,
          "stored ReportUsage settlement deadline is invalid");
        if (
          compareTimestamps(accountedAt, cutoffAt) < 0 ||
          compareTimestamps(accountedAt, deadlineAt) >= 0
        ) {
          throw new DurableLedgerInvariantError(
            "ReportUsage settlement missed its durable window");
        }
        occurredAt = cutoffAt;
      }
      const execution = agentTurnExecutionRow(this.#database, lease.turnUid!);
      if (execution.current_execution_lease_uid !== lease.executionLeaseUid) {
        throw new DurableLedgerInvariantError("ReportUsage lease is not current for its Turn");
      }
      const session = readRequired(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        lease.agentSessionUid!,
        AgentSessionSchema);
      const turn = readRequired(this.#database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
      if (
        session.state !== AgentSessionState.RUNNING ||
        turn.status !== TurnStatus.RUNNING ||
        turn.spaceUid !== session.spaceUid ||
        turn.threadUid !== session.threadUid ||
        turn.participantUid !== lease.participantUid ||
        turn.dispatchUid !== lease.dispatchUid
      ) {
        throw new DurableLedgerInvariantError("ReportUsage lost its live Turn binding");
      }
      if (settlementBinding === undefined) {
        const dispatch = readRequired(this.#database, 
          "dispatches",
          "dispatch_uid",
          lease.dispatchUid!,
          DispatchSchema);
        this.#requireCurrentAutonomyLeaseAuthorityInsideTransaction(
          lease,
          session,
          turn,
          dispatch,
          accountedDate);
      }

      const state = this.#database.query(
        `SELECT cumulative_usage, last_revision_count
         FROM execution_lease_usage_state WHERE execution_lease_uid = ?`).get(lease.executionLeaseUid) as {
        cumulative_usage: SQLiteBlob;
        last_revision_count: number;
      } | null;
      const previousLeaseUsage = state === null
        ? create(TurnUsageSchema)
        : decodeStoredCanonical(
          TurnUsageSchema,
          state.cumulative_usage,
          "stored lease cumulative usage is invalid");
      const delta = subtractCumulativeTurnUsage(cumulative, previousLeaseUsage);
      const pricedPreviousLeaseUsage = priceLeaseUsage(this.#database, 
        lease,
        session,
        previousLeaseUsage);
      const pricedCumulative = priceLeaseUsage(this.#database, 
        lease,
        session,
        cumulative);
      const pricedDelta = subtractCumulativeTurnUsage(
        pricedCumulative,
        pricedPreviousLeaseUsage);
      const pricedCumulativeForCap = priceLeaseUsage(this.#database, 
        lease,
        session,
        cumulative,
        true);
      const sessionBinding = this.#database.query(
        `SELECT execution_lease_uid FROM agent_session_provider_bindings
         WHERE agent_session_uid = ?`).get(session.agentSessionUid) as { execution_lease_uid: string } | null;
      const turnBinding = this.#database.query(
        `SELECT execution_lease_uid, provider_session_ref
         FROM agent_turn_provider_bindings WHERE turn_uid = ?`).get(turn.turnUid) as {
        execution_lease_uid: string;
        provider_session_ref: string;
      } | null;
      const resumedProviderBaseline =
        settlementBinding === undefined &&
        state === null &&
        !turnUsageHasNonzeroValue(cumulative) &&
        request.sourceEvidenceSha256 !== undefined &&
        session.providerSessionPersistence ===
          AgentProviderSessionPersistence.PERSISTENT &&
        session.providerSessionRef !== undefined &&
        sessionBinding !== null &&
        sessionBinding.execution_lease_uid !== lease.executionLeaseUid &&
        turnBinding !== null &&
        turnBinding.execution_lease_uid === lease.executionLeaseUid &&
        turnBinding.provider_session_ref === session.providerSessionRef;
      if (
        request.settlementAfterRevocation &&
        exceedsSignedLeaseUsageCaps(pricedCumulativeForCap, lease) &&
        (
          state === null ||
          !equals(TurnUsageSchema, cumulative, previousLeaseUsage)
        )
      ) {
        throw new DurableLedgerInvariantError(
          "ReportUsage settlement exceeds signed lease caps");
      }
      if (
        !request.settlementAfterRevocation &&
        !turnUsageHasNonzeroValue(delta) &&
        !resumedProviderBaseline
      ) {
        throw new DurableLedgerInvariantError(
          "ReportUsage new idempotency key carries no usage delta");
      }

      const latest = this.#database.query(
        `SELECT revision_count, message
         FROM usage_attribution_revisions
         WHERE turn_uid = ? ORDER BY revision_count DESC LIMIT 1`).get(lease.turnUid!) as {
        revision_count: number;
        message: SQLiteBlob;
      } | null;
      const priorAttribution = latest === null
        ? undefined
        : decodeStoredCanonical(
          UsageAttributionRevisionSchema,
          latest.message,
          "stored UsageAttributionRevision is invalid");
      const turnCumulative = addTurnUsage(
        priorAttribution?.cumulativeUsage ?? create(TurnUsageSchema),
        pricedDelta);
      const revisionCount = (latest?.revision_count ?? 0) + 1;
      if (
        revisionCount > 0xffff_ffff ||
        (state !== null && state.last_revision_count !== latest?.revision_count)
      ) {
        throw new DurableLedgerInvariantError(
          "ReportUsage revision state is noncontiguous");
      }
      const attribution = create(UsageAttributionRevisionSchema, {
        turnUid: turn.turnUid,
        usageRevisionCount: revisionCount,
        spaceUid: turn.spaceUid,
        threadUid: turn.threadUid,
        participantUid: turn.participantUid,
        dispatchUid: turn.dispatchUid,
        autonomySessionUid: lease.autonomySessionUid,
        executionLeaseUid: lease.executionLeaseUid,
        providerRef: session.providerRef,
        modelRef: session.modelRef,
        cumulativeUsage: turnCumulative,
        tokenSource: UsageAccountingSource.PROVIDER_REPORTED,
        ...(turnCumulative.cost === undefined
          ? {}
          : { costSource: UsageAccountingSource.HOST_ESTIMATED }),
        sourceEvidenceSha256: request.sourceEvidenceSha256,
        occurredAt,
        accountedAt,
        terminal: false,
      });
      appendUsageAttributionInsideTransaction(this.#database, attribution);
      const budgetViolations = chargeBudgetAttributionInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, 
        attribution,
        pricedDelta,
        thresholdEnvelopes);
      const aggregateViolations =
        chargeDispatchAggregateAttributionInsideTransaction(this.#database, 
          attribution,
          pricedDelta);
      const response = create(ReportUsageResponseSchema, {
        attribution,
        stopRequired: request.settlementAfterRevocation ||
          exceedsLeaseUsageCaps(pricedCumulativeForCap, lease) ||
          aggregateViolations.length > 0 ||
          budgetViolations.length > 0,
        ...(budgetViolations.length === 0
          ? {}
          : {
            exceeded: create(BudgetExceededSchema, {
              dispatchUid: turn.dispatchUid,
              turnUid: turn.turnUid,
              violations: budgetViolations,
            }),
          }),
        ...(aggregateViolations.length === 0
          ? {}
          : {
            dispatchAggregateUsageCapExceeded: create(
              DispatchAggregateUsageCapExceededSchema,
              {
                dispatchUid: requireText(
                  turn.dispatchUid,
                  "aggregate overrun Dispatch uid"),
                turnUid: turn.turnUid,
                violations: aggregateViolations,
              }),
          }),
      });
      const responseBytes = canonicalProtoBytes(
        ReportUsageResponseSchema,
        response);
      const autonomyActivity = settlementBinding === undefined
        ? recordAutonomySessionActivityInsideTransaction(this.#database, this.#autonomyHostUid, this.#grantAuditEventMaxFrameBytes, {
          lease,
          kind: AutonomyActivityKind.USAGE_ACCEPTED,
          sourceSha256: requestSha256,
          sourceSeq: BigInt(revisionCount),
          acceptedAt: accountedAt,
          at: accountedDate,
        })
        : undefined;
      if (autonomyActivity !== undefined) {
        grantAuditEnvelopes.push(autonomyActivity);
      }
      this.#database.query(
        `INSERT INTO execution_lease_usage_state(
           execution_lease_uid, cumulative_usage, last_revision_count
         ) VALUES (?, ?, ?)
         ON CONFLICT(execution_lease_uid) DO UPDATE SET
           cumulative_usage = excluded.cumulative_usage,
           last_revision_count = excluded.last_revision_count`).run(
        lease.executionLeaseUid,
        canonicalProtoBytes(TurnUsageSchema, cumulative),
        revisionCount);
      this.#database.query(
        `INSERT INTO execution_lease_usage_reports(
           execution_lease_uid, idempotency_key, request_sha256, request,
           response, accounted_at, settlement_after_revocation,
           worker_generation, interruption_sha256,
           autonomy_activity_required, autonomy_activity_audit_seq
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        lease.executionLeaseUid,
        request.idempotencyKey,
        requestSha256,
        requestBytes,
        responseBytes,
        toBinary(TimestampSchema, accountedAt),
        request.settlementAfterRevocation ? 1 : 0,
        settlementBinding === undefined
          ? null
          : encodeSequence(settlementBinding.workerGeneration),
        settlementBinding?.interruptionSha256 ?? null,
        autonomyActivity === undefined ? 0 : 1,
        autonomyActivity === undefined
          ? null
          : encodeSequence(autonomyActivity.seq));
      if (
        !request.settlementAfterRevocation &&
        (budgetViolations.length > 0 || aggregateViolations.length > 0)
      ) {
        this.#suspendAccountingCapSiblingsInsideTransaction({
          trigger: { lease },
          triggerIdempotencyKey: request.idempotencyKey,
          attribution,
          responseBytes,
          budgetViolations,
          aggregateViolations,
          requestedAt: accountedAt,
          retiredAskCommits,
          attentionSequences: accountingAttentionSequences,
        });
      }
      return response;
    });
    try {
      const response = transaction.immediate();
      this.#publishGrantAuditCommit(grantAuditEnvelopes);
      if (thresholdEnvelopes.length > 0) {
        this.#publishCommit(
          thresholdEnvelopes[0]!.stream!.scopeUid,
          thresholdEnvelopes);
      }
      this.#publishRetiredAgentTurnAskCommits(retiredAskCommits);
      for (const sequence of accountingAttentionSequences) {
        this.#publishAttentionChange(sequence);
      }
      return response;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  /**
   * Appends one authenticated terminal provider reconciliation. The raw adapter evidence
   * is verified before this boundary and is never persisted.
   */
  recordAgentTurnProviderUsage(
    verified: VerifiedProviderUsageEvidence): RecordAgentTurnProviderUsageResponse {
    const request = verified.request;
    requireUID(request.turnUid, "turn_uid");
    if (
      request.baseUsageRevisionCount === 0 ||
      request.providerTurnBindingSha256.byteLength !== 32 ||
      request.evidenceSchemaSha256.byteLength !== 32 ||
      request.evidenceSha256.byteLength !== 32 ||
      request.correctedCumulativeUsage === undefined ||
      request.providerOccurredAt === undefined ||
      request.validatorRef.length === 0 ||
      request.idempotencyKey.length === 0
    ) {
      throw new DurableLedgerInvariantError(
        "provider usage reconciliation request is invalid");
    }
    validateCumulativeTurnUsage(
      request.correctedCumulativeUsage,
      "provider corrected cumulative usage");
    const correctedCumulativeUsage = request.correctedCumulativeUsage;
    const providerOccurredAt = request.providerOccurredAt;
    const normalizedRequest = clone(
      RecordAgentTurnProviderUsageRequestSchema,
      request);
    normalizedRequest.evidence = new Uint8Array();
    const normalizedRequestBytes = canonicalProtoBytes(
      RecordAgentTurnProviderUsageRequestSchema,
      normalizedRequest);
    const normalizedRequestSha256 = createHash("sha256")
      .update(normalizedRequestBytes)
      .digest();
    const accountedAt = timestamp(this.trustedNow());
    const thresholdEnvelopes: EventEnvelope[] = [];
    const transaction = this.#database.transaction(() => {
      const replay = this.#database.query(
        `SELECT normalized_request_sha256, normalized_request,
                provider_turn_binding_sha256, validator_ref,
                evidence_schema_sha256, evidence_sha256,
                response_sha256, response, reconciliation_sha256,
                base_revision_count, revision_count, occurred_at, accounted_at
         FROM provider_usage_reconciliations
         WHERE turn_uid = ? AND idempotency_key = ?`).get(request.turnUid, request.idempotencyKey) as {
        normalized_request_sha256: SQLiteBlob;
        normalized_request: SQLiteBlob;
        provider_turn_binding_sha256: SQLiteBlob;
        validator_ref: string;
        evidence_schema_sha256: SQLiteBlob;
        evidence_sha256: SQLiteBlob;
        response_sha256: SQLiteBlob;
        response: SQLiteBlob;
        reconciliation_sha256: SQLiteBlob;
        base_revision_count: number;
        revision_count: number;
        occurred_at: SQLiteBlob;
        accounted_at: SQLiteBlob;
      } | null;
      if (replay !== null) {
        if (
          !bytesEqual(replay.normalized_request_sha256, normalizedRequestSha256) ||
          !bytesEqual(replay.normalized_request, normalizedRequestBytes) ||
          !bytesEqual(
            replay.provider_turn_binding_sha256,
            request.providerTurnBindingSha256) ||
          replay.validator_ref !== request.validatorRef ||
          !bytesEqual(
            replay.evidence_schema_sha256,
            request.evidenceSchemaSha256) ||
          !bytesEqual(replay.evidence_sha256, request.evidenceSha256) ||
          replay.base_revision_count !== request.baseUsageRevisionCount ||
          !bytesEqual(
            replay.response_sha256,
            createHash("sha256").update(replay.response).digest())
        ) {
          throw new DurableLedgerInvariantError(
            "provider usage reconciliation replay conflicts");
        }
        const response = decodeStoredCanonical(
          RecordAgentTurnProviderUsageResponseSchema,
          replay.response,
          "stored provider usage reconciliation response is invalid");
        const attribution = response.attribution;
        const revision = attribution === undefined
          ? null
          : this.#database.query(
            `SELECT message FROM usage_attribution_revisions
             WHERE turn_uid = ? AND revision_count = ?`).get(
            request.turnUid,
            replay.revision_count) as { message: SQLiteBlob } | null;
        if (
          attribution === undefined ||
          attribution.usageRevisionCount !== replay.revision_count ||
          revision === null ||
          !bytesEqual(
            revision.message,
            canonicalProtoBytes(
              UsageAttributionRevisionSchema,
              attribution)) ||
          !bytesEqual(
            replay.reconciliation_sha256,
            providerUsageReconciliationDigest({
              normalizedRequestSha256,
              responseSha256: replay.response_sha256,
              occurredAt: replay.occurred_at,
              accountedAt: replay.accounted_at,
            }))
        ) {
          throw new DurableLedgerInvariantError(
            "stored provider usage reconciliation lost canonical coverage");
        }
        this.#validateProviderUsageReconciliationInsideTransaction(
          request.turnUid,
          replay.revision_count);
        return response;
      }

      const binding = this.findAgentTurnProviderBinding(request.turnUid);
      if (
        binding === undefined ||
        !equals(AgentTurnProviderBindingSchema, binding, verified.binding) ||
        !bytesEqual(
          createHash("sha256")
            .update(canonicalProtoBytes(AgentTurnProviderBindingSchema, binding))
            .digest(),
          request.providerTurnBindingSha256)
      ) {
        throw new DurableLedgerInvariantError(
          "provider usage reconciliation lost its Turn binding");
      }
      const session = readRequired(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        binding.agentSessionUid,
        AgentSessionSchema);
      if (
        session.providerSessionRef !== binding.providerSessionRef ||
        session.providerRef !== verified.providerRef ||
        session.harnessRef !== verified.harnessRef ||
        session.providerStateRef === undefined ||
        session.providerStateRef.length === 0 ||
        binding.providerStateRef !== session.providerStateRef ||
        session.providerSessionPersistence !==
          AgentProviderSessionPersistence.PERSISTENT ||
        binding.providerSessionPersistence !==
          AgentProviderSessionPersistence.PERSISTENT
      ) {
        throw new DurableLedgerInvariantError(
          "provider usage reconciliation session is inconsistent");
      }
      const latestRow = this.#database.query(
        `SELECT revision_count, message
         FROM usage_attribution_revisions
         WHERE turn_uid = ? ORDER BY revision_count DESC LIMIT 1`).get(request.turnUid) as {
        revision_count: number;
        message: SQLiteBlob;
      } | null;
      if (
        latestRow === null ||
        latestRow.revision_count !== request.baseUsageRevisionCount ||
        latestRow.revision_count >= 0xffff_ffff
      ) {
        throw new DurableLedgerInvariantError(
          "provider usage reconciliation base revision is stale");
      }
      const base = decodeStoredCanonical(
        UsageAttributionRevisionSchema,
        latestRow.message,
        "stored provider usage reconciliation base is invalid");
      const turn = readRequired(this.#database, 
        "turns",
        "turn_uid",
        request.turnUid,
        TurnSchema);
      if (
        !base.terminal ||
        !terminal(turn.status) ||
        base.cumulativeUsage === undefined ||
        base.occurredAt === undefined ||
        base.executionLeaseUid === undefined ||
        base.providerRef !== session.providerRef ||
        base.modelRef !== session.modelRef ||
        !equals(
          TimestampSchema,
          base.occurredAt,
          providerOccurredAt)
      ) {
        throw new DurableLedgerInvariantError(
          "provider usage reconciliation requires the latest terminal occurrence");
      }
      const executionLeaseUid = base.executionLeaseUid;
      const lease = fromBinary(
        ExecutionLeaseSchema,
        executionLeaseRow(this.#database, executionLeaseUid).message);
      if (
        lease.issuedAt === undefined ||
        lease.expiresAt === undefined ||
        compareTimestamps(providerOccurredAt, lease.issuedAt) < 0 ||
        compareTimestamps(providerOccurredAt, lease.expiresAt) >= 0
      ) {
        throw new DurableLedgerInvariantError(
          "provider usage reconciliation occurrence is outside its lease");
      }
      const delta = subtractReconciledTurnUsage(
        correctedCumulativeUsage,
        base.cumulativeUsage);
      const revisionCount = request.baseUsageRevisionCount + 1;
      const attribution = create(UsageAttributionRevisionSchema, {
        turnUid: base.turnUid,
        usageRevisionCount: revisionCount,
        spaceUid: base.spaceUid,
        threadUid: base.threadUid,
        participantUid: base.participantUid,
        dispatchUid: base.dispatchUid,
        autonomySessionUid: base.autonomySessionUid,
        executionLeaseUid,
        providerRef: base.providerRef,
        modelRef: base.modelRef,
        cumulativeUsage: clone(
          TurnUsageSchema,
          correctedCumulativeUsage),
        tokenSource: UsageAccountingSource.PROVIDER_RECONCILED,
        costSource: UsageAccountingSource.PROVIDER_RECONCILED,
        sourceEvidenceSha256: Uint8Array.from(request.evidenceSha256),
        occurredAt: clone(TimestampSchema, providerOccurredAt),
        accountedAt,
        terminal: true,
      });
      const attributionBytes = canonicalProtoBytes(
        UsageAttributionRevisionSchema,
        attribution);
      this.#database.query(
        `INSERT INTO usage_attribution_revisions(
           turn_uid, revision_count, execution_lease_uid, intelligence_lane,
           token_source, terminal, message, occurred_at, accounted_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        attribution.turnUid,
        revisionCount,
        executionLeaseUid,
        0,
        attribution.tokenSource,
        attribution.terminal ? 1 : 0,
        attributionBytes,
        canonicalProtoBytes(TimestampSchema, attribution.occurredAt!),
        canonicalProtoBytes(TimestampSchema, accountedAt));
      insertReconciledUsageAccountingEntryInsideTransaction(this.#database, 
        attribution,
        delta);
      const response = create(RecordAgentTurnProviderUsageResponseSchema, {
        attribution,
      });
      const responseBytes = canonicalProtoBytes(
        RecordAgentTurnProviderUsageResponseSchema,
        response);
      const responseSha256 = createHash("sha256")
        .update(responseBytes)
        .digest();
      const occurredAtBytes = canonicalProtoBytes(
        TimestampSchema,
        attribution.occurredAt!);
      const accountedAtBytes = canonicalProtoBytes(
        TimestampSchema,
        accountedAt);
      const reconciliationSha256 = providerUsageReconciliationDigest({
        normalizedRequestSha256,
        responseSha256,
        occurredAt: occurredAtBytes,
        accountedAt: accountedAtBytes,
      });
      this.#database.query(
        `INSERT INTO provider_usage_reconciliations(
           turn_uid, idempotency_key, base_revision_count, revision_count,
           provider_turn_binding_sha256, validator_ref,
           evidence_schema_sha256, evidence_sha256,
           normalized_request_sha256, normalized_request,
           response_sha256, response, occurred_at, accounted_at,
           reconciliation_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        request.turnUid,
        request.idempotencyKey,
        request.baseUsageRevisionCount,
        revisionCount,
        request.providerTurnBindingSha256,
        request.validatorRef,
        request.evidenceSchemaSha256,
        request.evidenceSha256,
        normalizedRequestSha256,
        normalizedRequestBytes,
        responseSha256,
        responseBytes,
        occurredAtBytes,
        accountedAtBytes,
        reconciliationSha256);
      const usageAdjustmentSha256 = providerUsageAdjustmentDigest({
        turnUid: request.turnUid,
        revisionCount,
        delta,
      });
      this.#database.query(
        `INSERT INTO usage_reconciliation_adjustments(
           turn_uid, revision_count, prompt_token_delta,
           completion_token_delta, cached_prompt_token_delta,
           cost_currency_ref, cost_delta_micros, adjustment_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        request.turnUid,
        revisionCount,
        encodeSignedMagnitude(delta.promptTokenCount),
        encodeSignedMagnitude(delta.completionTokenCount),
        encodeSignedMagnitude(delta.cachedPromptTokenCount),
        delta.costCurrencyRef,
        encodeSignedMagnitude(delta.costAmountMicros),
        usageAdjustmentSha256);
      applyProviderBudgetReconciliationInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, 
        attribution,
        request.baseUsageRevisionCount,
        delta,
        thresholdEnvelopes);
      applyProviderAggregateReconciliationInsideTransaction(this.#database, 
        attribution,
        delta);
      this.#validateProviderUsageReconciliationInsideTransaction(
        request.turnUid,
        revisionCount);
      return response;
    });
    try {
      const response = transaction.immediate();
      if (thresholdEnvelopes.length > 0) {
        this.#publishCommit(
          thresholdEnvelopes[0]!.stream!.scopeUid,
          thresholdEnvelopes);
      }
      return response;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  latestUsageAttribution(turnUid: string): UsageAttributionRevision | undefined {
    return lg3LatestUsageAttribution(this.#lg3Value(), turnUid);
  }

  usageAccountingSequence(): bigint {
    return lg3UsageAccountingSequence(this.#lg3Value());
  }

  auditUsageAccountingProjection(): void {
    return lg3AuditUsageAccountingProjection(this.#lg3Value());
  }

  listUsageAttributions(query: UsageAttributionPageQuery): UsageAttributionPage {
    return lg3ListUsageAttributions(this.#lg3Value(), query);
  }

  getUsageTotals(query: UsageAttributionReadQuery): UsageTotals {
    return lg3GetUsageTotals(this.#lg3Value(), query);
  }

  findExecutionLeaseCompletion(executionLeaseUid: string): {
    readonly request: CompleteExecutionLeaseRequest;
    readonly response: CompleteExecutionLeaseResponse;
  } | undefined {
    return lg3FindExecutionLeaseCompletion(this.#lg3Value(), executionLeaseUid);
  }

  findExecutionLeaseInterruption(executionLeaseUid: string): {
    readonly request: RevokeExecutionLeaseRequest;
    readonly interruption: ExecutionLeaseInterruption;
    readonly interruptionSha256: Uint8Array;
    readonly requestingParticipantUid?: string;
    readonly retiredAgentTurnAskUid?: string;
  } | undefined {
    return lg3FindExecutionLeaseInterruption(this.#lg3Value(), executionLeaseUid);
  }

  /** Returns every unfinalized interruption after validating its exact stored binding. */
  listPendingExecutionLeaseInterruptions(): readonly {
    readonly request: RevokeExecutionLeaseRequest;
    readonly interruption: ExecutionLeaseInterruption;
    readonly interruptionSha256: Uint8Array;
    readonly requestingParticipantUid?: string;
  }[] {
    return lg3ListPendingExecutionLeaseInterruptions(this.#lg3Value());
  }

  findBudgetConsumedLeaseSupersession(executionLeaseUid: string): BudgetConsumedLeaseSupersession | undefined {
    return lg3FindBudgetConsumedLeaseSupersession(this.#lg3Value(), executionLeaseUid);
  }

  listPendingBudgetConsumedLeaseSupersessions(): readonly BudgetConsumedLeaseSupersession[] {
    return lg3ListPendingBudgetConsumedLeaseSupersessions(this.#lg3Value());
  }

  findAccountingCapSiblingSuspension(executionLeaseUid: string): AccountingCapSiblingSuspension | undefined {
    return lg3FindAccountingCapSiblingSuspension(this.#lg3Value(), executionLeaseUid);
  }

  listAccountingCapSiblingSuspensionsForTrigger(triggerExecutionLeaseUid: string, triggerIdempotencyKey: string): readonly AccountingCapSiblingSuspension[] {
    return lg3ListAccountingCapSiblingSuspensionsForTrigger(this.#lg3Value(), triggerExecutionLeaseUid, triggerIdempotencyKey);
  }

  listAccountingCapIntelligenceSuspensionsForTrigger(
    triggerExecutionLeaseUid: string,
    triggerIdempotencyKey: string,
  ): readonly { readonly turnUid: string }[] {
    return this.#intelligenceDelivery.listSuspensionsForLeaseTrigger(triggerExecutionLeaseUid, triggerIdempotencyKey);
  }
  recordIntelligenceCancellationDeliveryFailure(turnUid: string, cause: unknown): void { this.#intelligenceDelivery.recordDeliveryFailure(turnUid, cause); }
  listPendingIntelligenceTurnCancellations() { return this.#intelligenceDelivery.listPendingCancellations(); }
  listPendingIntelligenceBudgetReplanCancellations(budgetUid: string, revisionCount: number) { return this.#intelligenceDelivery.listBudgetReplanCancellations(budgetUid, revisionCount); }
  deliverIntelligenceBudgetReplanCancellations(budgetUid: string, revisionCount: number): void { this.#intelligenceDelivery.deliverBudgetReplanCancellations(budgetUid, revisionCount); }

  listPendingAccountingCapSiblingSuspensions(): readonly AccountingCapSiblingSuspension[] {
    return lg3ListPendingAccountingCapSiblingSuspensions(this.#lg3Value());
  }

  findExecutionLeaseInterruptionFinalization(executionLeaseUid: string): AcknowledgeExecutionLeaseInterruptionResponse | undefined {
    return lg3FindExecutionLeaseInterruptionFinalization(this.#lg3Value(), executionLeaseUid);
  }

  findAgentSession(agentSessionUid: string): AgentSession | undefined {
    return lg3FindAgentSession(this.#lg3Value(), agentSessionUid);
  }

  listAgentSessionAttentionSources(spaceUid: string): readonly DurableAgentSessionAttentionSource[] {
    return lg3ListAgentSessionAttentionSources(this.#lg3Value(), spaceUid);
  }

  lastSequence(spaceUid: string): bigint {
    return lg3LastSequence(this.#lg3Value(), spaceUid);
  }

  replay(spaceUid: string, fromSequence = 1n): readonly EventEnvelope[] {
    return lg3Replay(this.#lg3Value(), spaceUid, fromSequence);
  }

  streamBoundary(spaceUid: string): DurableStreamBoundary {
    return lg3StreamBoundary(this.#lg3Value(), spaceUid);
  }

  replayPage(spaceUid: string, fromSequence: bigint, limit: number, throughSequence?: bigint): readonly EventEnvelope[] {
    return lg3ReplayPage(this.#lg3Value(), spaceUid, fromSequence, limit, throughSequence);
  }

  /**
   * Replays a page for a subscription that was authorized and accepted while
   * the Space was live. Unlike the public replay surface, this remains valid
   * after tombstoning so an already-accepted subscriber can receive the
   * durable terminal StreamEnd.
   */
  replayAcceptedSubscriptionPage(spaceUid: string, fromSequence: bigint, limit: number, throughSequence?: bigint): readonly EventEnvelope[] {
    return lg3ReplayAcceptedSubscriptionPage(this.#lg3Value(), spaceUid, fromSequence, limit, throughSequence);
  }

  observeCommits(listener: DurableLedgerCommitListener): () => void {
    return this.#publication.observeCommits(listener);
  }

  attentionSequence(): bigint {
    return lg3AttentionSequence(this.#lg3Value());
  }

  advanceAttentionSequence(): bigint {
    const transaction = this.#database.transaction(() =>
      this.#advanceAttentionSequenceInsideTransaction()
    );
    try {
      const sequence = transaction.immediate();
      this.#publishAttentionChange(sequence);
      return sequence;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  observeAttentionChanges(listener: DurableAttentionChangeListener): () => void {
    return this.#publication.observeAttentionChanges(listener);
  }

  setReadCursor(
    spaceUid: string,
    threadUid: string,
    participantUid: string,
    seenSeq: bigint,
    updatedAt: Date = this.#clock()): DurableReadCursorUpdateResult {
    requireUID(spaceUid, "ReadCursor.space_uid");
    requireUID(threadUid, "ReadCursor.thread_uid");
    requireUID(participantUid, "ReadCursor.participant_uid");
    if (seenSeq < 0n || seenSeq > MAX_UINT64) {
      throw new DurableLedgerInvariantError("ReadCursor.seen_seq is outside uint64 range");
    }

    const transaction = this.#database.transaction(() => {
      requireMutableSpace(this.#database, spaceUid);
      const thread = readRequired(this.#database, 
        "threads",
        "thread_uid",
        threadUid,
        ThreadSchema);
      requireSpace(thread.spaceUid, spaceUid, "ReadCursor Thread");
      requireParticipant(this.#database, spaceUid, participantUid);
      const spaceHead = this.lastSequence(spaceUid);
      if (seenSeq > spaceHead) {
        throw new DurableLedgerInvariantError(
          "ReadCursor.seen_seq is newer than the Space ledger");
      }

      const row = this.#database
        .query(
          "SELECT message FROM read_cursors WHERE participant_uid = ? AND thread_uid = ?")
        .get(participantUid, threadUid) as { message: SQLiteBlob } | null;
      if (row !== null) {
        const existing = fromBinary(ReadCursorSchema, row.message);
        if (seenSeq <= existing.seenSeq) {
          return {
            cursor: existing,
            changed: false,
            attentionSequence: this.attentionSequence(),
          } satisfies DurableReadCursorUpdateResult;
        }
      }

      const cursor = create(ReadCursorSchema, {
        participantUid,
        spaceUid,
        threadUid,
        seenSeq,
        updatedAt: timestamp(updatedAt),
      });
      this.#database
        .query(
          `INSERT INTO read_cursors(participant_uid, thread_uid, space_uid, message)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(participant_uid, thread_uid)
           DO UPDATE SET space_uid = excluded.space_uid, message = excluded.message`)
        .run(
          participantUid,
          threadUid,
          spaceUid,
          toBinary(ReadCursorSchema, cursor));
      const attentionSequence = this.#advanceAttentionSequenceInsideTransaction();
      return {
        cursor,
        changed: true,
        attentionSequence,
      } satisfies DurableReadCursorUpdateResult;
    });

    try {
      const result = transaction.immediate();
      if (result.changed) this.#publishAttentionChange(result.attentionSequence);
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  listReadCursors(spaceUid: string, threadUid?: string): readonly ReadCursor[] {
    return lg3ListReadCursors(this.#lg3Value(), spaceUid, threadUid);
  }

  createWorkItemFoundationIdempotent(
    request: CreateWorkItemRequest,
    workItemUid: string,
    actor: DurableWorkActor,
    execution: DurableWorkExecutionIdentity,
    at: Date = this.trustedNow(),
    scheduleUid?: string): DurableWorkItemCreationResult {
    return createWorkItemFoundationIdempotentImpl(
      {
        database: this.#database,
        workStorageLimits: this.#workStorageLimits,
        boardEventMaxFrameBytes: this.#boardEventMaxFrameBytes,
        findAutonomySession: (autonomySessionUid) =>
          this.findAutonomySession(autonomySessionUid),
        publishBoardCommit: (spaceUid, envelopes) =>
          this.#publishBoardCommit(spaceUid, envelopes),
      },
      request,
      workItemUid,
      actor,
      execution,
      at,
      scheduleUid);
  }

  updateWorkItemFoundationIdempotent(
    request: UpdateWorkItemRequest,
    actor: DurableWorkActor,
    at: Date = this.trustedNow(),
    scheduleUid?: string): DurableWorkItemUpdateResult {
    return updateWorkItemFoundationIdempotentImpl(
      {
        database: this.#database,
        workStorageLimits: this.#workStorageLimits,
        boardEventMaxFrameBytes: this.#boardEventMaxFrameBytes,
        findAutonomySession: (autonomySessionUid) =>
          this.findAutonomySession(autonomySessionUid),
        publishBoardCommit: (spaceUid, envelopes) =>
          this.#publishBoardCommit(spaceUid, envelopes),
      },
      request,
      actor,
      at,
      scheduleUid);
  }

  beginInitialWorkAttemptFoundationIdempotent(
    request: StartWorkItemRequest,
    workAttemptUid: string,
    actor: DurableWorkActor,
    at: Date = this.trustedNow()): DurableInitialWorkAttemptResult {
    const outcome = this.#beginInitialWorkAttemptIdempotent(
      request,
      workAttemptUid,
      actor,
      { case: "legacyFoundation", at });
    if (outcome.case !== "started") {
      throw new DurableLedgerInvariantError(
        "legacy Work foundation produced an authorization denial");
    }
    return outcome.result;
  }

  /**
   * Private owner-only Work admission with repository-owned spec-07 evidence.
   *
   * Exact success replay precedes current authorization. Fresh admission samples
   * trusted time only after BEGIN IMMEDIATE has acquired the write lock.
   */
  beginEligibleManualWorkAttemptIdempotent(
    request: StartWorkItemRequest,
    workAttemptUid: string,
    actor: DurableWorkActor): DurableEligibleManualWorkAttemptOutcome {
    return this.#beginInitialWorkAttemptIdempotent(
      request,
      workAttemptUid,
      actor,
      { case: "grantEvaluated" });
  }

  /**
   * Private activation seam for atomic Grant-PROMPT raise and recovery tests.
   *
   * The routed Work path deliberately continues to use the method above, which
   * fails closed on PROMPT until answer, expiry, retry, and ALLOW_ONCE
   * consumption are complete.
   */
  beginPromptableManualWorkAttemptIdempotent(
    request: StartWorkItemRequest,
    workAttemptUid: string,
    candidateAskUid: string,
    challengeNonce: Uint8Array,
    actor: DurableWorkActor): DurableEligibleManualWorkAttemptOutcome {
    return this.#beginInitialWorkAttemptIdempotent(
      request,
      workAttemptUid,
      actor,
      {
        case: "grantPromptRaise",
        candidateAskUid,
        challengeNonce: new Uint8Array(challengeNonce),
      });
  }

  #beginInitialWorkAttemptIdempotent(
    request: StartWorkItemRequest,
    workAttemptUid: string,
    actor: DurableWorkActor,
    admission:
      | { readonly case: "legacyFoundation"; readonly at: Date }
      | { readonly case: "grantEvaluated" }
      | {
        readonly case: "grantPromptRaise";
        readonly candidateAskUid: string;
        readonly challengeNonce: Uint8Array;
      }): DurableEligibleManualWorkAttemptOutcome {
    requireTypedUID(workAttemptUid, "run", "work_attempt_uid");
    requireTypedUID(request.workItemUid, "wrk", "work_item_uid");
    requireUID(request.idempotencyKey, "WorkAttempt idempotency_key");
    requireUID(actor.principalUid, "Work actor principal_uid");
    requireUID(actor.participantUid, "Work actor participant_uid");
    const requestBytes = canonicalProtoBytes(
      StartWorkItemRequestSchema,
      request);
    const idempotency: DurableIdempotencyKey = {
      principalUid: actor.principalUid,
      method: `spaces.v1.WorkService/StartWorkItem/${request.workItemUid}`,
      key: request.idempotencyKey,
      requestBytes,
    };
    const expiryDeferredCommits: Array<{
      readonly spaceUid: string;
      readonly envelope: EventEnvelope;
      readonly attentionSequence?: bigint;
    }> = [];
    const transaction = this.#database.transaction(() => {
      const existing = idempotencyRow(this.#database, idempotency);
      if (existing !== null) {
        if (!bytesEqual(existing.request, requestBytes)) {
          throw new DurableLedgerInvariantError(
            "WorkAttempt idempotency key conflicts");
        }
        if (existing.result_type !== StartWorkItemResponseSchema.typeName) {
          throw new DurableLedgerInvariantError(
            "stored WorkAttempt creation result type is invalid");
        }
        const response = decodeStoredCanonical(
          StartWorkItemResponseSchema,
          existing.result,
          "stored WorkAttempt creation response is invalid");
        const attempt = requireMessage(
          response.workAttempt,
          "StartWorkItemResponse.work_attempt");
        if (
          admission.case !== "legacyFoundation" &&
          this.#database.query(
            `SELECT 1 FROM work_start_eligibility
             WHERE work_attempt_uid = ?`).get(attempt.workAttemptUid) === null
        ) {
          throw new DurableLedgerInvariantError(
            "eligible Work replay lacks its authority witness");
        }
        return {
          case: "started" as const,
          grantAuditEnvelopes: [] as readonly EventEnvelope[],
          result: {
            response,
            workItem: readWorkItemProjection(this.#database, attempt.workItemUid),
            replayed: true as const,
            boardEnvelopes: [] as readonly EventEnvelope[],
          },
        };
      }
      if (admission.case !== "legacyFoundation") {
        const denied = this.#database.query(
          `SELECT request, denial, error
           FROM work_start_denials
           WHERE principal_uid = ? AND method = ? AND idempotency_key = ?`).get(
          idempotency.principalUid,
          idempotency.method,
          idempotency.key) as {
          request: SQLiteBlob;
          denial: SQLiteBlob;
          error: SQLiteBlob;
        } | null;
        if (denied !== null) {
          if (!bytesEqual(denied.request, requestBytes)) {
            throw new DurableLedgerInvariantError(
              "WorkAttempt idempotency key conflicts");
          }
          return {
            case: "denied" as const,
            error: decodeStoredCanonical(
              ErrorSchema,
              denied.error,
              "stored Work Start denial Error is invalid"),
            denial: decodeStoredCanonical(
              GrantDenialSchema,
              denied.denial,
              "stored Work Start GrantDenial is invalid"),
            replayed: true,
            grantAuditEnvelopes: [] as readonly EventEnvelope[],
          };
        }
        const refused = this.#database.query(
          `SELECT action.request, refusal.denial, refusal.error
           FROM work_start_prompt_actions AS action
           JOIN work_start_prompt_refusals AS refusal
             ON refusal.owner_principal_uid = action.owner_principal_uid
            AND refusal.method = action.method
            AND refusal.idempotency_key = action.idempotency_key
           WHERE action.owner_principal_uid = ?
             AND action.method = ? AND action.idempotency_key = ?`).get(
          idempotency.principalUid,
          idempotency.method,
          idempotency.key) as {
          request: SQLiteBlob;
          denial: SQLiteBlob;
          error: SQLiteBlob;
        } | null;
        if (refused !== null) {
          if (!bytesEqual(refused.request, requestBytes)) {
            throw new DurableLedgerInvariantError(
              "WorkAttempt idempotency key conflicts");
          }
          return {
            case: "denied" as const,
            error: decodeStoredCanonical(
              ErrorSchema,
              refused.error,
              "stored Work Start prompt refusal Error is invalid"),
            denial: decodeStoredCanonical(
              GrantDenialSchema,
              refused.denial,
              "stored Work Start prompt refusal GrantDenial is invalid"),
            replayed: true,
            grantAuditEnvelopes: [] as readonly EventEnvelope[],
          };
        }
        const prompted = replayWorkStartPromptInsideTransaction(this.#database, 
          idempotency,
          requestBytes);
        if (prompted !== undefined) {
          if (admission.case === "grantPromptRaise") return prompted;
          throw new DurableLedgerInvariantError(
            "pending Work prompt resolution is unavailable");
        }
      }
      const promptAction = admission.case === "legacyFoundation"
        ? null
        : this.#database.query(
          `SELECT action_sha256
           FROM work_start_prompt_actions
           WHERE owner_principal_uid = ? AND method = ?
             AND idempotency_key = ?`).get(
          idempotency.principalUid,
          idempotency.method,
          idempotency.key) as { action_sha256: SQLiteBlob } | null;
      const promptEvaluationIndex = promptAction === null
        ? undefined
        : (
          this.#database.query(
            `SELECT COALESCE(MAX(evaluation_index), 0) + 1 AS next_index
             FROM work_start_prompt_evaluations
             WHERE owner_principal_uid = ? AND method = ?
               AND idempotency_key = ?`).get(
            idempotency.principalUid,
            idempotency.method,
            idempotency.key) as { next_index: number }
        ).next_index;
      const workItem = readWorkItemProjection(this.#database, request.workItemUid);
      requireMutableSpace(this.#database, workItem.spaceUid);
      const actorParticipant = requireParticipant(this.#database, 
        workItem.spaceUid,
        actor.participantUid);
      if (
        actorParticipant.principalUid !== actor.principalUid ||
        actorParticipant.deactivatedAt !== undefined
      ) {
        throw new DurableLedgerInvariantError(
          "WorkAttempt actor identity is not active and principal-bound");
      }
      if (
        workItem.state !== WorkItemState.ACTIVE ||
        workItem.revisionCount !== request.expectedRevisionCount ||
        workItem.mode === WorkMode.UNSPECIFIED
      ) {
        throw new DurableLedgerInvariantError(
          "WorkItem is not ACTIVE at the expected revision");
      }
      const executionParticipant = requireParticipant(this.#database, 
        workItem.spaceUid,
        workItem.executionParticipantUid);
      if (
        executionParticipant.principalUid !==
          workItem.executionPrincipalUid ||
        executionParticipant.deactivatedAt !== undefined
      ) {
        throw new DurableLedgerInvariantError(
          "WorkItem execution identity is not active and principal-bound");
      }
      for (const targetParticipantUid of workItem.targetParticipantUids) {
        const target = requireParticipant(this.#database, 
          workItem.spaceUid,
          targetParticipantUid);
        if (
          target.kind !== ParticipantKind.HOSTED_AGENT ||
          target.deactivatedAt !== undefined
        ) {
          throw new DurableLedgerInvariantError(
            "WorkItem target is no longer an active hosted agent");
        }
      }
      requireActiveWorkAttemptCapacityInsideTransaction(this.#database, this.#workStorageLimits, 
        workItem.spaceUid);
      const admittedAt = admission.case === "legacyFoundation"
        ? admission.at
        : this.trustedNow();
      const createdAt = timestamp(admittedAt);
      const attempt = create(WorkAttemptSchema, {
        workAttemptUid,
        workItemUid: workItem.workItemUid,
        spaceUid: workItem.spaceUid,
        trigger: WorkAttemptTrigger.MANUAL,
        state: WorkAttemptState.PENDING,
        autonomySessionUid: workItem.autonomySessionUid,
        createdAt,
        updatedAt: clone(TimestampSchema, createdAt),
        priorAutonomySessionUids: workItem.priorAutonomySessionUids,
      });
      requireFoundationWorkAttemptResponseFrameCapacity(this.#boardEventMaxFrameBytes, attempt);
      let eligibility:
        | {
          readonly preWorkItemBytes: Uint8Array;
          readonly actorContextBytes: Uint8Array;
          readonly actorResponseBytes: Uint8Array;
          readonly executionContextBytes: Uint8Array;
          readonly executionResponseBytes: Uint8Array;
          readonly evaluatedAtBytes: Uint8Array;
          readonly evaluatorRevisionSha256: Uint8Array;
          readonly grantAuditAsOfSeq: Uint8Array;
          readonly grantSetSha256: Uint8Array;
          readonly principalAuthorizationHead: PrincipalAuthorizationHead;
          readonly actorPrincipalSourceSeq: number;
          readonly actorPrincipalSourceDigestSha256: Uint8Array;
          readonly executionPrincipalSourceSeq: number;
          readonly executionPrincipalSourceDigestSha256: Uint8Array;
          readonly promptActionSha256?: Uint8Array;
          readonly promptEvaluationIndex?: number;
          readonly actorOnceAuthorizationSha256?: Uint8Array;
          readonly executionOnceAuthorizationSha256?: Uint8Array;
          readonly actorPrincipal: DurablePrincipalAuthorizationSnapshot;
          readonly executionPrincipal: DurablePrincipalAuthorizationSnapshot;
          readonly actorContext: MessageShape<
            typeof EvaluateGrantRequestSchema
          >;
          readonly actorResponse: MessageShape<
            typeof EvaluateGrantResponseSchema
          >;
          readonly executionContext: MessageShape<
            typeof EvaluateGrantRequestSchema
          >;
          readonly executionResponse: MessageShape<
            typeof EvaluateGrantResponseSchema
          >;
        }
        | undefined;
      let grantExpiryEnvelopes: readonly EventEnvelope[] = [];
      let grantExpiry: DurableGrantExpiryResult | undefined;
      if (admission.case !== "legacyFoundation") {
        const authority = this.#grantEvaluatorAuthority;
        const evaluatorRevisionSha256 =
          this.#grantEvaluatorAuthorityRevisionSha256;
        if (authority === undefined || evaluatorRevisionSha256 === undefined) {
          throw new DurableLedgerInvariantError(
            "repository-owned Grant evaluator authority is not configured");
        }
        const principalAuthorizationHead =
          this.#requireCurrentPrincipalAuthorizationHeadInsideTransaction();
        grantExpiry =
          this.#materializeExpiredGrantAuthorityInsideTransaction(
            principalAuthorizationHead.hostUid,
            timestamp(new Date(admittedAt.getTime() + 1_000)),
            admittedAt,
            expiryDeferredCommits);
        grantExpiryEnvelopes = grantExpiry.grantAuditEnvelopes;
        const actorPrincipal =
          requirePrincipalAuthorizationAtHeadInsideTransaction(this.#database, 
            actor.principalUid,
            principalAuthorizationHead);
        const grantAuditAsOf = grantAuditSequenceInsideTransaction(this.#database);
        const historicalGrantSet =
          grantSetAtAuditSequenceInsideTransaction(this.#database, grantAuditAsOf);
        const grants = historicalGrantSet.grants;
        const evaluatedAt = timestamp(admittedAt);
        const evaluatedAtUnixNanos = timestampScalar(
          evaluatedAt,
          "Work eligibility evaluated_at");
        const actorContext = create(EvaluateGrantRequestSchema, {
          principalUid: actor.principalUid,
          participantUid: actor.participantUid,
          capability: "profile.work/1",
          level: GrantLevel.EXECUTE,
          spaceUid: workItem.spaceUid,
        });
        const actorEvaluation = evaluateGrant({
          ...authority,
          principalActive:
            actorPrincipal.principal.disabledAt === undefined,
          grants,
          context: actorContext,
          evaluatedAtUnixNanos,
        });
        const actorOnceAuthorization = promptAction === null
          ? undefined
          : availableGrantOnceAuthorizationForStageInsideTransaction(this.#database, 
            idempotency,
            1,
            sha256(canonicalProtoBytes(
              EvaluateGrantRequestSchema,
              actorContext)));
        if (
          actorEvaluation.response.decision === GrantDecision.PROMPT &&
          actorOnceAuthorization === undefined
        ) {
          if (admission.case === "grantPromptRaise") {
            return {
              ...this.#recordWorkStartPromptInsideTransaction({
              idempotency,
              requestBytes,
              workItem,
              actor,
              evaluatedAt,
              at: admittedAt,
              evaluatorRevisionSha256,
              grantAuditAsOf,
              grantSetSha256: historicalGrantSet.digestSha256,
              principalAuthorizationHead,
              actorPrincipal,
              actorContext,
              actorResponse: actorEvaluation.response,
              candidateAskUid: admission.candidateAskUid,
              challengeNonce: admission.challengeNonce,
              precedingGrantAuditEnvelopes: grantExpiryEnvelopes,
              ...(promptAction === null
                ? {}
                : {
                  retry: {
                    actionSha256: promptAction.action_sha256,
                    evaluationIndex: promptEvaluationIndex!,
                  },
                }),
              }),
              grantExpiry,
            };
          }
          throw new DurableLedgerInvariantError(
            "Work eligibility PROMPT runtime is not implemented");
        }
        if (actorEvaluation.response.decision === GrantDecision.DENY) {
          return {
            ...recordWorkStartDenialInsideTransaction(this.#database, this.#grantAuditEventMaxFrameBytes, {
            idempotency,
            requestBytes,
            workItem,
            actor,
            evaluatedAt,
            at: admittedAt,
            evaluatorRevisionSha256,
            grantAuditAsOf,
            grantSetSha256: historicalGrantSet.digestSha256,
            principalAuthorizationHead,
            actorPrincipal,
            actorContext,
            actorResponse: actorEvaluation.response,
            precedingGrantAuditEnvelopes: grantExpiryEnvelopes,
            ...(promptAction === null
              ? {}
              : {
                retry: {
                  actionSha256: promptAction.action_sha256,
                  evaluationIndex: promptEvaluationIndex!,
                  ...(actorOnceAuthorization === undefined
                    ? {}
                    : {
                      actorOnceAuthorizationSha256:
                        actorOnceAuthorization.authorizationSha256,
                    }),
                },
              }),
            }),
            grantExpiry,
          };
        }
        const executionPrincipal = actor.principalUid ===
            workItem.executionPrincipalUid
          ? actorPrincipal
          : requirePrincipalAuthorizationAtHeadInsideTransaction(this.#database, 
            workItem.executionPrincipalUid,
            principalAuthorizationHead);
        const executionContext = create(EvaluateGrantRequestSchema, {
          principalUid: workItem.executionPrincipalUid,
          participantUid: workItem.executionParticipantUid,
          capability: "profile.work/1",
          level: GrantLevel.EXECUTE,
          spaceUid: workItem.spaceUid,
        });
        const executionEvaluation = evaluateGrant({
          ...authority,
          principalActive:
            executionPrincipal.principal.disabledAt === undefined,
          grants,
          context: executionContext,
          evaluatedAtUnixNanos,
        });
        const executionOnceAuthorization = promptAction === null
          ? undefined
          : availableGrantOnceAuthorizationForStageInsideTransaction(this.#database, 
            idempotency,
            2,
            sha256(canonicalProtoBytes(
              EvaluateGrantRequestSchema,
              executionContext)));
        if (
          executionEvaluation.response.decision === GrantDecision.PROMPT &&
          executionOnceAuthorization === undefined
        ) {
          if (admission.case === "grantPromptRaise") {
            return {
              ...this.#recordWorkStartPromptInsideTransaction({
              idempotency,
              requestBytes,
              workItem,
              actor,
              evaluatedAt,
              at: admittedAt,
              evaluatorRevisionSha256,
              grantAuditAsOf,
              grantSetSha256: historicalGrantSet.digestSha256,
              principalAuthorizationHead,
              actorPrincipal,
              actorContext,
              actorResponse: actorEvaluation.response,
              execution: {
                principal: executionPrincipal,
                context: executionContext,
                response: executionEvaluation.response,
              },
              candidateAskUid: admission.candidateAskUid,
              challengeNonce: admission.challengeNonce,
              precedingGrantAuditEnvelopes: grantExpiryEnvelopes,
              ...(promptAction === null
                ? {}
                : {
                  retry: {
                    actionSha256: promptAction.action_sha256,
                    evaluationIndex: promptEvaluationIndex!,
                    ...(actorOnceAuthorization === undefined
                      ? {}
                      : {
                        actorOnceAuthorizationSha256:
                          actorOnceAuthorization.authorizationSha256,
                      }),
                  },
                }),
              }),
              grantExpiry,
            };
          }
          throw new DurableLedgerInvariantError(
            "Work eligibility PROMPT runtime is not implemented");
        }
        if (executionEvaluation.response.decision === GrantDecision.DENY) {
          return {
            ...recordWorkStartDenialInsideTransaction(this.#database, this.#grantAuditEventMaxFrameBytes, {
            idempotency,
            requestBytes,
            workItem,
            actor,
            evaluatedAt,
            at: admittedAt,
            evaluatorRevisionSha256,
            grantAuditAsOf,
            grantSetSha256: historicalGrantSet.digestSha256,
            principalAuthorizationHead,
            actorPrincipal,
            actorContext,
            actorResponse: actorEvaluation.response,
            execution: {
              principal: executionPrincipal,
              context: executionContext,
              response: executionEvaluation.response,
            },
            precedingGrantAuditEnvelopes: grantExpiryEnvelopes,
            ...(promptAction === null
              ? {}
              : {
                retry: {
                  actionSha256: promptAction.action_sha256,
                  evaluationIndex: promptEvaluationIndex!,
                  ...(actorOnceAuthorization === undefined
                    ? {}
                    : {
                      actorOnceAuthorizationSha256:
                        actorOnceAuthorization.authorizationSha256,
                    }),
                  ...(executionOnceAuthorization === undefined
                    ? {}
                    : {
                      executionOnceAuthorizationSha256:
                        executionOnceAuthorization.authorizationSha256,
                    }),
                },
              }),
            }),
            grantExpiry,
          };
        }
        eligibility = {
          preWorkItemBytes: canonicalProtoBytes(WorkItemSchema, workItem),
          actorContextBytes: canonicalProtoBytes(
            EvaluateGrantRequestSchema,
            actorContext),
          actorResponseBytes: canonicalProtoBytes(
            EvaluateGrantResponseSchema,
            actorEvaluation.response),
          executionContextBytes: canonicalProtoBytes(
            EvaluateGrantRequestSchema,
            executionContext),
          executionResponseBytes: canonicalProtoBytes(
            EvaluateGrantResponseSchema,
            executionEvaluation.response),
          evaluatedAtBytes: canonicalProtoBytes(
            TimestampSchema,
            evaluatedAt),
          evaluatorRevisionSha256,
          grantAuditAsOfSeq: encodeSequence(grantAuditAsOf),
          grantSetSha256: historicalGrantSet.digestSha256,
          principalAuthorizationHead,
          actorPrincipalSourceSeq: actorPrincipal.sourceSeq,
          actorPrincipalSourceDigestSha256:
            actorPrincipal.sourceDigestSha256,
          executionPrincipalSourceSeq: executionPrincipal.sourceSeq,
          executionPrincipalSourceDigestSha256:
            executionPrincipal.sourceDigestSha256,
          actorPrincipal,
          executionPrincipal,
          actorContext,
          actorResponse: actorEvaluation.response,
          executionContext,
          executionResponse: executionEvaluation.response,
          ...(promptAction === null
            ? {}
            : {
              promptActionSha256: promptAction.action_sha256,
              promptEvaluationIndex: promptEvaluationIndex!,
              ...(actorOnceAuthorization === undefined
                ? {}
                : {
                  actorOnceAuthorizationSha256:
                    actorOnceAuthorization.authorizationSha256,
                }),
              ...(executionOnceAuthorization === undefined
                ? {}
                : {
                  executionOnceAuthorizationSha256:
                    executionOnceAuthorization.authorizationSha256,
                }),
            }),
        };
      }
      const at = admittedAt;
      insertWorkAttemptProjectionInsideTransaction(this.#database, attempt);
      workItem.state = WorkItemState.RUNNING;
      workItem.lastAttemptUid = attempt.workAttemptUid;
      workItem.updatedAt = clone(TimestampSchema, createdAt);
      workItem.revisionCount += 1n;
      updateWorkItemProjectionInsideTransaction(this.#database, workItem);
      const eventActor = create(WorkEventActorSchema, {
        principalUid: actor.principalUid,
        participantUid: actor.participantUid,
        clientUid: actor.clientUid,
      });
      const attemptEnvelope = appendBoardEventInsideTransaction(this.#database, this.#boardEventMaxFrameBytes, 
        workItem.spaceUid,
        create(BoardEventSchema, {
          event: {
            case: "workAttemptCreated",
            value: create(WorkAttemptCreatedSchema, {
              workAttempt: attempt,
              actor: eventActor,
            }),
          },
        }),
        actor.participantUid,
        at);
      const itemEnvelope = appendBoardEventInsideTransaction(this.#database, this.#boardEventMaxFrameBytes, 
        workItem.spaceUid,
        create(BoardEventSchema, {
          event: {
            case: "workItemUpdated",
            value: create(WorkItemUpdatedSchema, {
              workItem,
              actor: eventActor,
            }),
          },
        }),
        actor.participantUid,
        at);
      if (eligibility !== undefined) {
        if (
          eligibility.promptActionSha256 !== undefined &&
          eligibility.promptEvaluationIndex !== undefined
        ) {
          recordWorkStartRetryEvaluationEpochInsideTransaction(this.#database, {
            idempotency,
            actionSha256: eligibility.promptActionSha256,
            evaluationIndex: eligibility.promptEvaluationIndex,
            evaluatedAtBytes: eligibility.evaluatedAtBytes,
            evaluatorRevisionSha256:
              eligibility.evaluatorRevisionSha256,
            grantAuditAsOfSeq: eligibility.grantAuditAsOfSeq,
            grantSetSha256: eligibility.grantSetSha256,
            principalAuthorizationHead:
              eligibility.principalAuthorizationHead,
            stages: [
              {
                subjectKind: 1,
                principal: eligibility.actorPrincipal,
                context: eligibility.actorContext,
                response: eligibility.actorResponse,
                ...(eligibility.actorOnceAuthorizationSha256 === undefined
                  ? {}
                  : {
                    onceAuthorizationSha256:
                      eligibility.actorOnceAuthorizationSha256,
                  }),
              },
              {
                subjectKind: 2,
                principal: eligibility.executionPrincipal,
                context: eligibility.executionContext,
                response: eligibility.executionResponse,
                ...(eligibility.executionOnceAuthorizationSha256 === undefined
                  ? {}
                  : {
                    onceAuthorizationSha256:
                      eligibility.executionOnceAuthorizationSha256,
                  }),
              },
            ],
          });
        }
        const attemptBoardSeq = encodeSequence(attemptEnvelope.seq);
        const itemBoardSeq = encodeSequence(itemEnvelope.seq);
        const requestSha256 = sha256(requestBytes);
        const preWorkItemSha256 = sha256(eligibility.preWorkItemBytes);
        const actorContextSha256 = sha256(eligibility.actorContextBytes);
        const actorResponseSha256 = sha256(eligibility.actorResponseBytes);
        const executionContextSha256 = sha256(
          eligibility.executionContextBytes);
        const executionResponseSha256 = sha256(
          eligibility.executionResponseBytes);
        const principalAuthorizationAsOfSeq = encodeSequence(
          BigInt(eligibility.principalAuthorizationHead.lastSeq));
        const actorPrincipalSourceSeq = encodeSequence(
          BigInt(eligibility.actorPrincipalSourceSeq));
        const executionPrincipalSourceSeq = encodeSequence(
          BigInt(eligibility.executionPrincipalSourceSeq));
        const evidenceVersion =
          eligibility.promptActionSha256 === undefined ? 2 : 3;
        const rowSha256 = framedSha256(
          evidenceVersion === 2
            ? "spaces.v1/work-start-eligibility-row/v2"
            : "spaces.v1/work-start-eligibility-row/v3",
          [
            Uint8Array.of(evidenceVersion),
            UTF8_ENCODER.encode(workAttemptUid),
            UTF8_ENCODER.encode(workItem.workItemUid),
            UTF8_ENCODER.encode(workItem.spaceUid),
            UTF8_ENCODER.encode(idempotency.method),
            UTF8_ENCODER.encode(request.idempotencyKey),
            requestSha256,
            preWorkItemSha256,
            actorContextSha256,
            actorResponseSha256,
            executionContextSha256,
            executionResponseSha256,
            eligibility.evaluatedAtBytes,
            eligibility.evaluatorRevisionSha256,
            eligibility.grantAuditAsOfSeq,
            eligibility.grantSetSha256,
            attemptBoardSeq,
            itemBoardSeq,
            UTF8_ENCODER.encode(
              eligibility.principalAuthorizationHead.hostUid),
            principalAuthorizationAsOfSeq,
            eligibility.principalAuthorizationHead.lastDigestSha256,
            actorPrincipalSourceSeq,
            eligibility.actorPrincipalSourceDigestSha256,
            executionPrincipalSourceSeq,
            eligibility.executionPrincipalSourceDigestSha256,
            ...(evidenceVersion === 2
              ? []
              : [
                eligibility.promptActionSha256!,
                eligibility.actorOnceAuthorizationSha256 ??
                  new Uint8Array(),
                eligibility.executionOnceAuthorizationSha256 ??
                  new Uint8Array(),
              ]),
          ]);
        this.#database.query(
          `INSERT INTO work_start_eligibility(
             work_attempt_uid, work_item_uid, space_uid, method,
             idempotency_key, request, request_sha256,
             pre_work_item, pre_work_item_sha256,
             actor_context, actor_context_sha256,
             actor_response, actor_response_sha256,
             execution_context, execution_context_sha256,
             execution_response, execution_response_sha256,
             evaluated_at, evaluator_revision_sha256,
             grant_audit_as_of_seq, attempt_board_seq, item_board_seq,
             evidence_version,
             grant_set_sha256,
             principal_authorization_host_uid,
             principal_authorization_as_of_seq,
             principal_authorization_as_of_digest,
             actor_principal_source_seq,
             actor_principal_source_digest,
             execution_principal_source_seq,
             execution_principal_source_digest,
             prompt_action_sha256,
             actor_once_authorization_sha256,
             execution_once_authorization_sha256,
             row_sha256
           ) VALUES (
             ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           )`).run(
          workAttemptUid,
          workItem.workItemUid,
          workItem.spaceUid,
          idempotency.method,
          request.idempotencyKey,
          requestBytes,
          requestSha256,
          eligibility.preWorkItemBytes,
          preWorkItemSha256,
          eligibility.actorContextBytes,
          actorContextSha256,
          eligibility.actorResponseBytes,
          actorResponseSha256,
          eligibility.executionContextBytes,
          executionContextSha256,
          eligibility.executionResponseBytes,
          executionResponseSha256,
          eligibility.evaluatedAtBytes,
          eligibility.evaluatorRevisionSha256,
          eligibility.grantAuditAsOfSeq,
          attemptBoardSeq,
          itemBoardSeq,
          evidenceVersion,
          eligibility.grantSetSha256,
          eligibility.principalAuthorizationHead.hostUid,
          eligibility.principalAuthorizationHead.lastSeq,
          eligibility.principalAuthorizationHead.lastDigestSha256,
          eligibility.actorPrincipalSourceSeq,
          eligibility.actorPrincipalSourceDigestSha256,
          eligibility.executionPrincipalSourceSeq,
          eligibility.executionPrincipalSourceDigestSha256,
          eligibility.promptActionSha256 ?? null,
          eligibility.actorOnceAuthorizationSha256 ?? null,
          eligibility.executionOnceAuthorizationSha256 ?? null,
          rowSha256);
        for (const authorizationSha256 of [
          eligibility.actorOnceAuthorizationSha256,
          eligibility.executionOnceAuthorizationSha256,
        ]) {
          if (authorizationSha256 === undefined) continue;
          const consumed = this.#database.query(
            `UPDATE grant_once_authorizations
             SET state = 2, consumed_work_attempt_uid = ?,
                 consumed_eligibility_sha256 = ?
             WHERE authorization_sha256 = ? AND state = 1`).run(workAttemptUid, rowSha256, authorizationSha256);
          if (consumed.changes !== 1) {
            throw new DurableLedgerInvariantError(
              "Grant once authorization consumption CAS lost");
          }
        }
      }
      const response = create(StartWorkItemResponseSchema, {
        workAttempt: attempt,
      });
      insertIdempotencyResult(this.#database, 
        idempotency,
        StartWorkItemResponseSchema.typeName,
        canonicalProtoBytes(StartWorkItemResponseSchema, response));
      return {
        case: "started" as const,
        grantAuditEnvelopes: grantExpiryEnvelopes,
        ...(grantExpiry === undefined ? {} : { grantExpiry }),
        result: {
          response,
          workItem,
          replayed: false as const,
          boardEnvelopes: [attemptEnvelope, itemEnvelope] as
            readonly EventEnvelope[],
        },
      };
    });
    try {
      const outcome = transaction.immediate();
      this.#publishGrantAuditCommit(outcome.grantAuditEnvelopes);
      for (const commit of expiryDeferredCommits) {
        this.#publishCommit(commit.spaceUid, [commit.envelope]);
      }
      for (const commit of expiryDeferredCommits) {
        if (commit.attentionSequence !== undefined) {
          this.#publishAttentionChange(commit.attentionSequence);
        }
      }
      if (outcome.case === "started") {
        this.#publishBoardCommit(
          outcome.result.workItem.spaceUid,
          outcome.result.boardEnvelopes);
      } else if (outcome.case === "prompted") {
        if (outcome.spaceLedgerEnvelopes.length > 0) {
          this.#publishCommit(
            outcome.ask.spaceUid,
            outcome.spaceLedgerEnvelopes);
        }
        if (outcome.attentionSequence !== undefined) {
          this.#publishAttentionChange(outcome.attentionSequence);
        }
      }
      return outcome;
    } catch (error) {
      expiryDeferredCommits.length = 0;
      throw normalizeSQLiteError(error);
    }
  }

  /**
   * Durably records an all-target CancelDispatch intent before the first target cutoff.
   * Ordinary Dispatches without Work ownership remain unchanged.
   */
  beginBoundWorkDispatchCancellationIntent(dispatchUid: string, actorParticipantUid: string, allTargetTurnUids: readonly string[]): boolean {
    return lg3BeginBoundWorkDispatchCancellationIntent(this.#lg3Value(), dispatchUid, actorParticipantUid, allTargetTurnUids);
  }

  bindPendingWorkAttemptDispatchIdempotent(
    workAttemptUid: string,
    allocation: DurableWorkDispatchAllocation,
    actor: DurableWorkActor): DurableWorkDispatchBindingResult {
    return bindPendingWorkAttemptDispatchIdempotentImpl(
      {
        ledger: this.#lg3Value(),
        usageAdmittedDispatchIdempotent: (...args) =>
          this.#usageAdmittedDispatchIdempotent(...args),
        publishCommit: (...args) => this.#publishCommit(...args),
      },
      workAttemptUid,
      allocation,
      actor);
  }

  pauseWorkItemFoundationIdempotent(
    request: PauseWorkItemRequest,
    actor: DurableWorkActor,
    at: Date = this.trustedNow()): DurableWorkItemControlResult<PauseWorkItemResponse> {
    return controlManualWorkItemFoundationIdempotentImpl(
      {
        database: this.#database,
        workStorageLimits: this.#workStorageLimits,
        boardEventMaxFrameBytes: this.#boardEventMaxFrameBytes,
        publishBoardCommit: (spaceUid, envelopes) =>
          this.#publishBoardCommit(spaceUid, envelopes),
      },
      { action: "pause", request },
      actor,
      at) as DurableWorkItemControlResult<PauseWorkItemResponse>;
  }

  resumeWorkItemFoundationIdempotent(
    request: ResumeWorkItemRequest,
    actor: DurableWorkActor,
    at: Date = this.trustedNow()): DurableWorkItemControlResult<ResumeWorkItemResponse> {
    return controlManualWorkItemFoundationIdempotentImpl(
      {
        database: this.#database,
        workStorageLimits: this.#workStorageLimits,
        boardEventMaxFrameBytes: this.#boardEventMaxFrameBytes,
        publishBoardCommit: (spaceUid, envelopes) =>
          this.#publishBoardCommit(spaceUid, envelopes),
      },
      { action: "resume", request },
      actor,
      at) as DurableWorkItemControlResult<ResumeWorkItemResponse>;
  }

  cancelWorkItemFoundationIdempotent(
    request: CancelWorkItemRequest,
    actor: DurableWorkActor,
    at: Date = this.trustedNow()): DurableWorkItemControlResult<CancelWorkItemResponse> {
    return controlManualWorkItemFoundationIdempotentImpl(
      {
        database: this.#database,
        workStorageLimits: this.#workStorageLimits,
        boardEventMaxFrameBytes: this.#boardEventMaxFrameBytes,
        publishBoardCommit: (spaceUid, envelopes) =>
          this.#publishBoardCommit(spaceUid, envelopes),
      },
      { action: "cancel", request },
      actor,
      at) as DurableWorkItemControlResult<CancelWorkItemResponse>;
  }

  /**
   * Claims every currently due Schedule once and coalesces downtime to the
   * latest occurrence. The caller supplies a side-effect-free eligibility
   * decision sampled while the immediate transaction owns the write lock.
   */
  evaluateDueWorkSchedules(
    now: Date,
    allocateWorkAttemptUid: () => string,
    eligibility: (
      workItem: WorkItem,
      schedule: Schedule) => DurableScheduledWorkEligibility): DurableScheduledWorkEvaluationResult {
    return evaluateDueWorkSchedulesImpl(
      {
        database: this.#database,
        boardEventMaxFrameBytes: this.#boardEventMaxFrameBytes,
        publishBoardCommit: (spaceUid, envelopes) => {
          this.#publishBoardCommit(spaceUid, envelopes);
        },
      },
      now,
      allocateWorkAttemptUid,
      eligibility,
    );
  }

  findWorkItem(workItemUid: string): WorkItem | undefined {
    return lg3FindWorkItem(this.#lg3Value(), workItemUid);
  }

  findWorkAttempt(workAttemptUid: string): WorkAttempt | undefined {
    return lg3FindWorkAttempt(this.#lg3Value(), workAttemptUid);
  }

  listWorkItemPage(query: DurableWorkItemPageQuery): DurableWorkItemPage {
    return lg3ListWorkItemPage(this.#lg3Value(), query);
  }

  listWorkAttemptPage(query: DurableWorkAttemptPageQuery): DurableWorkAttemptPage {
    return lg3ListWorkAttemptPage(this.#lg3Value(), query);
  }

  listWorkSnapshotPage(query: DurableWorkSnapshotPageQuery): DurableWorkSnapshotPage {
    return lg3ListWorkSnapshotPage(this.#lg3Value(), query);
  }

  observeMemoryCommits(listener: DurableMemoryCommitListener): () => void {
    return this.#publication.observeMemoryCommits(listener);
  }

  observeBoardCommits(listener: DurableBoardCommitListener): () => void {
    return this.#publication.observeBoardCommits(listener);
  }

  observeGrantAuditCommits(
    listener: DurableGrantAuditCommitListener): () => void {
    return this.#publication.observeGrantAuditCommits(listener);
  }

  grantAuditStreamBoundary(hostUid: string): DurableStreamBoundary {
    return lg3GrantAuditStreamBoundary(this.#lg3Value(), hostUid);
  }

  replayGrantAuditPage(hostUid: string, fromSequence: bigint, limit: number, throughSequence?: bigint): readonly EventEnvelope[] {
    return lg3ReplayGrantAuditPage(this.#lg3Value(), hostUid, fromSequence, limit, throughSequence);
  }

  listGrantAuditPage(query: GrantAuditPageQuery): GrantAuditPage {
    return lg3ListGrantAuditPage(this.#lg3Value(), query);
  }

  boardStreamBoundary(spaceUid: string): DurableStreamBoundary {
    return lg3BoardStreamBoundary(this.#lg3Value(), spaceUid);
  }

  /**
   * Idempotently appends one Bridge lifecycle fact to the owning Space Board stream.
   * The caller's durable outbox supplies a stable event uid; exact payload replay is
   * recognized from immutable history so a crash after append cannot duplicate it.
   */
  appendBridgeLifecycleBoardEvent(
    _eventUid: string,
    spaceUid: string,
    event: MessageShape<typeof BoardEventSchema>,
    participantUid: string | undefined,
    emittedAt: Date): EventEnvelope {
    const eventBytes = canonicalProtoBytes(BoardEventSchema, event);
    const transaction = this.#database.transaction(() => {
      requireLiveSpace(this.#database, spaceUid);
      const rows = this.#database.query(
        "SELECT envelope FROM board_events WHERE space_uid = ? ORDER BY seq").all(spaceUid) as Array<{ envelope: SQLiteBlob }>;
      for (const row of rows) {
        const existing = decodeStoredCanonical(
          EventEnvelopeSchema,
          row.envelope,
          "stored Bridge lifecycle EventEnvelope is invalid");
        if (
          existing.event.case === "board" &&
          existing.participantUid === participantUid &&
          existing.emittedAt !== undefined &&
          existing.emittedAt.seconds === BigInt(Math.floor(emittedAt.getTime() / 1_000)) &&
          existing.emittedAt.nanos === (emittedAt.getTime() % 1_000) * 1_000_000 &&
          bytesEqual(
            canonicalProtoBytes(BoardEventSchema, existing.event.value),
            eventBytes)
        ) {
          return { envelope: existing, appended: false as const };
        }
      }
      return {
        envelope: appendBoardEventInsideTransaction(this.#database, this.#boardEventMaxFrameBytes, 
          spaceUid,
          event,
          participantUid,
          emittedAt),
        appended: true as const,
      };
    });
    const result = transaction.immediate();
    if (result.appended) this.#publishBoardCommit(spaceUid, [result.envelope]);
    return result.envelope;
  }

  replayBoardPage(spaceUid: string, fromSequence: bigint, limit: number, throughSequence?: bigint): readonly EventEnvelope[] {
    return lg3ReplayBoardPage(this.#lg3Value(), spaceUid, fromSequence, limit, throughSequence);
  }

  replayAcceptedBoardSubscriptionPage(spaceUid: string, fromSequence: bigint, limit: number, throughSequence?: bigint): readonly EventEnvelope[] {
    return lg3ReplayAcceptedBoardSubscriptionPage(this.#lg3Value(), spaceUid, fromSequence, limit, throughSequence);
  }

  memoryStreamBoundary(spaceUid: string): DurableStreamBoundary {
    return lg3MemoryStreamBoundary(this.#lg3Value(), spaceUid);
  }

  replayMemoryPage(spaceUid: string, fromSequence: bigint, limit: number, throughSequence?: bigint): readonly EventEnvelope[] {
    return lg3ReplayMemoryPage(this.#lg3Value(), spaceUid, fromSequence, limit, throughSequence);
  }

  replayAcceptedMemorySubscriptionPage(spaceUid: string, fromSequence: bigint, limit: number, throughSequence?: bigint): readonly EventEnvelope[] {
    return lg3ReplayAcceptedMemorySubscriptionPage(this.#lg3Value(), spaceUid, fromSequence, limit, throughSequence);
  }

  createArtifactIdempotent(
    candidate: Artifact,
    idempotency: DurableIdempotencyKey): IdempotentArtifactCreationResult {
    validateArtifact(candidate);
    const transaction = this.#database.transaction(() => {
      const replay = artifactIdempotency(this.#database, 
        idempotency,
        CreateArtifactResponseSchema,
        (response) => requireMessage(response.artifact, "CreateArtifactResponse.artifact"));
      if (replay !== undefined) return { artifact: replay, replayed: true };
      requireMutableSpace(this.#database, candidate.spaceUid);
      requireParticipant(this.#database, candidate.spaceUid, candidate.createdByParticipantUid);
      if (readOptional(this.#database, "artifacts", "artifact_uid", candidate.artifactUid, ArtifactSchema)) {
        throw new DurableLedgerInvariantError(`artifact_uid already exists: ${candidate.artifactUid}`);
      }
      const artifact = clone(ArtifactSchema, candidate);
      insertEntity(this.#database, 
        "artifacts",
        "artifact_uid",
        artifact.artifactUid,
        artifact.spaceUid,
        ArtifactSchema,
        artifact);
      const envelope = appendMemoryEventInsideTransaction(this.#database, 
        artifact.spaceUid,
        create(MemoryEventSchema, {
          event: { case: "artifactCreated", value: clone(ArtifactSchema, artifact) },
        }),
        artifact.createdByParticipantUid,
        timestampDate(artifact.createdAt, "Artifact.created_at"));
      insertIdempotencyResult(this.#database, 
        idempotency,
        CreateArtifactResponseSchema.typeName,
        toBinary(CreateArtifactResponseSchema, create(CreateArtifactResponseSchema, { artifact })));
      return { artifact, envelope, replayed: false };
    });
    try {
      const result = transaction.immediate();
      if (result.envelope) this.#publishMemoryCommit(result.artifact.spaceUid, [result.envelope]);
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  getArtifact(artifactUid: string): DurableArtifactRecord {
    return lg3GetArtifact(this.#lg3Value(), artifactUid);
  }

  listArtifacts(spaceUid: string, query: DurableArtifactQuery = {}, asOfSequence?: bigint): DurableArtifactProjection {
    return lg3ListArtifacts(this.#lg3Value(), spaceUid, query, asOfSequence);
  }

  archiveArtifactIdempotent(
    artifactUid: string,
    actorParticipantUid: string,
    archivedAt: Date,
    idempotency: DurableIdempotencyKey): IdempotentArtifactArchiveResult {
    requireUID(artifactUid, "artifact_uid");
    requireUID(actorParticipantUid, "actor participant_uid");
    const transaction = this.#database.transaction(() => {
      const replay = artifactIdempotency(this.#database, 
        idempotency,
        ArchiveArtifactResponseSchema,
        (response) => requireMessage(response.artifact, "ArchiveArtifactResponse.artifact"));
      if (replay !== undefined) return { artifact: replay, replayed: true };
      const artifact = readRequired(this.#database, "artifacts", "artifact_uid", artifactUid, ArtifactSchema);
      requireMutableSpace(this.#database, artifact.spaceUid);
      requireParticipant(this.#database, artifact.spaceUid, actorParticipantUid);
      let envelope: EventEnvelope | undefined;
      if (artifact.archivedAt === undefined) {
        requireMutableSpace(this.#database, artifact.spaceUid);
        artifact.archivedAt = timestamp(archivedAt);
        updateEntity(this.#database, "artifacts", "artifact_uid", artifactUid, ArtifactSchema, artifact);
        envelope = appendMemoryEventInsideTransaction(this.#database, 
          artifact.spaceUid,
          create(MemoryEventSchema, {
            event: {
              case: "artifactArchived",
              value: create(ArtifactArchivedSchema, { artifactUid }),
            },
          }),
          actorParticipantUid,
          archivedAt);
      }
      insertIdempotencyResult(this.#database, 
        idempotency,
        ArchiveArtifactResponseSchema.typeName,
        toBinary(ArchiveArtifactResponseSchema, create(ArchiveArtifactResponseSchema, { artifact })));
      return { artifact, ...(envelope ? { envelope } : {}), replayed: false };
    });
    try {
      const result = transaction.immediate();
      if (result.envelope) this.#publishMemoryCommit(result.artifact.spaceUid, [result.envelope]);
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  artifactStoreUsage(spaceUid: string): bigint {
    return lg3ArtifactStoreUsage(this.#lg3Value(), spaceUid);
  }

  beginArtifactUploadIdempotent(input: DurableArtifactUpload, idempotency: DurableIdempotencyKey): IdempotentTransferResult {
    return lg3BeginArtifactUploadIdempotent(this.#lg3Value(), input, idempotency);
  }

  beginArtifactDownloadIdempotent(input: DurableArtifactDownload, idempotency: DurableIdempotencyKey): IdempotentTransferResult {
    return lg3BeginArtifactDownloadIdempotent(this.#lg3Value(), input, idempotency);
  }

  beginBundleImportUploadIdempotent(input: DurableBundleImportUpload, idempotency: DurableIdempotencyKey): IdempotentTransferResult {
    return lg3BeginBundleImportUploadIdempotent(this.#lg3Value(), input, idempotency);
  }

  beginBundleExportDownloadIdempotent(input: DurableBundleExportDownload, idempotency: DurableIdempotencyKey): IdempotentTransferResult {
    return lg3BeginBundleExportDownloadIdempotent(this.#lg3Value(), input, idempotency);
  }

  replayBundleExport(idempotency: DurableIdempotencyKey): Transfer | undefined {
    return lg3ReplayBundleExport(this.#lg3Value(), idempotency);
  }

  getTransfer(transferUid: string, principalUid: string, at: Date = this.#clock()): Transfer {
    return lg3GetTransfer(this.#lg3Value(), transferUid, principalUid, at);
  }

  transferDomain(transferUid: string, principalUid: string, at: Date = this.#clock()): DurableTransferDomainKind {
    return lg3TransferDomain(this.#lg3Value(), transferUid, principalUid, at);
  }

  preflightBundleImportCommit(transferUid: string, principalUid: string, at: Date, idempotency: DurableIdempotencyKey): DurableBundleImportCommitPreflight {
    return lg3PreflightBundleImportCommit(this.#lg3Value(), transferUid, principalUid, at, idempotency);
  }

  failBundleImportTransfer(transferUid: string, principalUid: string, reason: string, at: Date = this.#clock()): Transfer {
    return lg3FailBundleImportTransfer(this.#lg3Value(), transferUid, principalUid, reason, at);
  }

  sweepBundleStages(at: Date = this.#clock()): readonly string[] {
    return lg3SweepBundleStages(this.#lg3Value(), at);
  }

  sendTransferChunk(transferUid: string, principalUid: string, chunkIndex: bigint, data: Uint8Array, at: Date = this.#clock()): Transfer {
    return lg3SendTransferChunk(this.#lg3Value(), transferUid, principalUid, chunkIndex, data, at);
  }

  commitArtifactUploadIdempotent(
    transferUid: string,
    principalUid: string,
    actorParticipantUid: string,
    at: Date,
    limits: DurableArtifactLimits,
    idempotency: DurableIdempotencyKey): IdempotentTransferCommitResult {
    materializeTransferExpiry(this.#database, this.#bundleStaging, transferUid, principalUid, at);
    const transaction = this.#database.transaction(() => {
      const existing = idempotencyRow(this.#database, idempotency);
      if (existing !== null) {
        requireMatchingIdempotency(existing, idempotency, CommitTransferResponseSchema.typeName);
        const response = fromBinary(CommitTransferResponseSchema, existing.result);
        return {
          transfer: requireMessage(response.transfer, "CommitTransferResponse.transfer"),
          ...(response.createdVersion ? { createdVersion: response.createdVersion } : {}),
          replayed: true,
        };
      }
      const row = ownedTransfer(this.#database, this.#bundleStaging, transferUid, principalUid, at, false);
      const transfer = row.transfer;
      if (transfer.direction !== TransferDirection.UPLOAD || row.domainKind !== "artifact_upload") {
        throw new DurableLedgerInvariantError("Transfer is not an artifact upload");
      }
      if (transfer.state === TransferState.FAILED) {
        throw new DurableLedgerInvariantError("failed Transfer cannot be committed");
      }
      if (transfer.state === TransferState.COMPLETE) {
        const version = transferCreatedVersion(this.#database, transferUid);
        storeCommitResult(this.#database, idempotency, transfer, version);
        return { transfer, createdVersion: version, replayed: false };
      }
      if (transfer.committedChunkCount !== transfer.chunkCount) {
        throw new DurableLedgerInvariantError(
          `Transfer is incomplete at committed_chunk_count ${transfer.committedChunkCount}`);
      }
      const artifact = readRequired(this.#database, 
        "artifacts",
        "artifact_uid",
        requireText(row.artifactUid, "upload artifact_uid"),
        ArtifactSchema);
      requireMutableSpace(this.#database, artifact.spaceUid);
      requireParticipant(this.#database, artifact.spaceUid, actorParticipantUid);
      if (artifact.archivedAt !== undefined) throw new DurableLedgerInvariantError("Artifact is archived");
      const chunks = this.#database.query(
        "SELECT data FROM transfer_chunks WHERE transfer_uid = ? ORDER BY chunk_index").all(transferUid) as Array<{ data: SQLiteBlob }>;
      const bytes = concatenateBytes(chunks.map(({ data }) => data));
      const actualSha256 = new Uint8Array(createHash("sha256").update(bytes).digest());
      if (BigInt(bytes.byteLength) !== transfer.sizeBytes || !bytesEqual(actualSha256, transfer.contentSha256)) {
        failTransferInsideTransaction(this.#database, row, "integrity_violation");
        return {
          transfer: row.transfer,
          integrityFailure: {
            expectedSha256: new Uint8Array(transfer.contentSha256),
            actualSha256,
            expectedSizeBytes: transfer.sizeBytes,
            actualSizeBytes: BigInt(bytes.byteLength),
          },
          replayed: false,
        } as const;
      }
      this.#validateArtifactLimits(
        artifact.spaceUid,
        transfer.sizeBytes,
        limits,
        transfer.contentSha256);
      const nextVersion = artifact.latestVersion + 1;
      const version = create(ArtifactVersionSchema, {
        artifactUid: artifact.artifactUid,
        version: nextVersion,
        mediaType: requireText(row.mediaType, "upload media_type"),
        contentSha256: new Uint8Array(transfer.contentSha256),
        sizeBytes: transfer.sizeBytes,
        ...(row.turnUid === null ? {} : { turnUid: row.turnUid }),
        ...(row.dispatchUid === null ? {} : { dispatchUid: row.dispatchUid }),
        createdByParticipantUid: actorParticipantUid,
        createdAt: timestamp(at),
      });
      this.#database.query(
        "INSERT OR IGNORE INTO artifact_blobs(content_sha256, bytes) VALUES (?, ?)").run(version.contentSha256, bytes);
      this.#database.query(
        "INSERT INTO artifact_versions(artifact_uid, version, message, content_sha256, size_bytes, content_evicted) VALUES (?, ?, ?, ?, ?, 0)").run(
        artifact.artifactUid,
        version.version,
        toBinary(ArtifactVersionSchema, version),
        version.contentSha256,
        Number(version.sizeBytes));
      artifact.latestVersion = nextVersion;
      updateEntity(this.#database, "artifacts", "artifact_uid", artifact.artifactUid, ArtifactSchema, artifact);
      transfer.state = TransferState.COMPLETE;
      row.transfer = transfer;
      writeTransferRow(this.#database, row);
      this.#database.query(
        "INSERT INTO transfer_results(transfer_uid, artifact_uid, version) VALUES (?, ?, ?)").run(transferUid, artifact.artifactUid, version.version);
      const envelope = appendMemoryEventInsideTransaction(this.#database, 
        artifact.spaceUid,
        create(MemoryEventSchema, {
          event: { case: "artifactVersionAdded", value: clone(ArtifactVersionSchema, version) },
        }),
        actorParticipantUid,
        at);
      storeCommitResult(this.#database, idempotency, transfer, version);
      return { transfer, createdVersion: version, envelope, replayed: false };
    });
    try {
      const result = transaction.immediate();
      if ("integrityFailure" in result) {
        throw new DurableTransferIntegrityError(
          result.integrityFailure.expectedSha256,
          result.integrityFailure.actualSha256,
          result.integrityFailure.expectedSizeBytes,
          result.integrityFailure.actualSizeBytes);
      }
      if (result.envelope && result.createdVersion) {
        const artifact = readRequired(this.#database, 
          "artifacts",
          "artifact_uid",
          result.createdVersion.artifactUid,
          ArtifactSchema);
        this.#publishMemoryCommit(artifact.spaceUid, [result.envelope]);
      }
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  abortTransferIdempotent(transferUid: string, principalUid: string, at: Date, idempotency: DurableIdempotencyKey): IdempotentTransferResult {
    return lg3AbortTransferIdempotent(this.#lg3Value(), transferUid, principalUid, at, idempotency);
  }

  transferStreamBoundary(transferUid: string, principalUid: string, at: Date = this.#clock()): DurableStreamBoundary {
    return lg3TransferStreamBoundary(this.#lg3Value(), transferUid, principalUid, at);
  }

  replayTransferPage(transferUid: string, principalUid: string, fromSequence: bigint, limit: number, throughSequence?: bigint, at: Date = this.#clock()): readonly EventEnvelope[] {
    return lg3ReplayTransferPage(this.#lg3Value(), transferUid, principalUid, fromSequence, limit, throughSequence, at);
  }

  evictArtifactContent(
    artifactUid: string,
    versionNumber: number,
    at: Date = this.#clock()): DurableArtifactEvictionResult {
    const transaction = this.#database.transaction(() => {
      const artifact = readRequired(this.#database, "artifacts", "artifact_uid", artifactUid, ArtifactSchema);
      requireMutableSpace(this.#database, artifact.spaceUid);
      const version = artifactVersion(this.#database, artifactUid, versionNumber);
      if (version.contentEvicted) return { version };
      if (artifact.archivedAt === undefined && artifact.latestVersion === versionNumber) {
        throw new DurableLedgerInvariantError("latest version of a live Artifact cannot be evicted");
      }
      version.contentEvicted = true;
      this.#database.query(
        "UPDATE artifact_versions SET message = ?, content_evicted = 1 WHERE artifact_uid = ? AND version = ?").run(toBinary(ArtifactVersionSchema, version), artifactUid, versionNumber);
      deleteUnreferencedBlob(this.#database, version.contentSha256);
      const envelope = appendMemoryEventInsideTransaction(this.#database, 
        artifact.spaceUid,
        create(MemoryEventSchema, {
          event: {
            case: "artifactContentEvicted",
            value: create(ArtifactContentEvictedSchema, { artifactUid, version: versionNumber }),
          },
        }),
        undefined,
        at);
      return { version, envelope };
    });
    try {
      const result = transaction.immediate();
      if (result.envelope) {
        const artifact = readRequired(this.#database, "artifacts", "artifact_uid", artifactUid, ArtifactSchema);
        this.#publishMemoryCommit(artifact.spaceUid, [result.envelope]);
      }
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  writeMemoryEntryIdempotencyResult(idempotency: DurableIdempotencyKey): MessageShape<typeof WriteMemoryEntryResponseSchema> | undefined {
    return lg3WriteMemoryEntryIdempotencyResult(this.#lg3Value(), idempotency);
  }

  writeMemoryEntryIdempotent(
    candidate: MemoryEntry,
    idempotency: DurableIdempotencyKey,
    canSupersedeOthers = false): IdempotentMemoryWriteResult {
    validateMemoryEntry(candidate);
    const transaction = this.#database.transaction(() => {
      const existing = idempotencyRow(this.#database, idempotency);
      if (existing !== null) {
        if (!bytesEqual(existing.request, idempotency.requestBytes)) {
          throw new DurableLedgerInvariantError(
            "idempotency key was already used with a different request");
        }
        if (existing.result_type !== WriteMemoryEntryResponseSchema.typeName) {
          throw new DurableLedgerInvariantError(
            "stored WriteMemoryEntry idempotency result type is invalid");
        }
        const response = fromBinary(WriteMemoryEntryResponseSchema, existing.result);
        return {
          entry: requireMessage(response.entry, "WriteMemoryEntryResponse.entry"),
          replayed: true,
          committedEnvelopes: [] as readonly EventEnvelope[],
        } satisfies IdempotentMemoryWriteResult;
      }

      requireMutableSpace(this.#database, candidate.spaceUid);
      requireParticipant(this.#database, candidate.spaceUid, candidate.createdByParticipantUid);
      if (readOptional(this.#database, 
        "memory_entries",
        "memory_entry_uid",
        candidate.memoryEntryUid,
        MemoryEntrySchema) !== undefined) {
        throw new DurableLedgerInvariantError(
          `memory_entry_uid already exists: ${candidate.memoryEntryUid}`);
      }

      const entry = clone(MemoryEntrySchema, candidate);
      const createdAt = timestampDate(entry.createdAt, "MemoryEntry.created_at");
      const expiredEnvelopes = materializeExpiredMemoryInsideTransaction(this.#database, 
        entry.spaceUid,
        createdAt);
      const currentForKey = entry.key === undefined
        ? undefined
        : currentMemoryEntryForKey(this.#database, entry.spaceUid, entry.key);
      if (
        entry.supersedesMemoryEntryUid !== undefined &&
        currentForKey !== undefined &&
        currentForKey.memoryEntryUid !== entry.supersedesMemoryEntryUid
      ) {
        throw new DurableLedgerInvariantError(
          "memory entry key and explicit supersession name different predecessors");
      }
      if (entry.supersedesMemoryEntryUid === undefined && currentForKey !== undefined) {
        entry.supersedesMemoryEntryUid = currentForKey.memoryEntryUid;
      }
      if (entry.supersedesMemoryEntryUid !== undefined) {
        const predecessor = readRequired(this.#database, 
          "memory_entries",
          "memory_entry_uid",
          entry.supersedesMemoryEntryUid,
          MemoryEntrySchema);
        requireSpace(predecessor.spaceUid, entry.spaceUid, "superseded MemoryEntry");
        if (
          predecessor.archivedAt !== undefined ||
          predecessor.supersededByMemoryEntryUid !== undefined
        ) {
          throw new DurableLedgerInvariantError(
            "MemoryEntry predecessor is not current");
        }
        if (
          predecessor.createdByParticipantUid !== entry.createdByParticipantUid &&
          !canSupersedeOthers
        ) {
          throw new DurableLedgerInvariantError(
            "execute grant required to supersede another participant's MemoryEntry");
        }
        predecessor.supersededByMemoryEntryUid = entry.memoryEntryUid;
        updateEntity(this.#database, 
          "memory_entries",
          "memory_entry_uid",
          predecessor.memoryEntryUid,
          MemoryEntrySchema,
          predecessor);
      }
      insertEntity(this.#database, 
        "memory_entries",
        "memory_entry_uid",
        entry.memoryEntryUid,
        entry.spaceUid,
        MemoryEntrySchema,
        entry);
      const envelope = appendMemoryEventInsideTransaction(this.#database, 
        entry.spaceUid,
        create(MemoryEventSchema, {
          event: { case: "entryCreated", value: clone(MemoryEntrySchema, entry) },
        }),
        entry.createdByParticipantUid,
        createdAt);
      insertIdempotencyResult(this.#database, 
        idempotency,
        WriteMemoryEntryResponseSchema.typeName,
        toBinary(
          WriteMemoryEntryResponseSchema,
          create(WriteMemoryEntryResponseSchema, { entry }),
          { writeUnknownFields: false }));
      return {
        entry,
        envelope,
        replayed: false,
        committedEnvelopes: [...expiredEnvelopes, envelope] as readonly EventEnvelope[],
      } satisfies IdempotentMemoryWriteResult;
    });
    try {
      const result = transaction.immediate();
      this.#publishMemoryCommit(result.entry.spaceUid, result.committedEnvelopes);
      const { committedEnvelopes: _committedEnvelopes, ...publicResult } = result;
      return publicResult;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  findMemoryEntry(memoryEntryUid: string): MemoryEntry | undefined {
    return lg3FindMemoryEntry(this.#lg3Value(), memoryEntryUid);
  }

  getMemoryEntry(memoryEntryUid: string): MemoryEntry {
    const existing = this.findMemoryEntry(memoryEntryUid);
    if (existing === undefined) {
      throw new DurableLedgerInvariantError(
        `memory_entry_uid does not exist: ${memoryEntryUid}`);
    }
    this.materializeExpiredMemory(existing.spaceUid, this.#clock());
    return readRequired(this.#database, 
      "memory_entries",
      "memory_entry_uid",
      memoryEntryUid,
      MemoryEntrySchema);
  }

  findCurrentMemoryEntryByKey(spaceUid: string, key: string): MemoryEntry | undefined {
    return lg3FindCurrentMemoryEntryByKey(this.#lg3Value(), spaceUid, key);
  }

  memoryAt(spaceUid: string, sequence: bigint): DurableMemoryProjection {
    return lg3MemoryAt(this.#lg3Value(), spaceUid, sequence);
  }

  queryMemory(
    spaceUid: string,
    query: DurableMemoryQuery = {},
    asOfSequence?: bigint): DurableMemoryProjection {
    requireLiveSpace(this.#database, spaceUid);
    this.materializeExpiredMemory(spaceUid, this.#clock());
    const sequence = asOfSequence ?? memoryLastSequenceInsideTransaction(this.#database, spaceUid);
    const projection = this.memoryAt(spaceUid, sequence);
    const kinds = new Set(query.kinds ?? []);
    const tags = new Set(query.tags ?? []);
    const keys = new Set(query.keys ?? []);
    const entries = projection.entries.filter((entry) =>
      (kinds.size === 0 || kinds.has(entry.kind)) &&
      [...tags].every((tag) => entry.tags.includes(tag)) &&
      (keys.size === 0 || (entry.key !== undefined && keys.has(entry.key))) &&
      (query.includeSuperseded === true || entry.supersededByMemoryEntryUid === undefined) &&
      (query.includeArchived === true || entry.archivedAt === undefined) &&
      (query.createdAfterAt === undefined ||
        compareTimestamps(
          requireMessage(entry.createdAt, "MemoryEntry.created_at"),
          query.createdAfterAt) > 0) &&
      (query.createdBeforeAt === undefined ||
        compareTimestamps(
          requireMessage(entry.createdAt, "MemoryEntry.created_at"),
          query.createdBeforeAt) < 0)
    ).sort(compareMemoryRecency);
    return { entries, asOfSequence: sequence };
  }

  archiveMemoryEntryIdempotent(
    memoryEntryUid: string,
    actorParticipantUid: string,
    archivedAt: Date,
    idempotency: DurableIdempotencyKey): IdempotentMemoryArchiveResult {
    requireUID(memoryEntryUid, "memory_entry_uid");
    requireUID(actorParticipantUid, "actor participant_uid");
    const transaction = this.#database.transaction(() => {
      const existing = idempotencyRow(this.#database, idempotency);
      if (existing !== null) {
        if (!bytesEqual(existing.request, idempotency.requestBytes)) {
          throw new DurableLedgerInvariantError(
            "idempotency key was already used with a different request");
        }
        if (existing.result_type !== ArchiveMemoryEntryResponseSchema.typeName) {
          throw new DurableLedgerInvariantError(
            "stored ArchiveMemoryEntry idempotency result type is invalid");
        }
        const response = fromBinary(ArchiveMemoryEntryResponseSchema, existing.result);
        return {
          entry: requireMessage(response.entry, "ArchiveMemoryEntryResponse.entry"),
          replayed: true,
        } satisfies IdempotentMemoryArchiveResult;
      }
      const entry = readRequired(this.#database, 
        "memory_entries",
        "memory_entry_uid",
        memoryEntryUid,
        MemoryEntrySchema);
      requireLiveSpace(this.#database, entry.spaceUid);
      requireParticipant(this.#database, entry.spaceUid, actorParticipantUid);
      let envelope: EventEnvelope | undefined;
      if (entry.archivedAt === undefined) {
        requireMutableSpace(this.#database, entry.spaceUid);
        entry.archivedAt = timestamp(archivedAt);
        updateEntity(this.#database, 
          "memory_entries",
          "memory_entry_uid",
          entry.memoryEntryUid,
          MemoryEntrySchema,
          entry);
        envelope = appendMemoryEventInsideTransaction(this.#database, 
          entry.spaceUid,
          create(MemoryEventSchema, {
            event: {
              case: "entryArchived",
              value: create(MemoryEntryArchivedSchema, {
                memoryEntryUid,
                reason: MemoryEntryArchived_ArchiveReason.REQUESTED,
              }),
            },
          }),
          actorParticipantUid,
          archivedAt);
      }
      insertIdempotencyResult(this.#database, 
        idempotency,
        ArchiveMemoryEntryResponseSchema.typeName,
        toBinary(
          ArchiveMemoryEntryResponseSchema,
          create(ArchiveMemoryEntryResponseSchema, { entry }),
          { writeUnknownFields: false }));
      return { entry, ...(envelope === undefined ? {} : { envelope }), replayed: false };
    });
    try {
      const result = transaction.immediate();
      if (result.envelope !== undefined) {
        this.#publishMemoryCommit(result.entry.spaceUid, [result.envelope]);
      }
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  archiveMemoryEntryIdempotencyResult(idempotency: DurableIdempotencyKey): MessageShape<typeof ArchiveMemoryEntryResponseSchema> | undefined {
    return lg3ArchiveMemoryEntryIdempotencyResult(this.#lg3Value(), idempotency);
  }

  materializeExpiredMemory(
    spaceUid: string,
    at: Date = this.#clock()): readonly EventEnvelope[] {
    requireUID(spaceUid, "space_uid");
    const transaction = this.#database.transaction(() => {
      const space = requireLiveSpace(this.#database, spaceUid);
      if (space.status !== SpaceStatus.ACTIVE) return [];
      return materializeExpiredMemoryInsideTransaction(this.#database, spaceUid, at);
    });
    try {
      const envelopes = transaction.immediate();
      this.#publishMemoryCommit(spaceUid, envelopes);
      return envelopes;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  snapshot(spaceUid: string): DurableSpaceSnapshot {
    return lg3Snapshot(this.#lg3Value(), spaceUid);
  }

  /** Holds one immediate SQLite snapshot while a caller streams its immutable Bundle records. */
  withBundleExportSnapshot<T>(spaceUid: string, body: (snapshot: DurableBundleExportSnapshot) => T): T {
    return lg3WithBundleExportSnapshot(this.#lg3Value(), spaceUid, body);
  }

  /**
   * Atomically restores a verified Bundle and completes its upload Transfer/idempotency result.
   * Semantic insertion failures roll back to the savepoint while the durable FAILED state commits.
   */
  commitBundleImportIdempotent(
    transferUid: string,
    principalUid: string,
    at: Date,
    input: VerifiedBundleImportPlan,
    limits: DurableBundleImportLimits,
    idempotency: DurableIdempotencyKey): IdempotentTransferResult & DurableBundleImportResult {
    const { records, restoration, importedAt } = materializeVerifiedBundleImportPlanSources(input);
    timestampScalar(importedAt, "Bundle import timestamp");
    const spaceUid = records.space.spaceUid;
    let stageRef: string | null = null;
    const transaction = this.#database.transaction(() => {
      const existing = idempotencyRow(this.#database, idempotency);
      if (existing !== null) {
        requireMatchingIdempotency(existing, idempotency, CommitTransferResponseSchema.typeName);
        const response = fromBinary(CommitTransferResponseSchema, existing.result);
        return {
          replayed: true,
          transfer: requireMessage(response.transfer, "CommitTransferResponse.transfer"),
          space: clone(SpaceSchema, records.space),
          conversationEventCount: 0,
          memoryEventCount: 0,
          conversationEnvelopes: [] as EventEnvelope[],
          memoryEnvelopes: [] as EventEnvelope[],
          boardEnvelopes: [] as EventEnvelope[],
        };
      }
      const row = ownedTransfer(this.#database, this.#bundleStaging, transferUid, principalUid, at, false);
      if (row.domainKind !== "bundle_import" || row.transfer.direction !== TransferDirection.UPLOAD) {
        throw new DurableLedgerInvariantError("Transfer is not a Bundle import upload");
      }
      if (
        row.transfer.state !== TransferState.OPEN ||
        row.transfer.committedChunkCount !== row.transfer.chunkCount
      ) throw new DurableLedgerInvariantError("Bundle import Transfer is not complete and open");
      stageRef = requireText(row.stageRef, "Bundle import stage_ref");
      this.#database.exec("SAVEPOINT bundle_import_commit");
      try {
        const restored = this.#insertBundleImportInsideTransaction(records, restoration, limits);
        this.#database.exec("RELEASE SAVEPOINT bundle_import_commit");
        row.transfer.state = TransferState.COMPLETE;
        writeTransferRow(this.#database, row);
        insertIdempotencyResult(this.#database, 
          idempotency,
          CommitTransferResponseSchema.typeName,
          toBinary(
            CommitTransferResponseSchema,
            create(CommitTransferResponseSchema, { transfer: row.transfer })));
        return { ...restored, transfer: clone(TransferSchema, row.transfer), replayed: false };
      } catch (error) {
        this.#database.exec("ROLLBACK TO SAVEPOINT bundle_import_commit");
        this.#database.exec("RELEASE SAVEPOINT bundle_import_commit");
        failTransferInsideTransaction(this.#database, row, "bundle_import_rejected");
        return { failure: error, transfer: clone(TransferSchema, row.transfer) } as const;
      }
    });
    try {
      const result = transaction.immediate();
      if (stageRef !== null) requireBundleStaging(this.#bundleStaging).destroy(stageRef);
      if ("failure" in result) throw result.failure;
      if (result.conversationEventCount > 0) {
        this.#publishCommit(spaceUid, result.conversationEnvelopes);
      }
      if (result.memoryEventCount > 0) {
        this.#publishMemoryCommit(spaceUid, result.memoryEnvelopes);
      }
      this.#publishBoardCommit(spaceUid, result.boardEnvelopes);
      return result;
    } catch (error) {
      if (stageRef !== null) requireBundleStaging(this.#bundleStaging).destroy(stageRef);
      throw normalizeSQLiteError(error);
    }
  }

  /** Trusted sink for a signature-verified and canonically validated Bundle plan. */
  importBundleAtomically(
    input: VerifiedBundleImportPlan,
    limits: DurableBundleImportLimits): DurableBundleImportResult {
    const { records, restoration, importedAt } = materializeVerifiedBundleImportPlanSources(input);
    timestampScalar(importedAt, "Bundle import timestamp");
    const spaceUid = records.space.spaceUid;
    const transaction = this.#database.transaction(() =>
      this.#insertBundleImportInsideTransaction(records, restoration, limits)
    );
    try {
      const result = transaction.immediate();
      if (result.conversationEventCount > 0) {
        this.#publishCommit(spaceUid, result.conversationEnvelopes);
      }
      if (result.memoryEventCount > 0) {
        this.#publishMemoryCommit(spaceUid, result.memoryEnvelopes);
      }
      this.#publishBoardCommit(spaceUid, result.boardEnvelopes);
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  findSpace(spaceUid: string): Space | undefined {
    return lg3FindSpace(this.#lg3Value(), spaceUid);
  }

  listSpaces(): readonly Space[] {
    return lg3ListSpaces(this.#lg3Value());
  }

  findParticipant(participantUid: string): Participant | undefined {
    return lg3FindParticipant(this.#lg3Value(), participantUid);
  }

  participantInSpace(spaceUid: string, participantUid: string): Participant | undefined {
    return lg3ParticipantInSpace(this.#lg3Value(), spaceUid, participantUid);
  }

  listParticipants(spaceUid: string): readonly Participant[] {
    return lg3ListParticipants(this.#lg3Value(), spaceUid);
  }

  findThread(threadUid: string): Thread | undefined {
    return lg3FindThread(this.#lg3Value(), threadUid);
  }

  threadsAt(spaceUid: string, sequence: bigint): readonly Thread[] {
    return lg3ThreadsAt(this.#lg3Value(), spaceUid, sequence);
  }

  findDispatch(dispatchUid: string): Dispatch | undefined {
    return lg3FindDispatch(this.#lg3Value(), dispatchUid);
  }

  /**
   * Resolves one Dispatch target and its optional current execution lease from
   * one SQLite snapshot. A pristine queued target legitimately has no execution
   * row until a lease is issued.
   */
  findAgentTurnExecution(turnUid: string): DurableAgentTurnExecution | undefined {
    return lg3FindAgentTurnExecution(this.#lg3Value(), turnUid);
  }

  /**
   * Atomically cancels a pristine queued Dispatch target before any execution
   * lease exists. Lease issuance and this write serialize on SQLite's immediate
   * transaction, so a winning lease fails this shortcut closed.
   */
  cancelUnleasedQueuedAgentTurn(
    turnUid: string,
    actorParticipantUid: string,
    reasonRef: "turn_cancelled" | "dispatch_cancelled",
    at: Date = this.#clock()): DurableQueuedTurnCancellationResult {
    return cancelUnleasedQueuedAgentTurnImpl(this.#lg3Value(), this.#intelligenceTurnEffects(), turnUid, actorParticipantUid, reasonRef, at);
  }

  startIntelligenceAgentTurn(agentSession: AgentSession, turnUid: string, materializedContext: MaterializedExecutionContext, hostGeneration: bigint, at: Date = this.#clock()): DurableIntelligenceTurnStart { return startIntelligenceAgentTurn(this.#lg3Value(), this.#intelligenceTurnEffects(), agentSession, turnUid, materializedContext, hostGeneration, at); }
  completeIntelligenceAgentTurn(turnUid: string, hostGeneration: bigint, part: MessageShape<typeof ContentPartSchema>, reportedUsage: MessageShape<typeof TurnUsageSchema> | undefined, at: Date = this.#clock()): DurableIntelligenceTurnCompletion { return completeIntelligenceAgentTurn(this.#lg3Value(), this.#intelligenceTurnEffects(), turnUid, hostGeneration, part, reportedUsage, at); }
  failIntelligenceAgentTurn(turnUid: string, hostGeneration: bigint, error: ProtocolError, terminalStatus: TurnStatus.FAILED | TurnStatus.CANCELLED, at: Date = this.#clock()): DurableIntelligenceTurnCompletion { return failIntelligenceAgentTurn(this.#lg3Value(), this.#intelligenceTurnEffects(), turnUid, hostGeneration, error, terminalStatus, at); }
  failStaleIntelligenceAgentTurnsOnRestart(hostGeneration: bigint, at: Date = this.#clock()): IntelligenceTurnRestartReconciliation { return failStaleIntelligenceAgentTurnsOnRestart(this.#lg3Value(), this.#intelligenceTurnEffects(), hostGeneration, at); }
  setIntelligenceAccountingCapSiblingDelivery(delivery: IntelligenceTurnEffects["deliverAccountingCapSiblingSuspension"]): void { this.#k.setIntelligenceAccountingCapSiblingDelivery(delivery); }
  #intelligenceTurnEffects(): IntelligenceTurnEffects { return this.#k.intelligenceTurnEffects(); }
  /**
   * Atomically withdraws a BLOCKED budget Ask and rejects every pristine target.
   * No execution lease or provider effect may exist for this path.
   */
  cancelBlockedDispatch(
    dispatchUid: string,
    actorParticipantUid: string,
    at: Date = this.#clock()): DurableBlockedDispatchCancellationResult {
    requireUID(dispatchUid, "dispatch_uid");
    requireUID(actorParticipantUid, "participant_uid");
    const resolvedAt = timestamp(at);
    const transaction = this.#database.transaction(() => {
      const dispatch = readRequired(this.#database, 
        "dispatches",
        "dispatch_uid",
        dispatchUid,
        DispatchSchema);
      if (
        dispatch.status !== DispatchStatus.BLOCKED ||
        dispatch.askUid === undefined ||
        dispatch.completedAt !== undefined
      ) {
        throw new DurableLedgerInvariantError(
          "blocked Dispatch cancellation requires a live budget Ask");
      }
      requireMutableSpace(this.#database, dispatch.spaceUid);
      requireParticipant(this.#database, dispatch.spaceUid, actorParticipantUid);
      const ask = readRequired(this.#database, "asks", "ask_uid", dispatch.askUid, AskSchema);
      if (
        ask.spaceUid !== dispatch.spaceUid ||
        ask.threadUid !== dispatch.threadUid ||
        ask.dispatchUid !== dispatch.dispatchUid ||
        ask.state !== AskState.PENDING
      ) {
        throw new DurableLedgerInvariantError(
          "blocked Dispatch cancellation lost its pending Ask binding");
      }
      const ordered = [...dispatch.targets].sort((left, right) =>
        compareUtf8(left.participantUid, right.participantUid)
      );
      if (ordered.length === 0) {
        throw new DurableLedgerInvariantError(
          "blocked Dispatch cancellation requires at least one target");
      }
      for (const target of ordered) {
        const turn = readRequired(this.#database, "turns", "turn_uid", target.turnUid, TurnSchema);
        const execution = this.#database.query(
          "SELECT current_execution_lease_uid FROM agent_turn_executions WHERE turn_uid = ?").get(target.turnUid);
        if (
          turn.spaceUid !== dispatch.spaceUid ||
          turn.threadUid !== dispatch.threadUid ||
          turn.dispatchUid !== dispatch.dispatchUid ||
          turn.participantUid !== target.participantUid ||
          turn.status !== TurnStatus.QUEUED ||
          target.turnStatus !== TurnStatus.QUEUED ||
          turn.parts.length !== 0 ||
          turn.providerRef !== undefined ||
          turn.modelRef !== undefined ||
          turn.usage !== undefined ||
          turn.error !== undefined ||
          turn.guardrail !== undefined ||
          turn.startedAt !== undefined ||
          turn.completedAt !== undefined ||
          turn.durationMs !== undefined ||
          execution !== null
        ) {
          throw new DurableLedgerInvariantError(
            "blocked Dispatch cancellation requires pristine unleased targets");
        }
      }

      const envelopes: EventEnvelope[] = [];
      envelopes.push(appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, dispatch.spaceUid, {
        participantUid: actorParticipantUid,
        emittedAt: at,
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "askResolved",
            value: create(AskResolvedEventSchema, {
              askUid: ask.askUid,
              state: AskState.CANCELLED,
              resolution: create(AskResolutionSchema, {
                outcome: {
                  case: "cancellation",
                  value: create(AskCancellationSchema, {
                    reason: "dispatch_cancelled",
                  }),
                },
                resolvedAt,
              }),
            }),
          },
        }),
      }));

      let targets = dispatch.targets.map((target) =>
        create(DispatchTargetSchema, target)
      );
      for (const target of ordered) {
        targets = targets.map((candidate) =>
          create(DispatchTargetSchema, {
            ...candidate,
            turnStatus: candidate.turnUid === target.turnUid
              ? TurnStatus.REJECTED
              : candidate.turnStatus,
          })
        );
        const status = aggregateDispatchStatus(
          targets.map((candidate) => candidate.turnStatus));
        envelopes.push(appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, dispatch.spaceUid, {
          participantUid: actorParticipantUid,
          emittedAt: at,
          event: create(SpaceLedgerEventSchema, {
            event: {
              case: "turnRejected",
              value: create(TurnRejectedSchema, {
                turnUid: target.turnUid,
                error: create(ErrorSchema, {
                  code: ErrorCode.CANCELLED,
                  message: "Dispatch cancelled while blocked on budget approval",
                  retryable: false,
                }),
                completedAt: resolvedAt,
                dispatchStatusChanged: create(DispatchStatusChangedSchema, {
                  dispatchUid: dispatch.dispatchUid,
                  status,
                  targets,
                  ...(terminalDispatch(status) ? { completedAt: resolvedAt } : {}),
                }),
              }),
            },
          }),
        }));
      }
      validateDispatchAggregates(this.#database, dispatch.spaceUid);
      return {
        dispatch: readRequired(this.#database, 
          "dispatches",
          "dispatch_uid",
          dispatch.dispatchUid,
          DispatchSchema),
        envelopes,
      };
    });
    try {
      const result = transaction.immediate();
      this.#publishCommit(result.dispatch.spaceUid, result.envelopes);
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  findAskAuthorizationSpaceUid(askUid: string): string | undefined {
    return lg3FindAskAuthorizationSpaceUid(this.#lg3Value(), askUid);
  }

  findAsk(askUid: string): Ask | undefined {
    return lg3FindAsk(this.#lg3Value(), askUid);
  }

  listAsksAt(query: DurableAskPageQuery): readonly Ask[] {
    return lg3ListAsksAt(this.#lg3Value(), query);
  }

  replayGrantAskAnswerIdempotent(request: AnswerAskRequest, principalUid: string): DurableGrantAskAnswerResult | undefined {
    return lg3ReplayGrantAskAnswerIdempotent(this.#lg3Value(), request, principalUid);
  }

  prepareGrantAskAnswerIdempotent(
    request: AnswerAskRequest,
    actor: DurableWorkActor,
    at: Date = this.trustedNow()): DurableGrantAskAnswerPreparation {
    requireTypedUID(request.askUid, "ask", "ask_uid");
    requireUID(actor.principalUid, "principal_uid");
    requireUID(actor.participantUid, "answering participant_uid");
    if (actor.clientUid !== undefined) {
      requireTypedUID(actor.clientUid, "clt", "answering client_uid");
    }
    requireUID(request.idempotencyKey, "idempotency_key");
    const requestSha256 = sha256(
      canonicalProtoBytes(AnswerAskRequestSchema, request));
    const transaction = this.#database.transaction(() =>
      this.#prepareGrantAskAnswerInsideTransaction(
        request,
        requestSha256,
        actor,
        at)
    );
    try {
      return transaction.deferred();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  answerGrantAskIdempotent(
    request: AnswerAskRequest,
    candidateGrantUid: string | undefined,
    principalUid: string,
    answeringParticipantUid: string,
    answeringClientUid: string | undefined,
    verifiedApproval: VerifiedGrantApprovalReceipt | undefined,
    at: Date = this.trustedNow()): DurableGrantAskAnswerResult {
    requireTypedUID(request.askUid, "ask", "ask_uid");
    requireUID(principalUid, "principal_uid");
    requireUID(answeringParticipantUid, "answering participant_uid");
    if (answeringClientUid !== undefined) {
      requireTypedUID(answeringClientUid, "clt", "answering client_uid");
    }
    requireUID(request.idempotencyKey, "idempotency_key");
    const requestBytes = canonicalProtoBytes(AnswerAskRequestSchema, request);
    const requestSha256 = sha256(requestBytes);
    const expiryDeferredCommits: Array<{
      readonly spaceUid: string;
      readonly envelope: EventEnvelope;
      readonly attentionSequence?: bigint;
    }> = [];
    const transaction = this.#database.transaction(() => {
      const preparation = this.#prepareGrantAskAnswerInsideTransaction(
        request,
        requestSha256,
        {
          principalUid,
          participantUid: answeringParticipantUid,
          ...(answeringClientUid === undefined
            ? {}
            : { clientUid: answeringClientUid }),
        },
        at);
      if (preparation.case === "replayed") {
        return {
          kind: "success" as const,
          response: preparation.result.response,
          envelopes: [] as EventEnvelope[],
          grantAuditEnvelopes: [] as EventEnvelope[],
          replayed: true,
          attentionSequence: undefined,
        };
      }
      let ask = readRequired(this.#database, "asks", "ask_uid", request.askUid, AskSchema);
      if (preparation.case === "terminal") {
        if (
          ask.state === AskState.PENDING &&
          ask.expiresAt !== undefined &&
          compareTimestamps(ask.expiresAt, timestamp(at)) <= 0
        ) {
          const expired = this.#resolveGrantPromptInsideTransaction({
            ask,
            outcome: "expired",
            at,
          });
          return {
            kind: "alreadyResolved" as const,
            ask: expired.ask,
            envelopes: expired.envelopes,
            grantAuditEnvelopes: expired.grantAuditEnvelopes,
            attentionSequence: expired.attentionSequence,
          };
        }
        return {
          kind: "alreadyResolved" as const,
          ask: clone(AskSchema, ask),
          envelopes: [] as EventEnvelope[],
          grantAuditEnvelopes: [] as EventEnvelope[],
          attentionSequence: undefined,
        };
      }
      const {
        approval,
        selectedOptionKey: outcome,
        effectiveValidForMs,
        requiresUserPresence,
        hostUid,
      } = preparation;
      if (
        requiresUserPresence
          ? verifiedApproval === undefined
          : verifiedApproval !== undefined
      ) {
        throw new DurableLedgerInvariantError(
          "Grant AnswerAsk user-presence evidence is invalid");
      }
      const subjectSha256 = grantApprovalSubjectSha256(
        approval,
        outcome,
        effectiveValidForMs);
      if (
        verifiedApproval !== undefined &&
        (
          verifiedApproval.hostUid !== hostUid ||
          verifiedApproval.clientUid !== answeringClientUid ||
          verifiedApproval.principalUid !== principalUid ||
          verifiedApproval.askUid !== ask.askUid ||
          verifiedApproval.selectedOptionKey !== outcome ||
          verifiedApproval.effectiveValidForMs !== effectiveValidForMs ||
          !bytesEqual(
            verifiedApproval.subjectDigestSha256,
            subjectSha256) ||
          verifiedApproval.approvalDigestSha256.byteLength !== 32 ||
          verifiedApproval.securityRevisionSha256.byteLength !== 32 ||
          verifiedApproval.authorizationMethodRef.trim().length === 0
        )
      ) {
        throw new DurableLedgerInvariantError(
          "verified Grant approval does not match the pending Ask");
      }
      if (preparation.requiresCandidateGrantUid) {
        if (candidateGrantUid === undefined) {
          throw new DurableLedgerInvariantError(
            "persistent Grant answer requires a candidate grant_uid");
        }
        requireTypedUID(candidateGrantUid, "grt", "candidate grant_uid");
      }
      const resolved = this.#resolveGrantPromptInsideTransaction({
        ask,
        outcome,
        at,
        request,
        requestSha256,
        principalUid,
        answeringParticipantUid,
        ...(answeringClientUid === undefined
          ? {}
          : { answeringClientUid }),
        ...(candidateGrantUid === undefined ? {} : { candidateGrantUid }),
        ...(effectiveValidForMs === undefined
          ? {}
          : { effectiveValidForMs }),
        ...(verifiedApproval === undefined
          ? {}
          : {
            verifiedApproval,
            authorizationSubjectSha256: subjectSha256,
          }),
        expiryDeferredCommits,
      });
      ask = resolved.ask;
      return {
        kind: "success" as const,
        response: resolved.response!,
        envelopes: resolved.envelopes,
        grantAuditEnvelopes: resolved.grantAuditEnvelopes,
        replayed: false,
        attentionSequence: resolved.attentionSequence,
        ...(resolved.grantExpiry === undefined
          ? {}
          : { grantExpiry: resolved.grantExpiry }),
      };
    });
    try {
      const result = transaction.immediate();
      this.#publishGrantAuditCommit(result.grantAuditEnvelopes);
      for (const commit of expiryDeferredCommits) {
        this.#publishCommit(commit.spaceUid, [commit.envelope]);
      }
      for (const commit of expiryDeferredCommits) {
        if (commit.attentionSequence !== undefined) {
          this.#publishAttentionChange(commit.attentionSequence);
        }
      }
      if (result.envelopes.length > 0) {
        const spaceUid = result.kind === "success"
          ? result.response.ask!.spaceUid
          : result.ask.spaceUid;
        this.#publishCommit(spaceUid, result.envelopes);
      }
      if (result.attentionSequence !== undefined) {
        this.#publishAttentionChange(result.attentionSequence);
      }
      if (result.kind === "alreadyResolved") {
        throw new DurableAskAlreadyResolvedError(result.ask);
      }
      return result;
    } catch (error) {
      expiryDeferredCommits.length = 0;
      throw normalizeSQLiteError(error);
    }
  }

  #prepareGrantAskAnswerInsideTransaction(
    request: AnswerAskRequest,
    requestSha256: Uint8Array,
    actor: DurableWorkActor,
    at: Date): DurableGrantAskAnswerPreparation {
    const replay = grantAskAnswerReplayInsideTransaction(this.#database, 
      request,
      actor.principalUid,
      requestSha256);
    if (replay !== undefined) {
      return { case: "replayed", result: replay };
    }
    if (
      this.#database.query(
        `SELECT 1 FROM agent_turn_ask_resolution_sources
         WHERE source_kind = ? AND source_principal_uid = ?
           AND source_method = ? AND source_idempotency_key = ?`).get(
        AGENT_TURN_ASK_SOURCE_PUBLIC_ANSWER,
        actor.principalUid,
        AnswerAskRequestSchema.typeName,
        request.idempotencyKey) !== null
    ) {
      throw new DurableLedgerInvariantError(
        "AnswerAsk idempotency key conflicts with a different request");
    }
    const ask = readRequired(this.#database, "asks", "ask_uid", request.askUid, AskSchema);
    if (
      ask.state !== AskState.PENDING ||
      (
        ask.expiresAt !== undefined &&
        compareTimestamps(ask.expiresAt, timestamp(at)) <= 0
      )
    ) {
      return { case: "terminal" };
    }
    const answerer = requireParticipant(this.#database, 
      ask.spaceUid,
      actor.participantUid);
    if (
      answerer.kind !== ParticipantKind.HUMAN ||
      answerer.deactivatedAt !== undefined ||
      answerer.principalUid !== actor.principalUid ||
      answerer.participantUid === ask.askingParticipantUid
    ) {
      throw new DurableLedgerInvariantError(
        "Ask cannot be answered by this participant");
    }
    const approval = ask.detail.case === "approval" &&
        ask.detail.value.approval.case === "grant"
      ? ask.detail.value.approval.value
      : undefined;
    if (
      ask.kind !== AskKind.APPROVAL ||
      ask.commitMode !== AnswerCommitMode.FORK_RESUME ||
      ask.expiryBehavior !== AskExpiryBehavior.FAIL ||
      approval === undefined ||
      approval.context === undefined ||
      request.selectedOptionKey === undefined ||
      !isDurableGrantPromptChoice(request.selectedOptionKey) ||
      request.text !== undefined ||
      ask.allowsFreeText ||
      ask.options.length !== workGrantPromptOptions().length ||
      ask.options.some((option, index) =>
        !equals(AskOptionSchema, option, workGrantPromptOptions()[index]!)
      )
    ) {
      throw new DurableLedgerInvariantError(
        "Grant AnswerAsk payload is invalid");
    }
    const outcome = request.selectedOptionKey;
    const policy = this.#grantPromptPolicy?.capabilities.find((entry) =>
      entry.capability === approval.context!.capability
    );
    if (policy === undefined) {
      throw new DurableLedgerInvariantError(
        "Grant AnswerAsk lacks pinned prompt policy");
    }
    const detail = request.detail.case === "grant"
      ? request.detail.value
      : undefined;
    if (
      request.detail.case !== undefined &&
      request.detail.case !== "grant"
    ) {
      throw new DurableLedgerInvariantError(
        "Grant AnswerAsk detail is invalid");
    }
    let effectiveValidForMs: number | undefined;
    if (outcome === "allow_time_window") {
      const requested = detail?.validForMs;
      effectiveValidForMs = requested === undefined
        ? policy.defaultValidForMs
        : Number(requested);
      if (
        !Number.isSafeInteger(effectiveValidForMs) ||
        effectiveValidForMs <= 0 ||
        effectiveValidForMs > policy.maximumValidForMs
      ) {
        throw new DurableLedgerInvariantError(
          "Grant AnswerAsk duration is invalid");
      }
    } else if (detail?.validForMs !== undefined) {
      throw new DurableLedgerInvariantError(
        "Grant AnswerAsk duration is only valid for allow_time_window");
    }
    const requiresUserPresence =
      policy.userPresenceRequiredLevelsByChoice[outcome]?.includes(
        approval.context.level) ?? false;
    const assertion = detail?.userPresenceAssertion;
    if (
      requiresUserPresence
        ? assertion === undefined || actor.clientUid === undefined
        : assertion !== undefined
    ) {
      throw new DurableLedgerInvariantError(
        "Grant AnswerAsk user-presence evidence is invalid");
    }
    const hostUid =
      this.#requireCurrentPrincipalAuthorizationHeadInsideTransaction().hostUid;
    const requiresCandidateGrantUid =
      outcome === "allow_time_window" ||
      outcome === "allow_always" ||
      outcome === "deny_always";
    return {
      case: "pending",
      approval: clone(GrantApprovalSchema, approval),
      selectedOptionKey: outcome,
      ...(effectiveValidForMs === undefined
        ? {}
        : { effectiveValidForMs }),
      requiresUserPresence,
      ...(assertion === undefined
        ? {}
        : {
          userPresenceAssertion: clone(
            UserPresenceAssertionSchema,
            assertion),
        }),
      hostUid,
      requiresCandidateGrantUid,
    };
  }

  materializeExpiredGrantPrompts(
    at: Date = this.trustedNow()): {
    readonly envelopes: readonly EventEnvelope[];
    readonly grantAuditEnvelopes: readonly EventEnvelope[];
  } {
    const transaction = this.#database.transaction(() => {
      return this.#materializeExpiredGrantPromptsInsideTransaction(at);
    });
    try {
      const result = transaction.immediate();
      const envelopesBySpace = new Map<string, EventEnvelope[]>();
      for (const envelope of result.envelopes) {
        const spaceUid = envelope.stream!.scopeUid;
        const current = envelopesBySpace.get(spaceUid) ?? [];
        current.push(envelope);
        envelopesBySpace.set(spaceUid, current);
      }
      for (const [spaceUid, envelopes] of envelopesBySpace) {
        this.#publishCommit(spaceUid, envelopes);
      }
      if (result.attentionSequence !== undefined) {
        this.#publishAttentionChange(result.attentionSequence);
      }
      this.#publishGrantAuditCommit(result.grantAuditEnvelopes);
      return {
        envelopes: result.envelopes,
        grantAuditEnvelopes: result.grantAuditEnvelopes,
      };
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  #materializeExpiredGrantPromptsInsideTransaction(at: Date): {
    readonly envelopes: readonly EventEnvelope[];
    readonly grantAuditEnvelopes: readonly EventEnvelope[];
    readonly attentionSequence?: bigint;
  } {
    const envelopes: EventEnvelope[] = [];
    const grantAuditEnvelopes: EventEnvelope[] = [];
    const atTimestamp = timestamp(at);
    const rows = this.#database.query(
      `SELECT prompt.ask_uid
       FROM grant_prompt_asks AS prompt
       JOIN ask_expiry_schedule AS schedule
         ON schedule.ask_uid = prompt.ask_uid
       WHERE prompt.resolved_space_seq IS NULL
         AND schedule.resolved_seq IS NULL
         AND (
           schedule.expires_seconds < ? OR
           (schedule.expires_seconds = ? AND schedule.expires_nanos <= ?)
         )
       ORDER BY schedule.expires_seconds, schedule.expires_nanos,
                prompt.ask_uid`).all(
      Number(atTimestamp.seconds),
      Number(atTimestamp.seconds),
      atTimestamp.nanos) as Array<{ ask_uid: string }>;
    let attentionSequence: bigint | undefined;
    for (const row of rows) {
      const resolved = this.#resolveGrantPromptInsideTransaction({
        ask: readRequired(this.#database, "asks", "ask_uid", row.ask_uid, AskSchema),
        outcome: "expired",
        at,
      });
      envelopes.push(...resolved.envelopes);
      grantAuditEnvelopes.push(...resolved.grantAuditEnvelopes);
      attentionSequence = resolved.attentionSequence;
    }
    return {
      envelopes,
      grantAuditEnvelopes,
      ...(attentionSequence === undefined ? {} : { attentionSequence }),
    };
  }

  #resolveGrantPromptInsideTransaction(input: {
    readonly ask: Ask;
    readonly outcome: DurableGrantPromptChoice | "expired";
    readonly at: Date;
    readonly request?: AnswerAskRequest;
    readonly requestSha256?: Uint8Array;
    readonly principalUid?: string;
    readonly answeringParticipantUid?: string;
    readonly answeringClientUid?: string;
    readonly candidateGrantUid?: string;
    readonly effectiveValidForMs?: number;
    readonly verifiedApproval?: VerifiedGrantApprovalReceipt;
    readonly authorizationSubjectSha256?: Uint8Array;
    readonly expiryDeferredCommits?: Array<{
      readonly spaceUid: string;
      readonly envelope: EventEnvelope;
      readonly attentionSequence?: bigint;
    }>;
  }): {
    readonly ask: Ask;
    readonly response?: AnswerAskResponse;
    readonly envelopes: readonly EventEnvelope[];
    readonly grantAuditEnvelopes: readonly EventEnvelope[];
    readonly attentionSequence: bigint;
    readonly grantExpiry?: DurableGrantExpiryResult;
  } {
    const prompt = this.#database.query(
      `SELECT identity_sha256, context, context_sha256,
              initial_evaluation_audit_seq, resolved_space_seq,
              resolved_grant_audit_seq
       FROM grant_prompt_asks WHERE ask_uid = ?`).get(input.ask.askUid) as {
      identity_sha256: SQLiteBlob;
      context: SQLiteBlob;
      context_sha256: SQLiteBlob;
      initial_evaluation_audit_seq: SQLiteBlob;
      resolved_space_seq: SQLiteBlob | null;
      resolved_grant_audit_seq: SQLiteBlob | null;
    } | null;
    const creator = this.#database.query(
      `SELECT action.owner_principal_uid, action.method,
              action.idempotency_key, action.action_sha256,
              evaluation.evaluation_index, evaluation.subject_kind,
              evaluation.context_sha256, evaluation.evaluation_sha256,
              evaluation.principal_authorization_host_uid
       FROM grant_prompt_asks AS prompt
       JOIN work_start_prompt_evaluations AS evaluation
         ON evaluation.evaluation_audit_seq =
            prompt.initial_evaluation_audit_seq
       JOIN work_start_prompt_actions AS action
         ON action.owner_principal_uid = evaluation.owner_principal_uid
        AND action.method = evaluation.method
        AND action.idempotency_key = evaluation.idempotency_key
       WHERE prompt.ask_uid = ?`).get(input.ask.askUid) as {
      owner_principal_uid: string;
      method: string;
      idempotency_key: string;
      action_sha256: SQLiteBlob;
      evaluation_index: number;
      subject_kind: number;
      context_sha256: SQLiteBlob;
      evaluation_sha256: SQLiteBlob;
      principal_authorization_host_uid: string;
    } | null;
    const approval = input.ask.detail.case === "approval" &&
        input.ask.detail.value.approval.case === "grant"
      ? input.ask.detail.value.approval.value
      : undefined;
    if (
      prompt === null ||
      creator === null ||
      approval?.context === undefined ||
      input.ask.state !== AskState.PENDING ||
      prompt.resolved_space_seq !== null ||
      prompt.resolved_grant_audit_seq !== null ||
      !bytesEqual(creator.context_sha256, prompt.context_sha256)
    ) {
      throw new DurableLedgerInvariantError(
        "Grant prompt lost its pending action binding");
    }
    const answered = input.outcome !== "expired";
    if (
      answered !==
        (
          input.request !== undefined &&
          input.requestSha256 !== undefined &&
          input.principalUid !== undefined &&
          input.answeringParticipantUid !== undefined
        )
    ) {
      throw new DurableLedgerInvariantError(
        "Grant prompt terminal attribution is incomplete");
    }
    const resolvedAt = timestamp(input.at);
    const persistent =
      input.outcome === "allow_time_window" ||
      input.outcome === "allow_always" ||
      input.outcome === "deny_always";
    const grantAuditEnvelopes: EventEnvelope[] = [];
    let grantExpiry: DurableGrantExpiryResult | undefined;
    let grant: Grant | undefined;
    let grantAuditSeq: bigint | undefined;
    if (persistent) {
      if (
        input.candidateGrantUid === undefined ||
        this.#grantEvaluatorAuthority === undefined
      ) {
        throw new DurableLedgerInvariantError(
          "persistent Grant answer lacks mutation authority");
      }
      const head =
        this.#requireCurrentPrincipalAuthorizationHeadInsideTransaction();
      if (input.expiryDeferredCommits === undefined) {
        throw new DurableLedgerInvariantError(
          "persistent Grant answer lacks expiry delivery collector");
      }
      grantExpiry =
        this.#materializeExpiredGrantAuthorityInsideTransaction(
          head.hostUid,
          timestamp(new Date(input.at.getTime() + 1_000)),
          input.at,
          input.expiryDeferredCommits);
      grantAuditEnvelopes.push(
        ...grantExpiry.grantAuditEnvelopes);
      const expiresAt = input.outcome === "allow_time_window"
        ? timestamp(new Date(
          input.at.getTime() + input.effectiveValidForMs!))
        : undefined;
      if (
        input.outcome === "allow_time_window" &&
        (
          input.effectiveValidForMs === undefined ||
          !Number.isSafeInteger(input.at.getTime() + input.effectiveValidForMs)
        )
      ) {
        throw new DurableLedgerInvariantError(
          "Grant answer expiry is outside trusted time range");
      }
      const context = approval.context;
      const normalized = create(CreateGrantRequestSchema, {
        principalUid: context.principalUid,
        ...(context.participantUid === undefined
          ? {}
          : { participantUid: context.participantUid }),
        capability: context.capability,
        level: context.level,
        decision: input.outcome === "deny_always"
          ? GrantDecision.DENY
          : GrantDecision.ALLOW,
        scope: grantScopeForEvaluationContext(context),
        ...(expiresAt === undefined ? {} : { expiresAt }),
        reason: `Grant prompt ${input.ask.askUid}`,
        idempotencyKey: input.request!.idempotencyKey,
      });
      const mutation = upsertGrantInsideTransaction(this.#database, this.#grantAuditEventMaxFrameBytes, {
        normalized,
        candidateGrantUid: input.candidateGrantUid,
        actor: {
          principalUid: input.principalUid!,
          participantUid: input.answeringParticipantUid!,
          ...(input.answeringClientUid === undefined
            ? {}
            : { clientUid: input.answeringClientUid }),
        },
        at: input.at,
        head,
        authority: this.#grantEvaluatorAuthority,
      });
      grant = mutation.grant;
      grantAuditSeq = mutation.auditEnvelope.seq;
      grantAuditEnvelopes.push(mutation.auditEnvelope);
    }
    const askResolution = create(AskResolutionSchema, {
      outcome: answered
        ? {
          case: "answer",
          value: create(AskAnswerSchema, {
            selectedOptionKey: input.outcome,
            answeringParticipantUid: input.answeringParticipantUid!,
            ...(input.answeringClientUid === undefined
              ? {}
              : { answeringClientUid: input.answeringClientUid }),
            committedMode: AnswerCommitMode.FORK_RESUME,
          }),
        }
        : {
          case: "expiry",
          value: create(AskExpirySchema, { reason: "timeout" }),
        },
      resolvedAt,
    });
    const askEnvelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, input.ask.spaceUid, {
      ...(input.answeringParticipantUid === undefined
        ? {}
        : { participantUid: input.answeringParticipantUid }),
      emittedAt: input.at,
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "askResolved",
          value: create(AskResolvedEventSchema, {
            askUid: input.ask.askUid,
            state: answered ? AskState.ANSWERED : AskState.EXPIRED,
            resolution: askResolution,
          }),
        },
      }),
    });
    const promptAudit = appendGrantAuditInsideTransaction(this.#database, this.#grantAuditEventMaxFrameBytes, 
      creator.principal_authorization_host_uid,
      create(GrantAuditEventSchema, {
        kind: {
          case: "promptResolved",
          value: create(PromptResolvedSchema, {
            askUid: input.ask.askUid,
            outcomeRef: input.outcome,
            ...(grant === undefined ? {} : { grantUid: grant.grantUid }),
            ...(input.verifiedApproval === undefined
              ? {}
              : {
                authorizationMethodRef:
                  input.verifiedApproval.authorizationMethodRef,
                authorizationAssertionSha256:
                  input.verifiedApproval.approvalDigestSha256,
              }),
          }),
        },
      }),
      input.principalUid,
      input.answeringParticipantUid,
      input.at);
    grantAuditEnvelopes.push(promptAudit);
    const resolved = this.#database.query(
      `UPDATE grant_prompt_asks
       SET resolved_space_seq = ?, resolved_grant_audit_seq = ?
       WHERE ask_uid = ? AND resolved_space_seq IS NULL
         AND resolved_grant_audit_seq IS NULL`).run(
      encodeSequence(askEnvelope.seq),
      encodeSequence(promptAudit.seq),
      input.ask.askUid);
    if (resolved.changes !== 1) {
      throw new DurableLedgerInvariantError(
        "Grant prompt resolution CAS lost");
    }
    const ask = readRequired(this.#database, 
      "asks",
      "ask_uid",
      input.ask.askUid,
      AskSchema);
    const response = answered
      ? create(AnswerAskResponseSchema, { ask })
      : undefined;
    const responseBytes = response === undefined
      ? undefined
      : canonicalProtoBytes(AnswerAskResponseSchema, response);
    const resolutionSha256 = framedSha256(
      "spaces.v1/grant-prompt-resolution/1",
      [
        UTF8_ENCODER.encode(ask.askUid),
        prompt.identity_sha256,
        UTF8_ENCODER.encode(input.outcome),
        UTF8_ENCODER.encode(input.outcome === "allow_time_window"
          ? String(input.effectiveValidForMs)
          : ""),
        canonicalProtoBytes(TimestampSchema, resolvedAt),
        UTF8_ENCODER.encode(input.principalUid ?? ""),
        UTF8_ENCODER.encode(input.answeringParticipantUid ?? ""),
        UTF8_ENCODER.encode(input.answeringClientUid ?? ""),
        UTF8_ENCODER.encode(input.request?.idempotencyKey ?? ""),
        input.requestSha256 ?? new Uint8Array(),
        responseBytes === undefined ? new Uint8Array() : sha256(responseBytes),
        encodeSequence(askEnvelope.seq),
        encodeSequence(promptAudit.seq),
        UTF8_ENCODER.encode(grant?.grantUid ?? ""),
        grantAuditSeq === undefined
          ? ZERO_SEQUENCE
          : encodeSequence(grantAuditSeq),
        UTF8_ENCODER.encode(
          input.verifiedApproval?.authorizationMethodRef ?? ""),
        input.verifiedApproval?.approvalDigestSha256 ?? new Uint8Array(),
        input.authorizationSubjectSha256 ?? new Uint8Array(),
        input.verifiedApproval?.securityRevisionSha256 ?? new Uint8Array(),
      ]);
    this.#database.query(
      `INSERT INTO grant_prompt_resolutions(
         ask_uid, outcome_ref, selected_option_key,
         effective_valid_for_ms, resolved_at,
         answering_principal_uid, answering_participant_uid,
         answering_client_uid, answer_idempotency_key,
         answer_request_sha256, answer_response, answer_response_sha256,
         ask_resolved_space_seq, prompt_resolved_audit_seq,
         grant_uid, grant_audit_seq,
         authorization_method_ref, authorization_assertion_sha256,
         authorization_subject_sha256,
         authorization_security_revision_sha256,
         resolution_sha256
       ) VALUES (
         ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       )`).run(
      ask.askUid,
      input.outcome,
      answered ? input.outcome : null,
      input.effectiveValidForMs ?? null,
      canonicalProtoBytes(TimestampSchema, resolvedAt),
      input.principalUid ?? null,
      input.answeringParticipantUid ?? null,
      input.answeringClientUid ?? null,
      input.request?.idempotencyKey ?? null,
      input.requestSha256 ?? null,
      responseBytes ?? null,
      responseBytes === undefined ? null : sha256(responseBytes),
      encodeSequence(askEnvelope.seq),
      encodeSequence(promptAudit.seq),
      grant?.grantUid ?? null,
      grantAuditSeq === undefined ? null : encodeSequence(grantAuditSeq),
      input.verifiedApproval?.authorizationMethodRef ?? null,
      input.verifiedApproval?.approvalDigestSha256 ?? null,
      input.authorizationSubjectSha256 ?? null,
      input.verifiedApproval?.securityRevisionSha256 ?? null,
      resolutionSha256);
    if (input.outcome === "allow_once") {
      const authorizationSha256 = framedSha256(
        "spaces.v1/grant-once-authorization/1",
        [
          UTF8_ENCODER.encode(ask.askUid),
          resolutionSha256,
          encodeSequence(promptAudit.seq),
          creator.action_sha256,
          UTF8_ENCODER.encode(creator.owner_principal_uid),
          UTF8_ENCODER.encode(creator.method),
          UTF8_ENCODER.encode(creator.idempotency_key),
          encodeSequence(BigInt(creator.evaluation_index)),
          Uint8Array.of(creator.subject_kind),
          creator.context_sha256,
          creator.evaluation_sha256,
        ]);
      this.#database.query(
        `INSERT INTO grant_once_authorizations(
           ask_uid, owner_principal_uid, owner_method,
           owner_idempotency_key, context_sha256,
           resolution_audit_seq, authorization_sha256, state,
           consumed_work_attempt_uid, consumed_eligibility_sha256,
           retired_terminal_kind, retired_terminal_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, NULL, NULL)`).run(
        ask.askUid,
        creator.owner_principal_uid,
        creator.method,
        creator.idempotency_key,
        creator.context_sha256,
        encodeSequence(promptAudit.seq),
        authorizationSha256);
    }
    if (
      input.outcome === "deny_once" ||
      input.outcome === "deny_always" ||
      input.outcome === "expired"
    ) {
      const denial = create(GrantDenialSchema, {
        capability: approval.context.capability,
        requestedLevel: approval.context.level,
        decision: GrantDecision.DENY,
        denyCause: input.outcome === "deny_always"
          ? EvaluateGrantResponse_DenyCause.EXPLICIT
          : EvaluateGrantResponse_DenyCause.DEFAULT,
      });
      const error = create(ErrorSchema, {
        code: ErrorCode.PERMISSION_DENIED,
        message: "grant denied",
        retryable: false,
        details: [anyPack(GrantDenialSchema, denial)],
      });
      const denialBytes = canonicalProtoBytes(GrantDenialSchema, denial);
      const errorBytes = canonicalProtoBytes(ErrorSchema, error);
      const refusalSha256 = framedSha256(
        "spaces.v1/work-start-prompt-refusal/1",
        [
          creator.action_sha256,
          UTF8_ENCODER.encode(ask.askUid),
          resolutionSha256,
          encodeSequence(promptAudit.seq),
          canonicalProtoBytes(TimestampSchema, resolvedAt),
          UTF8_ENCODER.encode(input.outcome),
          sha256(denialBytes),
          sha256(errorBytes),
        ]);
      this.#database.query(
        `INSERT INTO work_start_prompt_refusals(
           owner_principal_uid, method, idempotency_key,
           ask_uid, outcome_ref, resolution_audit_seq,
           resolved_at, denial, denial_sha256,
           error, error_sha256, refusal_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        creator.owner_principal_uid,
        creator.method,
        creator.idempotency_key,
        ask.askUid,
        input.outcome,
        encodeSequence(promptAudit.seq),
        canonicalProtoBytes(TimestampSchema, resolvedAt),
        denialBytes,
        sha256(denialBytes),
        errorBytes,
        sha256(errorBytes),
        refusalSha256);
      this.#database.query(
        `UPDATE grant_once_authorizations
         SET state = 3, retired_terminal_kind = 2,
             retired_terminal_sha256 = ?
         WHERE owner_principal_uid = ? AND owner_method = ?
           AND owner_idempotency_key = ? AND state = 1`).run(
        refusalSha256,
        creator.owner_principal_uid,
        creator.method,
        creator.idempotency_key);
    }
    const attentionSequence =
      this.#advanceAttentionSequenceInsideTransaction();
    return {
      ask,
      ...(response === undefined ? {} : { response }),
      envelopes: [askEnvelope],
      grantAuditEnvelopes,
      attentionSequence,
      ...(grantExpiry === undefined ? {} : { grantExpiry }),
    };
  }

  answerBudgetAskIdempotent(
    request: AnswerAskRequest,
    principalUid: string,
    answeringParticipantUid: string,
    answeringClientUid?: string,
    at: Date = this.trustedNow()): DurableBudgetAskAnswerResult {
    requireTypedUID(request.askUid, "ask", "ask_uid");
    requireUID(principalUid, "principal_uid");
    requireUID(answeringParticipantUid, "answering participant_uid");
    if (answeringClientUid !== undefined) {
      requireUID(answeringClientUid, "answering client_uid");
    }
    requireUID(request.idempotencyKey, "idempotency_key");
    const requestBytes = canonicalProtoBytes(AnswerAskRequestSchema, request);
    const resolvedAt = timestamp(at);
    const transaction = this.#database.transaction(() => {
      const replay = this.#database.query(
        `SELECT request, result_type, result
         FROM idempotency_results
         WHERE principal_uid = ? AND method = ? AND idempotency_key = ?`).get(
        principalUid,
        AnswerAskRequestSchema.typeName,
        request.idempotencyKey) as {
        request: SQLiteBlob;
        result_type: string;
        result: SQLiteBlob;
      } | null;
      if (replay !== null) {
        if (
          replay.result_type !== AnswerAskResponseSchema.typeName ||
          !bytesEqual(replay.request, requestBytes)
        ) {
          throw new DurableLedgerInvariantError(
            "AnswerAsk idempotency key conflicts with a different request");
        }
        return {
          kind: "success" as const,
          response: decodeStoredCanonical(
            AnswerAskResponseSchema,
            replay.result,
            "stored AnswerAsk response is invalid"),
          envelopes: [] as EventEnvelope[],
          replayed: true,
        };
      }
      if (
        this.#database.query(
          `SELECT 1 FROM agent_turn_ask_resolution_sources
           WHERE source_kind = ? AND source_principal_uid = ?
             AND source_method = ? AND source_idempotency_key = ?`).get(
          AGENT_TURN_ASK_SOURCE_PUBLIC_ANSWER,
          principalUid,
          AnswerAskRequestSchema.typeName,
          request.idempotencyKey) !== null
      ) {
        throw new DurableLedgerInvariantError(
          "AnswerAsk idempotency key conflicts with a different request");
      }
      let ask = readRequired(this.#database, 
        "asks",
        "ask_uid",
        request.askUid,
        AskSchema);
      if (
        ask.state === AskState.PENDING &&
        ask.expiresAt !== undefined &&
        compareTimestamps(ask.expiresAt, resolvedAt) <= 0
      ) {
        const expired = expireBlockedBudgetAskInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, 
          ask,
          at);
        return {
          kind: "alreadyResolved" as const,
          ask: expired.ask,
          envelopes: expired.envelopes,
        };
      }
      if (ask.state !== AskState.PENDING) {
        return {
          kind: "alreadyResolved" as const,
          ask: clone(AskSchema, ask),
          envelopes: [] as EventEnvelope[],
        };
      }
      const answerer = requireParticipant(this.#database, 
        ask.spaceUid,
        answeringParticipantUid);
      if (
        answerer.kind !== ParticipantKind.HUMAN ||
        answerer.deactivatedAt !== undefined ||
        answerer.participantUid === ask.askingParticipantUid
      ) {
        throw new DurableLedgerInvariantError(
          "Ask cannot be answered by this participant");
      }
      if (
        ask.kind !== AskKind.BUDGET ||
        ask.commitMode !== AnswerCommitMode.FORK_RESUME ||
        ask.detail.case !== "budget" ||
        request.selectedOptionKey === undefined ||
        request.text !== undefined ||
        request.detail.case !== undefined
      ) {
        throw new DurableLedgerInvariantError(
          "Budget AnswerAsk payload is invalid");
      }
      const option = ask.options.find((candidate) =>
        candidate.optionKey === request.selectedOptionKey
      );
      if (option === undefined) {
        throw new DurableLedgerInvariantError(
          "Budget AnswerAsk selected_option_key is invalid");
      }
      let envelopes: EventEnvelope[];
      if (option.optionKey === "deny") {
        const resolution = create(AskResolutionSchema, {
          outcome: {
            case: "answer",
            value: create(AskAnswerSchema, {
              selectedOptionKey: option.optionKey,
              answeringParticipantUid,
              ...(answeringClientUid === undefined
                ? {}
                : { answeringClientUid }),
              committedMode: AnswerCommitMode.FORK_RESUME,
              detail: {
                case: "budget",
                value: create(BudgetResolutionDetailSchema, {
                  dispatchUid: ask.detail.value.dispatchUid,
                  appliedAllowances: [],
                }),
              },
            }),
          },
          resolvedAt,
        });
        envelopes = resolveBlockedBudgetDenialInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, 
          ask,
          AskState.ANSWERED,
          resolution,
          answeringParticipantUid,
          at);
      } else {
        envelopes = approveBlockedBudgetAskInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#budgetAdmissionRuntimePolicy, this.#clock, 
          ask,
          option.optionKey,
          answeringParticipantUid,
          answeringClientUid,
          at);
      }
      ask = readRequired(this.#database, "asks", "ask_uid", ask.askUid, AskSchema);
      const response = create(AnswerAskResponseSchema, { ask });
      this.#database.query(
        `INSERT INTO idempotency_results(
           principal_uid, method, idempotency_key, request,
           result_type, result
         ) VALUES (?, ?, ?, ?, ?, ?)`).run(
        principalUid,
        AnswerAskRequestSchema.typeName,
        request.idempotencyKey,
        requestBytes,
        AnswerAskResponseSchema.typeName,
        canonicalProtoBytes(AnswerAskResponseSchema, response));
      return {
        kind: "success" as const,
        response,
        envelopes,
        replayed: false,
      };
    });
    try {
      const result = transaction.immediate();
      if (result.envelopes.length > 0) {
        const spaceUid = result.kind === "success"
          ? result.response.ask!.spaceUid
          : result.ask.spaceUid;
        this.#publishCommit(spaceUid, result.envelopes);
      }
      if (result.kind === "alreadyResolved") {
        throw new DurableAskAlreadyResolvedError(result.ask);
      }
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  answerAutonomyAskIdempotent(
    request: AnswerAskRequest,
    principalUid: string,
    answeringParticipantUid: string,
    answeringClientUid: string | undefined,
    verifyApproval: (() => VerifiedAutonomyApprovalReceipt) | undefined,
    at: Date = this.trustedNow()): DurableAutonomyAskAnswerResult {
    requireTypedUID(request.askUid, "ask", "ask_uid");
    requireUID(principalUid, "principal_uid");
    requireUID(answeringParticipantUid, "answering participant_uid");
    if (answeringClientUid !== undefined) {
      requireTypedUID(answeringClientUid, "clt", "answering client_uid");
    }
    requireUID(request.idempotencyKey, "idempotency_key");
    if (
      this.#autonomyHostUid === undefined ||
      this.#autonomyApprovalPolicy === undefined ||
      this.#autonomyAuthorityUid === undefined
    ) {
      throw new DurableLedgerInvariantError(
        "durable autonomy approval authority is unavailable");
    }
    requireTypedUID(this.#autonomyHostUid, "host", "autonomy Host uid");
    const requestIdentitySha256 = autonomyAnswerRequestIdentitySha256(request);
    const resolvedAt = timestamp(at);
    const transaction = this.#database.transaction(() => {
      const replay = this.#database.query(
        `SELECT request_identity_sha256, result, ask_uid
         FROM autonomy_answer_results
         WHERE principal_uid = ? AND idempotency_key = ?`).get(principalUid, request.idempotencyKey) as {
        request_identity_sha256: SQLiteBlob;
        result: SQLiteBlob;
        ask_uid: string;
      } | null;
      if (replay !== null) {
        if (
          replay.ask_uid !== request.askUid ||
          !bytesEqual(replay.request_identity_sha256, requestIdentitySha256)
        ) {
          throw new DurableLedgerInvariantError(
            "AnswerAsk idempotency key conflicts with a different request");
        }
        return {
          kind: "success" as const,
          response: decodeStoredCanonical(
            AnswerAskResponseSchema,
            replay.result,
            "stored autonomy AnswerAsk response is invalid"),
          envelopes: [] as EventEnvelope[],
          grantAuditEnvelopes: [] as EventEnvelope[],
          replayed: true,
          attentionSequence: undefined,
        };
      }
      if (
        this.#database.query(
          `SELECT 1 FROM agent_turn_ask_resolution_sources
           WHERE source_kind = ? AND source_principal_uid = ?
             AND source_method = ? AND source_idempotency_key = ?`).get(
          AGENT_TURN_ASK_SOURCE_PUBLIC_ANSWER,
          principalUid,
          AnswerAskRequestSchema.typeName,
          request.idempotencyKey) !== null
      ) {
        throw new DurableLedgerInvariantError(
          "AnswerAsk idempotency key conflicts with a different request");
      }
      let ask = readRequired(this.#database, "asks", "ask_uid", request.askUid, AskSchema);
      if (
        ask.state === AskState.PENDING &&
        ask.expiresAt !== undefined &&
        compareTimestamps(ask.expiresAt, resolvedAt) <= 0
      ) {
        const expired = this.#expireAutonomyAskInsideTransaction(
          ask,
          answeringParticipantUid,
          at);
        return {
          kind: "alreadyResolved" as const,
          ask: expired.ask,
          envelopes: expired.envelopes,
          grantAuditEnvelopes: expired.grantAuditEnvelopes,
          attentionSequence: expired.attentionSequence,
        };
      }
      if (ask.state !== AskState.PENDING) {
        return {
          kind: "alreadyResolved" as const,
          ask: clone(AskSchema, ask),
          envelopes: [] as EventEnvelope[],
          grantAuditEnvelopes: [] as EventEnvelope[],
          attentionSequence: undefined,
        };
      }
      const answerer = requireParticipant(this.#database, 
        ask.spaceUid,
        answeringParticipantUid);
      if (
        answerer.kind !== ParticipantKind.HUMAN ||
        answerer.deactivatedAt !== undefined ||
        answerer.principalUid !== principalUid ||
        answerer.participantUid === ask.askingParticipantUid
      ) {
        throw new DurableLedgerInvariantError(
          "Ask cannot be answered by this participant");
      }
      const approval = ask.detail.case === "approval" &&
          ask.detail.value.approval.case === "autonomy"
        ? ask.detail.value.approval.value
        : undefined;
      if (
        ask.kind !== AskKind.APPROVAL ||
        ask.commitMode !== AnswerCommitMode.FORK_RESUME ||
        approval === undefined ||
        approval.supersedesAutonomySessionUid !== undefined ||
        request.selectedOptionKey === undefined ||
        request.text !== undefined ||
        ask.allowsFreeText
      ) {
        throw new DurableLedgerInvariantError(
          "initial autonomy AnswerAsk payload is invalid");
      }
      const option = ask.options.find((candidate) =>
        candidate.optionKey === request.selectedOptionKey
      );
      if (option === undefined) {
        throw new DurableLedgerInvariantError(
          "autonomy AnswerAsk selected_option_key is invalid");
      }
      const variants = new Map<string, AutonomyApprovalVariant>();
      for (const candidate of approval.variants) {
        if (
          candidate.optionKey === "deny" ||
          variants.has(candidate.optionKey)
        ) {
          throw new DurableLedgerInvariantError(
            "autonomy approval option mapping is not one-to-one");
        }
        variants.set(candidate.optionKey, candidate);
      }
      if (
        ask.options.filter((candidate) => candidate.optionKey === "deny")
            .length !== 1 ||
        ask.options.some((candidate) =>
          candidate.optionKey !== "deny" && !variants.has(candidate.optionKey)
        ) ||
        [...variants.keys()].some((key) =>
          !ask.options.some((candidate) => candidate.optionKey === key)
        )
      ) {
        throw new DurableLedgerInvariantError(
          "autonomy approval options and variants differ");
      }

      const envelopes: EventEnvelope[] = [];
      const grantAuditEnvelopes: EventEnvelope[] = [];
      let sessionUid: string | undefined;
      let authorizationMethodRef: string | undefined;
      if (option.optionKey === "deny") {
        if (request.detail.case !== undefined) {
          throw new DurableLedgerInvariantError(
            "autonomy denial must not carry approval proof");
        }
      } else {
        const variant = variants.get(option.optionKey)!;
        if (
          request.detail.case !== "autonomy" ||
          request.detail.value.userPresenceAssertion === undefined ||
          verifyApproval === undefined ||
          answeringClientUid === undefined
        ) {
          throw new DurableLedgerInvariantError(
            "autonomy approval requires a paired-client presence assertion");
        }
        validateInitialAutonomyApprovalInsideTransaction(this.#database, 
          ask,
          approval,
          variant,
          at);
        const receipt = verifyApproval();
        const subjectSha256 = autonomyApprovalSubjectSha256(
          approval,
          variant,
          option.optionKey);
        if (
          receipt.hostUid !== this.#autonomyHostUid ||
          receipt.clientUid !== answeringClientUid ||
          receipt.principalUid !== principalUid ||
          receipt.askUid !== ask.askUid ||
          receipt.selectedOptionKey !== option.optionKey ||
          !bytesEqual(receipt.subjectDigestSha256, subjectSha256) ||
          receipt.approvalDigestSha256.byteLength !== 32 ||
          receipt.securityRevisionSha256.byteLength !== 32 ||
          receipt.authorizationMethodRef.trim().length === 0
        ) {
          throw new DurableLedgerInvariantError(
            "verified autonomy approval receipt does not match the pending Ask");
        }
        const decision = this.#autonomyApprovalPolicy!.authorize({
          ask: clone(AskSchema, ask),
          variant: clone(AutonomyApprovalVariantSchema, variant),
          answeringPrincipalUid: principalUid,
          answeringParticipantUid,
          at: clone(TimestampSchema, resolvedAt),
        });
        if (
          decision === undefined ||
          decision.evaluationRevisionSha256.byteLength !== 32
        ) {
          throw new DurableLedgerInvariantError(
            "current autonomy approval policy denied the selected variant");
        }
        const authority = createAutonomyAuthorityInsideTransaction(this.#database, this.#autonomyAuthorityUid, this.#autonomyHostUid, this.#grantAuditEventMaxFrameBytes, {
          ask,
          approval,
          variant,
          principalUid,
          answeringParticipantUid,
          answeringClientUid,
          authorizationMethodRef: receipt.authorizationMethodRef,
          authorizationAssertionSha256: receipt.approvalDigestSha256,
          at,
          grantAuditEnvelopes,
        });
        sessionUid = authority.session.autonomySessionUid;
        authorizationMethodRef = receipt.authorizationMethodRef;

        const resolution = create(AskResolutionSchema, {
          outcome: {
            case: "answer",
            value: create(AskAnswerSchema, {
              selectedOptionKey: option.optionKey,
              answeringParticipantUid,
              answeringClientUid,
              committedMode: AnswerCommitMode.FORK_RESUME,
              detail: {
                case: "autonomy",
                value: create(AutonomyResolutionDetailSchema, {
                  autonomySessionUid: sessionUid,
                  authorizationMethodRef,
                }),
              },
            }),
          },
          resolvedAt,
        });
        const askEnvelope = appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, ask.spaceUid, {
          participantUid: answeringParticipantUid,
          emittedAt: at,
          event: create(SpaceLedgerEventSchema, {
            event: {
              case: "askResolved",
              value: create(AskResolvedEventSchema, {
                askUid: ask.askUid,
                state: AskState.ANSWERED,
                resolution,
              }),
            },
          }),
        });
        envelopes.push(askEnvelope);
        const promptEnvelope = appendGrantAuditInsideTransaction(this.#database, this.#grantAuditEventMaxFrameBytes, 
          this.#autonomyHostUid!,
          create(GrantAuditEventSchema, {
            kind: {
              case: "promptResolved",
              value: create(PromptResolvedSchema, {
                askUid: ask.askUid,
                outcomeRef: option.optionKey,
                authorizationMethodRef,
                authorizationAssertionSha256:
                  receipt.approvalDigestSha256,
              }),
            },
          }),
          principalUid,
          answeringParticipantUid,
          at);
        grantAuditEnvelopes.push(promptEnvelope);
        ask = readRequired(this.#database, "asks", "ask_uid", ask.askUid, AskSchema);
        const askSha256 = sha256(canonicalProtoBytes(AskSchema, ask));
        const variantSha256 = sha256(
          canonicalProtoBytes(AutonomyApprovalVariantSchema, variant));
        const decisionSha256 = autonomyApprovalDecisionSha256({
          askUid: ask.askUid,
          sessionUid,
          resolvedSeq: askEnvelope.seq,
          selectedOptionKey: option.optionKey,
          askSha256,
          variantSha256,
          subjectSha256,
          approvalDigestSha256: receipt.approvalDigestSha256,
          securityRevisionSha256: receipt.securityRevisionSha256,
          evaluationRevisionSha256: decision.evaluationRevisionSha256,
          sessionStartedAuditSeq: authority.sessionStartedEnvelope.seq,
          promptResolvedAuditSeq: promptEnvelope.seq,
        });
        this.#database.query(
          `INSERT INTO autonomy_ask_approvals(
             ask_uid, autonomy_session_uid, space_uid, resolved_seq,
             selected_option_key, ask_sha256, variant_sha256, subject_sha256,
             approval_digest_sha256, security_revision_sha256,
             evaluation_revision_sha256, authorization_method_ref,
             session_started_audit_seq, prompt_resolved_audit_seq,
             decision_sha256
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          ask.askUid,
          sessionUid,
          ask.spaceUid,
          encodeSequence(askEnvelope.seq),
          option.optionKey,
          askSha256,
          variantSha256,
          subjectSha256,
          receipt.approvalDigestSha256,
          receipt.securityRevisionSha256,
          decision.evaluationRevisionSha256,
          receipt.authorizationMethodRef,
          encodeSequence(authority.sessionStartedEnvelope.seq),
          encodeSequence(promptEnvelope.seq),
          decisionSha256);
      }
      if (option.optionKey === "deny") {
        const resolution = create(AskResolutionSchema, {
          outcome: {
            case: "answer",
            value: create(AskAnswerSchema, {
              selectedOptionKey: option.optionKey,
              answeringParticipantUid,
              ...(answeringClientUid === undefined
                ? {}
                : { answeringClientUid }),
              committedMode: AnswerCommitMode.FORK_RESUME,
            }),
          },
          resolvedAt,
        });
        envelopes.push(appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, ask.spaceUid, {
          participantUid: answeringParticipantUid,
          emittedAt: at,
          event: create(SpaceLedgerEventSchema, {
            event: {
              case: "askResolved",
              value: create(AskResolvedEventSchema, {
                askUid: ask.askUid,
                state: AskState.ANSWERED,
                resolution,
              }),
            },
          }),
        }));
        grantAuditEnvelopes.push(
          appendGrantAuditInsideTransaction(this.#database, this.#grantAuditEventMaxFrameBytes, 
            this.#autonomyHostUid!,
            create(GrantAuditEventSchema, {
              kind: {
                case: "promptResolved",
                value: create(PromptResolvedSchema, {
                  askUid: ask.askUid,
                  outcomeRef: "deny",
                }),
              },
            }),
            principalUid,
            answeringParticipantUid,
            at));
        ask = readRequired(this.#database, "asks", "ask_uid", ask.askUid, AskSchema);
      }
      const response = create(AnswerAskResponseSchema, { ask });
      this.#database.query(
        `INSERT INTO autonomy_answer_results(
           principal_uid, idempotency_key, request_identity_sha256,
           result, ask_uid
         ) VALUES (?, ?, ?, ?, ?)`).run(
        principalUid,
        request.idempotencyKey,
        requestIdentitySha256,
        canonicalProtoBytes(AnswerAskResponseSchema, response),
        ask.askUid);
      const deliverySha256 = autonomyAnswerDeliverySha256(
        ask.askUid,
        sessionUid,
        AnswerCommitMode.FORK_RESUME,
        resolvedAt);
      this.#database.query(
        `INSERT INTO autonomy_answer_deliveries(
           ask_uid, autonomy_session_uid, committed_mode,
           queued_at, delivery_sha256, delivered_at
         ) VALUES (?, ?, ?, ?, ?, NULL)`).run(
        ask.askUid,
        sessionUid ?? null,
        AnswerCommitMode.FORK_RESUME,
        canonicalProtoBytes(TimestampSchema, resolvedAt),
        deliverySha256);
      const attentionSequence =
        this.#advanceAttentionSequenceInsideTransaction();
      return {
        kind: "success" as const,
        response,
        envelopes,
        grantAuditEnvelopes,
        replayed: false,
        attentionSequence,
      };
    });
    try {
      const result = transaction.immediate();
      this.#publishGrantAuditCommit(result.grantAuditEnvelopes);
      if (result.envelopes.length > 0) {
        const spaceUid = result.kind === "success"
          ? result.response.ask!.spaceUid
          : result.ask.spaceUid;
        this.#publishCommit(spaceUid, result.envelopes);
      }
      if (result.attentionSequence !== undefined) {
        this.#publishAttentionChange(result.attentionSequence);
      }
      if (result.kind === "alreadyResolved") {
        throw new DurableAskAlreadyResolvedError(result.ask);
      }
      return result;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  autonomySessionAt(autonomySessionUid: string, snapshotSequence?: bigint): AutonomySessionSnapshot { return autonomySessionAt(this.#lg3Value(), autonomySessionUid, snapshotSequence); }
  findAutonomySession(autonomySessionUid: string): AutonomySession | undefined { return findAutonomySession(this.#lg3Value(), autonomySessionUid); }
  findAutonomySessionAuthorizationScope(autonomySessionUid: string): { readonly hostWide: true } | { readonly spaceUid: string } | undefined { return findAutonomySessionAuthorizationScope(this.#lg3Value(), autonomySessionUid); }
  listAutonomySessionPage(query: AutonomySessionPageQuery): AutonomySessionPage { return listAutonomySessionPage(this.#lg3Value(), query); }

  getAutonomySessionEnforced(autonomySessionUid: string, actor: DurableWorkActor): ReturnType<typeof getAutonomySessionEnforced> {
    return getAutonomySessionEnforced(this.#lg3Value(), autonomySessionUid, actor, this.#grantManagementReadEffects());
  }

  listAutonomySessionsEnforced(query: AutonomySessionPageQuery, actor: DurableWorkActor): ReturnType<typeof listAutonomySessionsEnforced> {
    return listAutonomySessionsEnforced(this.#lg3Value(), query, actor, this.#grantManagementReadEffects());
  }

  endAutonomySessionIdempotent(
    request: RevokeAutonomySessionRequest,
    principalUid: string,
    participantUid: string,
    forceAt: MessageShape<typeof TimestampSchema> | undefined,
    at: Date = this.trustedNow(),
    systemExpiry = false): DurableAutonomySessionEndResult {
    requireTypedUID(
      request.autonomySessionUid,
      "aut",
      "autonomy_session_uid");
    requireUID(principalUid, "principal_uid");
    requireUID(participantUid, "participant_uid");
    requireUID(request.idempotencyKey, "idempotency_key");
    if (this.#autonomyHostUid === undefined) {
      throw new DurableLedgerInvariantError(
        "durable autonomy Stop authority is unavailable");
    }
    const autonomyHostUid = this.#autonomyHostUid;
    const requestBytes = canonicalProtoBytes(
      RevokeAutonomySessionRequestSchema,
      request);
    const requestSha256 = sha256(requestBytes);
    const cutoffAt = timestamp(at);
    const deferredCommits: Array<{
      readonly spaceUid: string;
      readonly envelope: EventEnvelope;
      readonly attentionSequence?: bigint;
    }> = [];
    const transaction = this.#database.transaction(() => {
      const authorizeHostWideStop = () => {
        const head =
          this.#requireCurrentPrincipalAuthorizationHeadInsideTransaction();
        const actorPrincipal =
          requirePrincipalAuthorizationAtHeadInsideTransaction(this.#database, 
            principalUid,
            head).principal;
        if (actorPrincipal.disabledAt !== undefined) {
          throw new DurableLedgerInvariantError(
            "RevokeAutonomySession actor Principal is disabled");
        }
        const actorParticipant = readRequired(this.#database, 
          "participants",
          "participant_uid",
          participantUid,
          ParticipantSchema);
        if (
          actorParticipant.deactivatedAt !== undefined ||
          actorParticipant.principalUid !== principalUid
        ) {
          throw new DurableLedgerInvariantError(
            "RevokeAutonomySession actor Participant is inactive or belongs to another Principal");
        }
        const authority = this.#grantEvaluatorAuthority;
        if (authority === undefined) {
          throw new DurableLedgerInvariantError(
            "RevokeAutonomySession requires durable Grant evaluator authority");
        }
        const grantAuditAsOf = grantAuditSequenceInsideTransaction(this.#database);
        const grants =
          grantSetAtAuditSequenceInsideTransaction(this.#database, grantAuditAsOf).grants;
        const evaluation = evaluateGrant({
          securityProfile: authority.securityProfile,
          capabilityRegistry: authority.capabilityRegistry,
          localOwnerPrincipalUid: authority.localOwnerPrincipalUid,
          principalActive: true,
          grants,
          context: create(EvaluateGrantRequestSchema, {
            principalUid,
            participantUid,
            capability: "core.grants/1",
            level: GrantLevel.WRITE,
          }),
          evaluatedAtUnixNanos: BigInt(at.getTime()) * 1_000_000n,
        });
        if (evaluation.response.decision !== GrantDecision.ALLOW) {
          throw new DurableLedgerInvariantError(
            evaluation.response.decision === GrantDecision.PROMPT
              ? "RevokeAutonomySession authorization requires unavailable PROMPT handling"
              : "RevokeAutonomySession actor lacks core.grants/1 WRITE authority");
        }
      };
      const startRow = this.#database.query(
        `SELECT start.message, live.state, live.current_message,
                live.current_message_sha256,
                live.effective_deadline_seconds,
                live.effective_deadline_nanos
         FROM autonomy_sessions AS start
         JOIN autonomy_session_liveness AS live
           ON live.autonomy_session_uid = start.autonomy_session_uid
         WHERE start.autonomy_session_uid = ?`).get(request.autonomySessionUid) as {
        message: SQLiteBlob;
        state: number;
        current_message: SQLiteBlob;
        current_message_sha256: SQLiteBlob;
        effective_deadline_seconds: number;
        effective_deadline_nanos: number;
      } | null;
      if (startRow === null) {
        if (!systemExpiry) authorizeHostWideStop();
        throw new DurableLedgerInvariantError("AutonomySession does not exist");
      }
      const start = decodeStoredCanonical(
        AutonomySessionSchema,
        startRow.message,
        "stored AutonomySession start is invalid");
      if (!systemExpiry) {
        const actor = this.participantInSpace(
          start.spaceUid,
          participantUid);
        const selfStop =
          actor?.kind === ParticipantKind.HUMAN &&
          actor.deactivatedAt === undefined &&
          actor.principalUid === principalUid &&
          start.authorizingPrincipalUid === principalUid;
        if (!selfStop) authorizeHostWideStop();
      }
      const replay = this.#database.query(
        `SELECT request_sha256, response, autonomy_session_uid
         FROM autonomy_stop_results
         WHERE principal_uid = ? AND idempotency_key = ?`).get(principalUid, request.idempotencyKey) as {
        request_sha256: SQLiteBlob;
        response: SQLiteBlob;
        autonomy_session_uid: string;
      } | null;
      if (replay !== null) {
        if (
          replay.autonomy_session_uid !== request.autonomySessionUid ||
          !bytesEqual(replay.request_sha256, requestSha256)
        ) {
          throw new DurableLedgerInvariantError(
            "Autonomy Stop idempotency key conflicts with a different request");
        }
        const cutoffs =
          this.#replayAutonomySessionCutoffsInsideTransaction(
            request.autonomySessionUid,
            at,
            deferredCommits);
        return {
          response: decodeStoredCanonical(
            RevokeAutonomySessionResponseSchema,
            replay.response,
            "stored Autonomy Stop response is invalid"),
          replayed: true,
          grantAuditEnvelopes: [] as EventEnvelope[],
          ...cutoffs,
        };
      }
      const current = decodeStoredCanonical(
        AutonomySessionSchema,
        startRow.current_message,
        "stored AutonomySession liveness is invalid");
      if (
        current.autonomySessionUid !== request.autonomySessionUid ||
        current.state !== startRow.state ||
        !bytesEqual(
          startRow.current_message_sha256,
          sha256(startRow.current_message))
      ) {
        throw new DurableLedgerInvariantError(
          "AutonomySession liveness projection is invalid");
      }
      if (current.state !== AutonomyState.ACTIVE) {
        const response = create(RevokeAutonomySessionResponseSchema, {
          session: current,
        });
        this.#database.query(
          `INSERT INTO autonomy_stop_results(
             principal_uid, idempotency_key, request_sha256,
             response, autonomy_session_uid
           ) VALUES (?, ?, ?, ?, ?)`).run(
          principalUid,
          request.idempotencyKey,
          requestSha256,
          canonicalProtoBytes(RevokeAutonomySessionResponseSchema, response),
          request.autonomySessionUid);
        const cutoffs =
          this.#replayAutonomySessionCutoffsInsideTransaction(
            request.autonomySessionUid,
            at,
            deferredCommits);
        return {
          response,
          replayed: true,
          grantAuditEnvelopes: [] as EventEnvelope[],
          ...cutoffs,
        };
      }

      const effectiveDeadline = create(TimestampSchema, {
        seconds: BigInt(startRow.effective_deadline_seconds),
        nanos: startRow.effective_deadline_nanos,
      });
      const expired = compareTimestamps(cutoffAt, effectiveDeadline) >= 0;
      if (systemExpiry && !expired) {
        throw new DurableLedgerInvariantError(
          "system autonomy expiry is not due");
      }
      const terminalState = expired
        ? AutonomyState.EXPIRED
        : AutonomyState.REVOKED;
      const idleExpiry = expired &&
        compareTimestamps(
          effectiveDeadline,
          requireMessage(
            current.expiresAt,
            "AutonomySession.expires_at")) < 0;
      const endingReasonKind = expired ? (idleExpiry ? 3 : 2) : 1;
      const leaseState = expired
        ? ExecutionLeaseState.EXPIRED
        : ExecutionLeaseState.REVOKED;
      const terminal = clone(AutonomySessionSchema, current);
      terminal.state = terminalState;
      terminal.endedAt = cutoffAt;
      if (expired) {
        delete terminal.endedByPrincipalUid;
      } else {
        terminal.endedByPrincipalUid = principalUid;
      }

      const grantAuditEnvelopes: EventEnvelope[] = [];
      const grantTerminations: Array<{
        readonly grantUid: string;
        readonly terminalKind: 1 | 2;
        readonly priorSha256: Uint8Array;
        readonly terminalSha256: Uint8Array;
        readonly auditSeq: bigint;
      }> = [];
      const createdGrants = this.#database.query(
        `SELECT grant.grant_uid, grant.message, grant.message_sha256,
                grant.terminal_audit_seq, grant.terminal_kind,
                link.approval_grant_sha256,
                (
                  SELECT version.message_sha256
                  FROM grant_versions AS version
                  WHERE version.grant_uid = grant.grant_uid
                    AND version.valid_to_audit_seq = grant.terminal_audit_seq
                ) AS terminal_prior_sha256
         FROM autonomy_session_grants AS link
         JOIN grants AS grant ON grant.grant_uid = link.grant_uid
         WHERE link.autonomy_session_uid = ? AND link.source_kind = 2
         ORDER BY grant.grant_uid`).all(request.autonomySessionUid) as Array<{
        grant_uid: string;
        message: SQLiteBlob;
        message_sha256: SQLiteBlob;
        terminal_audit_seq: SQLiteBlob | null;
        terminal_kind: number | null;
        approval_grant_sha256: SQLiteBlob;
        terminal_prior_sha256: SQLiteBlob | null;
      }>;
      for (const row of createdGrants) {
        const prior = decodeStoredCanonical(
          GrantSchema,
          row.message,
          "stored session-created Grant is invalid");
        if (row.terminal_kind !== null) {
          if (
            row.terminal_kind !== 2 ||
            row.terminal_audit_seq === null ||
            row.terminal_prior_sha256 === null ||
            prior.revokedAt !== undefined ||
            !bytesEqual(row.message_sha256, sha256(row.message))
          ) {
            throw new DurableLedgerInvariantError(
              "session-created Grant has an invalid prior terminal state");
          }
          grantTerminations.push({
            grantUid: row.grant_uid,
            terminalKind: 2,
            priorSha256: row.terminal_prior_sha256,
            terminalSha256: row.message_sha256,
            auditSeq: decodeSequence(row.terminal_audit_seq),
          });
          continue;
        }
        if (
          prior.revokedAt !== undefined ||
          !bytesEqual(row.message_sha256, sha256(row.message))
        ) {
          throw new DurableLedgerInvariantError(
            "session-created Grant is already terminal");
        }
        const terminalGrant = clone(GrantSchema, prior);
        const terminalKind: 1 | 2 = expired && !idleExpiry ? 2 : 1;
        if (terminalKind === 1) {
          terminalGrant.revokedAt = cutoffAt;
          if (!expired) {
            terminalGrant.revokedByPrincipalUid = principalUid;
          } else {
            delete terminalGrant.revokedByPrincipalUid;
          }
        }
        const event = create(GrantAuditEventSchema, {
          kind: terminalKind === 2
            ? {
              case: "grantExpired",
              value: create(GrantExpiredSchema, { grant: terminalGrant }),
            }
            : {
              case: "grantRevoked",
              value: create(GrantRevokedSchema, { grant: terminalGrant }),
            },
        });
        const envelope = appendGrantAuditInsideTransaction(this.#database, this.#grantAuditEventMaxFrameBytes, 
          autonomyHostUid,
          event,
          expired ? undefined : principalUid,
          expired ? undefined : participantUid,
          at);
        grantAuditEnvelopes.push(envelope);
        const terminalBytes = canonicalProtoBytes(GrantSchema, terminalGrant);
        const terminalSha256 = sha256(terminalBytes);
        const closedGrantVersion = this.#database.query(
          `UPDATE grant_versions SET valid_to_audit_seq = ?
           WHERE grant_uid = ? AND valid_to_audit_seq IS NULL`).run(encodeSequence(envelope.seq), row.grant_uid);
        if (closedGrantVersion.changes !== 1) {
          throw new DurableLedgerInvariantError(
            "Autonomy Grant version close CAS lost");
        }
        this.#database.query(
          `INSERT INTO grant_versions(
             grant_uid, valid_from_audit_seq, valid_to_audit_seq,
             message, message_sha256
           ) VALUES (?, ?, NULL, ?, ?)`).run(
          row.grant_uid,
          encodeSequence(envelope.seq),
          terminalBytes,
          terminalSha256);
        const updatedGrant = this.#database.query(
          `UPDATE grants
           SET message = ?, message_sha256 = ?, revoked = ?,
               terminal_audit_seq = ?, terminal_kind = ?,
               current_audit_seq = ?
           WHERE grant_uid = ?`).run(
          terminalBytes,
          terminalSha256,
          terminalKind === 1 ? 1 : 0,
          encodeSequence(envelope.seq),
          terminalKind,
          encodeSequence(envelope.seq),
          row.grant_uid);
        if (updatedGrant.changes !== 1) {
          throw new DurableLedgerInvariantError(
            "Autonomy Grant terminal CAS lost");
        }
        grantTerminations.push({
          grantUid: row.grant_uid,
          terminalKind,
          priorSha256: row.message_sha256,
          terminalSha256,
          auditSeq: envelope.seq,
        });
      }

      const createdGrantUids = new Set(
        createdGrants.map((grant) => grant.grant_uid));
      const liveLeaseRows = this.#database.query(
        `SELECT lease.execution_lease_uid, lease.state, lease.message,
                authority.autonomy_session_uid
         FROM execution_leases AS lease
         JOIN execution_lease_autonomy_authority AS authority
           ON authority.execution_lease_uid = lease.execution_lease_uid
         WHERE lease.state IN (?, ?)
         ORDER BY lease.execution_lease_uid`).all(
        ExecutionLeaseState.ISSUED,
        ExecutionLeaseState.CONSUMED) as Array<{
        execution_lease_uid: string;
        state: number;
        message: SQLiteBlob;
        autonomy_session_uid: string;
      }>;
      const leaseCutoffs: ExecutionLeaseInterruptionResult[] = [];
      const recoverySuccessorCutoffs: RecoverySuccessorCancellationResult[] =
        [];
      const leaseWitnesses: Array<{
        readonly executionLeaseUid: string;
        readonly priorState: number;
        readonly terminalState: number;
        readonly reasonRef: string;
        readonly workerGeneration?: bigint;
        readonly interruptionSha256?: Uint8Array;
        readonly recoveryCancellationRequestSha256?: Uint8Array;
        readonly recoveryCleanupProofSha256?: Uint8Array;
      }> = [];
      for (const row of liveLeaseRows) {
        const grantLinks = this.#database.query(
          `SELECT grant_uid
           FROM execution_lease_autonomy_grants
           WHERE execution_lease_uid = ?`).all(row.execution_lease_uid) as Array<{ grant_uid: string }>;
        const direct = row.autonomy_session_uid === request.autonomySessionUid;
        const cascade = grantLinks.some((link) =>
          createdGrantUids.has(link.grant_uid)
        );
        if (!direct && !cascade) continue;
        const reasonRef = expired
          ? "lease_expired"
          : direct
          ? "autonomy_stopped"
          : "grant_revoked";
        const generation = this.findExecutionLeaseWorkerGeneration(
          row.execution_lease_uid);
        const lease = decodeStoredCanonical(
          ExecutionLeaseSchema,
          row.message,
          "autonomy cutoff ExecutionLease is invalid");
        if (lease.predecessorExecutionLeaseUid !== undefined) {
          if (row.state !== ExecutionLeaseState.ISSUED) {
            throw new DurableLedgerInvariantError(
              "autonomy recovery successor cutoff is not issued");
          }
          const proof = this.findRecoverySuccessorCleanupProof(
            row.execution_lease_uid);
          if (proof === undefined) {
            throw new DurableLedgerInvariantError(
              "autonomy recovery successor cutoff lacks cleanup proof");
          }
          const recovery = this.#cancelRecoverySuccessorWithProofInsideTransaction(
              {
                successorExecutionLeaseUid: row.execution_lease_uid,
                cleanupProofSha256: proof.proofSha256,
                ...(expired
                  ? { systemAttributed: true as const }
                  : { requestingParticipantUid: participantUid }),
                state: leaseState,
                reasonRef,
                idempotencyKey:
                  `autonomy-cutoff:${request.autonomySessionUid}:${
                    row.execution_lease_uid
                  }`,
              },
              at);
          if (recovery.envelope !== undefined) {
            deferredCommits.push({
              spaceUid: recovery.agentSession.spaceUid,
              envelope: recovery.envelope,
            });
          }
          recoverySuccessorCutoffs.push(recovery);
          leaseWitnesses.push({
            executionLeaseUid: row.execution_lease_uid,
            priorState: row.state,
            terminalState: recovery.state,
            reasonRef,
            ...(generation === undefined
              ? {}
              : { workerGeneration: generation }),
            recoveryCancellationRequestSha256:
              recovery.cancellationRequestSha256,
            recoveryCleanupProofSha256: recovery.cleanupProofSha256,
          });
          continue;
        }
        if (
          row.state === ExecutionLeaseState.CONSUMED &&
          (generation === undefined || forceAt === undefined)
        ) {
          throw new DurableLedgerInvariantError(
            "consumed autonomy lease cutoff lacks Worker control binding");
        }
        const cutoff = this.beginAgentTurnExecutionLeaseInterruption(
          create(RevokeExecutionLeaseRequestSchema, {
            executionLeaseUid: row.execution_lease_uid,
            reasonRef,
          }),
          leaseState,
          generation,
          row.state === ExecutionLeaseState.CONSUMED ? forceAt : undefined,
          at,
          {
            ...(!expired && direct
              ? { requestingParticipantUid: participantUid }
              : {}),
            deferPublish: true,
          });
        if (cutoff.deferredCommit !== undefined) {
          deferredCommits.push(cutoff.deferredCommit);
        }
        leaseCutoffs.push(cutoff);
        leaseWitnesses.push({
          executionLeaseUid: row.execution_lease_uid,
          priorState: row.state,
          terminalState: cutoff.revocation.state,
          reasonRef,
          ...(generation === undefined ? {} : { workerGeneration: generation }),
          ...(cutoff.interruptionSha256 === undefined
            ? {}
            : { interruptionSha256: cutoff.interruptionSha256 }),
        });
      }

      const terminalBytes = canonicalProtoBytes(
        AutonomySessionSchema,
        terminal);
      const terminalSha256 = sha256(terminalBytes);
      const endedAudit = appendGrantAuditInsideTransaction(this.#database, this.#grantAuditEventMaxFrameBytes, 
        autonomyHostUid,
        create(GrantAuditEventSchema, {
          kind: {
            case: "autonomySessionEnded",
            value: create(AutonomySessionEndedSchema, { session: terminal }),
          },
        }),
        expired ? undefined : principalUid,
        expired ? undefined : participantUid,
        at);
      grantAuditEnvelopes.push(endedAudit);
      const grantSetSha256 = framedSha256(
        "spaces.v1/autonomy-session-ending-grants/1",
        grantTerminations.map((grant) =>
          Buffer.from(`${grant.grantUid}\0${grant.terminalKind}\0${
            Buffer.from(grant.terminalSha256).toString("hex")
          }`, "utf8")
        ));
      const recoveryWitnessesPresent = leaseWitnesses.some((lease) =>
        lease.recoveryCancellationRequestSha256 !== undefined
      );
      const leaseSetSha256 = framedSha256(
        recoveryWitnessesPresent
          ? "spaces.v1/autonomy-session-ending-leases/2"
          : "spaces.v1/autonomy-session-ending-leases/1",
        leaseWitnesses.map((lease) =>
          recoveryWitnessesPresent
            ? Buffer.concat([
              Buffer.from(`${lease.executionLeaseUid}\0${lease.priorState}\0${
                lease.terminalState
              }\0${lease.reasonRef}\0`, "utf8"),
              lease.recoveryCancellationRequestSha256 ?? new Uint8Array(),
              Buffer.from([0]),
              lease.recoveryCleanupProofSha256 ?? new Uint8Array(),
            ])
            : Buffer.from(`${lease.executionLeaseUid}\0${lease.priorState}\0${
              lease.terminalState
            }\0${lease.reasonRef}`, "utf8")
        ));
      const endingSha256 = framedSha256(
        "spaces.v1/autonomy-session-ending/1",
        [
          Buffer.from(request.autonomySessionUid, "utf8"),
          terminalSha256,
          canonicalProtoBytes(TimestampSchema, cutoffAt),
          grantSetSha256,
          leaseSetSha256,
          encodeSequence(endedAudit.seq),
        ]);
      this.#database.query(
        `INSERT INTO autonomy_session_endings(
           autonomy_session_uid, state, reason_kind, cutoff_at,
           actor_principal_uid, actor_participant_uid,
           grant_count, grant_set_sha256, lease_count, lease_set_sha256,
           terminal_session_sha256, ended_audit_seq, ending_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        request.autonomySessionUid,
        terminalState,
        endingReasonKind,
        canonicalProtoBytes(TimestampSchema, cutoffAt),
        expired ? null : principalUid,
        expired ? null : participantUid,
        grantTerminations.length,
        grantSetSha256,
        leaseWitnesses.length,
        leaseSetSha256,
        terminalSha256,
        encodeSequence(endedAudit.seq),
        endingSha256);
      for (const lease of leaseWitnesses) {
        if (
          lease.priorState !== ExecutionLeaseState.ISSUED ||
          lease.workerGeneration === undefined ||
          lease.recoveryCancellationRequestSha256 !== undefined
        ) {
          continue;
        }
        const teardownRequestSha256 = framedSha256(
          "spaces.v1/autonomy-generation-teardown-request/1",
          [
            Buffer.from(request.autonomySessionUid, "utf8"),
            Buffer.from(lease.executionLeaseUid, "utf8"),
            encodeSequence(lease.workerGeneration),
            Buffer.from([lease.terminalState]),
            endingSha256,
          ]);
        this.#database.query(
          `INSERT INTO autonomy_generation_teardowns(
             execution_lease_uid, autonomy_session_uid, worker_generation,
             terminal_state, ending_sha256, request_sha256,
             native_proof, observed_at, confirmed_at, receipt_sha256
           ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`).run(
          lease.executionLeaseUid,
          request.autonomySessionUid,
          encodeSequence(lease.workerGeneration),
          lease.terminalState,
          endingSha256,
          teardownRequestSha256);
      }
      grantTerminations.forEach((grant, ordinal) => {
        const rowSha256 = framedSha256(
          "spaces.v1/autonomy-session-grant-termination/1",
          [
            Buffer.from(request.autonomySessionUid, "utf8"),
            Buffer.from(grant.grantUid, "utf8"),
            Buffer.from([grant.terminalKind]),
            grant.priorSha256,
            grant.terminalSha256,
            encodeSequence(grant.auditSeq),
          ]);
        this.#database.query(
          `INSERT INTO autonomy_session_grant_terminations(
             autonomy_session_uid, ordinal, grant_uid, terminal_kind,
             prior_message_sha256, terminal_message_sha256,
             audit_seq, row_sha256
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
          request.autonomySessionUid,
          ordinal,
          grant.grantUid,
          grant.terminalKind,
          grant.priorSha256,
          grant.terminalSha256,
          encodeSequence(grant.auditSeq),
          rowSha256);
      });
      leaseWitnesses.forEach((lease, ordinal) => {
        const rowSha256 = framedSha256(
          lease.recoveryCancellationRequestSha256 === undefined
            ? "spaces.v1/autonomy-session-lease-invalidation/1"
            : "spaces.v1/autonomy-session-lease-invalidation/2",
          [
            Buffer.from(request.autonomySessionUid, "utf8"),
            Buffer.from(lease.executionLeaseUid, "utf8"),
            Buffer.from(
              `${lease.priorState}\0${lease.terminalState}\0${lease.reasonRef}`,
              "utf8"),
            lease.workerGeneration === undefined
              ? new Uint8Array()
              : encodeSequence(lease.workerGeneration),
            lease.interruptionSha256 ?? new Uint8Array(),
            ...(lease.recoveryCancellationRequestSha256 === undefined
              ? []
              : [
                lease.recoveryCancellationRequestSha256,
                lease.recoveryCleanupProofSha256!,
              ]),
          ]);
        this.#database.query(
          `INSERT INTO autonomy_session_lease_invalidations(
             autonomy_session_uid, ordinal, execution_lease_uid,
             prior_state, terminal_state, reason_ref,
             worker_generation, interruption_sha256,
             recovery_cancellation_request_sha256,
             recovery_cleanup_proof_sha256, row_sha256
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          request.autonomySessionUid,
          ordinal,
          lease.executionLeaseUid,
          lease.priorState,
          lease.terminalState,
          lease.reasonRef,
          lease.workerGeneration === undefined
            ? null
            : encodeSequence(lease.workerGeneration),
          lease.interruptionSha256 ?? null,
          lease.recoveryCancellationRequestSha256 ?? null,
          lease.recoveryCleanupProofSha256 ?? null,
          rowSha256);
      });
      const closedSessionVersion = this.#database.query(
        `UPDATE autonomy_session_versions SET valid_to_audit_seq = ?
         WHERE autonomy_session_uid = ? AND valid_to_audit_seq IS NULL`).run(encodeSequence(endedAudit.seq), request.autonomySessionUid);
      if (closedSessionVersion.changes !== 1) {
        throw new DurableLedgerInvariantError(
          "AutonomySession version close CAS lost");
      }
      this.#database.query(
        `INSERT INTO autonomy_session_versions(
           autonomy_session_uid, valid_from_audit_seq, valid_to_audit_seq,
           state, message, message_sha256
         ) VALUES (?, ?, NULL, ?, ?, ?)`).run(
        request.autonomySessionUid,
        encodeSequence(endedAudit.seq),
        terminal.state,
        terminalBytes,
        terminalSha256);
      const updatedLiveness = this.#database.query(
        `UPDATE autonomy_session_liveness
         SET state = ?, ended_seconds = ?, ended_nanos = ?,
             ended_by_principal_uid = ?, current_message = ?,
             current_message_sha256 = ?, revision_count = revision_count + 1,
             ended_audit_seq = ?, current_audit_seq = ?
         WHERE autonomy_session_uid = ? AND state = ?`).run(
        terminalState,
        Number(cutoffAt.seconds),
        cutoffAt.nanos,
        expired ? null : principalUid,
        terminalBytes,
        terminalSha256,
        encodeSequence(endedAudit.seq),
        encodeSequence(endedAudit.seq),
        request.autonomySessionUid,
        AutonomyState.ACTIVE);
      if (updatedLiveness.changes !== 1) {
        throw new DurableLedgerInvariantError(
          "AutonomySession liveness CAS lost");
      }
      const response = create(RevokeAutonomySessionResponseSchema, {
        session: terminal,
      });
      this.#database.query(
        `INSERT INTO autonomy_stop_results(
           principal_uid, idempotency_key, request_sha256,
           response, autonomy_session_uid
         ) VALUES (?, ?, ?, ?, ?)`).run(
        principalUid,
        request.idempotencyKey,
        requestSha256,
        canonicalProtoBytes(RevokeAutonomySessionResponseSchema, response),
        request.autonomySessionUid);
      return {
        response,
        replayed: false,
        grantAuditEnvelopes,
        leaseCutoffs,
        recoverySuccessorCutoffs,
      };
    });
    try {
      const result = transaction.immediate();
      this.#publishGrantAuditCommit(result.grantAuditEnvelopes);
      for (const commit of deferredCommits) {
        this.#publishCommit(commit.spaceUid, [commit.envelope]);
      }
      for (const commit of deferredCommits) {
        if (commit.attentionSequence !== undefined) {
          this.#publishAttentionChange(commit.attentionSequence);
        }
      }
      return result;
    } catch (error) {
      deferredCommits.length = 0;
      throw normalizeSQLiteError(error);
    }
  }

  materializeExpiredAutonomySessions(
    forceAt: MessageShape<typeof TimestampSchema>,
    at: Date = this.trustedNow()): readonly DurableAutonomySessionEndResult[] {
    const now = timestamp(at);
    if (compareTimestamps(forceAt, now) <= 0) {
      throw new DurableLedgerInvariantError(
        "autonomy expiry interruption deadline is not in the future");
    }
    const due = this.#database.query(
      `SELECT live.autonomy_session_uid, start.approval_ask_uid,
              start.message
       FROM autonomy_session_liveness AS live
       JOIN autonomy_sessions AS start
         ON start.autonomy_session_uid = live.autonomy_session_uid
       WHERE live.state = ? AND (
         live.effective_deadline_seconds < ? OR
         (
           live.effective_deadline_seconds = ? AND
           live.effective_deadline_nanos <= ?
         )
       )
       ORDER BY live.effective_deadline_seconds,
                live.effective_deadline_nanos,
                live.autonomy_session_uid`).all(
      AutonomyState.ACTIVE,
      Number(now.seconds),
      Number(now.seconds),
      now.nanos) as Array<{
      autonomy_session_uid: string;
      approval_ask_uid: string;
      message: SQLiteBlob;
    }>;
    return due.map((row) => {
      const start = decodeStoredCanonical(
        AutonomySessionSchema,
        row.message,
        "stored due AutonomySession start is invalid");
      const ask = readRequired(this.#database, 
        "asks",
        "ask_uid",
        row.approval_ask_uid,
        AskSchema);
      const answer = ask.resolution?.outcome.case === "answer"
        ? ask.resolution.outcome.value
        : undefined;
      if (
        answer === undefined ||
        answer.answeringParticipantUid.length === 0
      ) {
        throw new DurableLedgerInvariantError(
          "due AutonomySession lost its answering participant lineage");
      }
      const deadline = autonomySessionEffectiveDeadline(start);
      return this.endAutonomySessionIdempotent(
        create(RevokeAutonomySessionRequestSchema, {
          autonomySessionUid: row.autonomy_session_uid,
          idempotencyKey: `expiry:${deadline.seconds}:${deadline.nanos}`,
        }),
        start.authorizingPrincipalUid,
        answer.answeringParticipantUid,
        forceAt,
        at,
        true);
    });
  }

  findGrantAuthorizationScope(grantUid: string): { readonly hostWide: true } | { readonly spaceUid: string } | undefined {
    return lg3FindGrantAuthorizationScope(this.#lg3Value(), grantUid);
  }

  findGrant(grantUid: string): Grant | undefined {
    return lg3FindGrant(this.#lg3Value(), grantUid);
  }

  listGrantPage(query: GrantPageQuery): GrantPage {
    return lg3ListGrantPage(this.#lg3Value(), query);
  }

  createGrantIdempotent(
    request: CreateGrantRequest,
    candidateGrantUid: string,
    actor: DurableWorkActor,
    at: Date = this.trustedNow()): DurableGrantMutationResult {
    requireTypedUID(actor.principalUid, "pri", "Grant actor principal_uid");
    requireTypedUID(
      actor.participantUid,
      "prt",
      "Grant actor participant_uid");
    requireTypedUID(candidateGrantUid, "grt", "candidate grant_uid");
    requireUID(request.idempotencyKey, "CreateGrant idempotency_key");
    const normalized = normalizeCreateGrantRequest(request);
    const requestBytes = canonicalProtoBytes(
      CreateGrantRequestSchema,
      normalized);
    const idempotency: DurableIdempotencyKey = {
      principalUid: actor.principalUid,
      method: CREATE_GRANT_METHOD,
      key: request.idempotencyKey,
      requestBytes,
    };
    const expiryDeferredCommits: Array<{
      readonly spaceUid: string;
      readonly envelope: EventEnvelope;
      readonly attentionSequence?: bigint;
    }> = [];
    const transaction = this.#database.transaction(() => {
      const head =
        this.#requireCurrentPrincipalAuthorizationHeadInsideTransaction();
      const actorPrincipal =
        requirePrincipalAuthorizationAtHeadInsideTransaction(this.#database, 
          actor.principalUid,
          head).principal;
      if (actorPrincipal.disabledAt !== undefined) {
        throw new DurableLedgerInvariantError(
          "CreateGrant actor Principal is disabled");
      }
      const actorParticipant = readRequired(this.#database, 
        "participants",
        "participant_uid",
        actor.participantUid,
        ParticipantSchema);
      if (
        actorParticipant.deactivatedAt !== undefined ||
        actorParticipant.principalUid !== actor.principalUid
      ) {
        throw new DurableLedgerInvariantError(
          "CreateGrant actor Participant is inactive or belongs to another Principal");
      }
      const authority = this.#grantEvaluatorAuthority;
      if (authority === undefined) {
        throw new DurableLedgerInvariantError(
          "CreateGrant requires durable Grant evaluator authority");
      }
      const authorize = () => {
        const evaluation = evaluateCurrentGrantSnapshot(
          this.#database,
          authority,
          create(EvaluateGrantRequestSchema, {
            principalUid: actor.principalUid,
            participantUid: actor.participantUid,
            capability: "core.grants/1",
            level: GrantLevel.WRITE,
          }),
          true,
          BigInt(at.getTime()) * 1_000_000n,
        );
        if (evaluation.response.decision !== GrantDecision.ALLOW) {
          throw new DurableLedgerInvariantError(
            evaluation.response.decision === GrantDecision.PROMPT
              ? "CreateGrant authorization requires unavailable PROMPT handling"
              : "CreateGrant actor lacks core.grants/1 WRITE authority");
        }
      };
      authorize();
      const existing = idempotencyRow(this.#database, idempotency);
      if (existing !== null) {
        if (!bytesEqual(existing.request, requestBytes)) {
          throw new DurableLedgerInvariantError(
            "idempotency key was already used with a different request");
        }
        if (existing.result_type !== CreateGrantResponseSchema.typeName) {
          throw new DurableLedgerInvariantError(
            "stored CreateGrant idempotency result type is invalid");
        }
        return {
          response: fromBinary(CreateGrantResponseSchema, existing.result),
          replayed: true,
          created: false,
          grantAuditEnvelopes: [],
        } satisfies DurableGrantMutationResult;
      }

      const precedingExpiry =
        this.#materializeExpiredGrantAuthorityInsideTransaction(
          head.hostUid,
          timestamp(new Date(at.getTime() + 1_000)),
          at,
          expiryDeferredCommits);
      authorize();
      const mutation = upsertGrantInsideTransaction(this.#database, this.#grantAuditEventMaxFrameBytes, {
        normalized,
        candidateGrantUid,
        actor,
        at,
        head,
        authority,
      });
      const grant = mutation.grant;
      const response = create(CreateGrantResponseSchema, { grant });
      insertIdempotencyResult(this.#database, 
        idempotency,
        CreateGrantResponseSchema.typeName,
        canonicalProtoBytes(CreateGrantResponseSchema, response));
      const terminalExpiry =
        this.#materializeExpiredGrantAuthorityInsideTransaction(
          head.hostUid,
          timestamp(new Date(at.getTime() + 1_000)),
          at,
          expiryDeferredCommits);
      const grantExpiry = mergeGrantExpiryResults(
        precedingExpiry,
        terminalExpiry);
      return {
        response,
        replayed: false,
        created: mutation.created,
        grantAuditEnvelopes: [
          ...precedingExpiry.grantAuditEnvelopes,
          mutation.auditEnvelope,
          ...terminalExpiry.grantAuditEnvelopes,
        ],
        grantExpiry,
      } satisfies DurableGrantMutationResult;
    });
    try {
      const result = transaction.immediate();
      this.#publishGrantAuditCommit(result.grantAuditEnvelopes);
      for (const commit of expiryDeferredCommits) {
        this.#publishCommit(commit.spaceUid, [commit.envelope]);
      }
      for (const commit of expiryDeferredCommits) {
        if (commit.attentionSequence !== undefined) {
          this.#publishAttentionChange(commit.attentionSequence);
        }
      }
      return result;
    } catch (error) {
      expiryDeferredCommits.length = 0;
      throw normalizeSQLiteError(error);
    }
  }

  harnessPermissions() { return harnessPermissionOperations(this.#lg3Value(), this.#grantManagementReadEffects()); }

  getGrantEnforced(grantUid: string, actor: DurableWorkActor): ReturnType<typeof getGrantEnforced> {
    return getGrantEnforced(this.#lg3Value(), grantUid, actor, this.#grantManagementReadEffects());
  }

  listGrantsEnforced(query: GrantPageQuery, actor: DurableWorkActor): ReturnType<typeof listGrantsEnforced> {
    return listGrantsEnforced(this.#lg3Value(), query, actor, this.#grantManagementReadEffects());
  }

  authorizePrincipalManagementRead(actor: DurableWorkActor): ReturnType<typeof authorizeHostwideGrantManagementRead> {
    // Fixed Host-wide core.grants/1 READ caller gate; this is not target authorization.
    return authorizeHostwideGrantManagementRead(this.#lg3Value(), actor, this.#grantManagementReadEffects());
  }

  listGrantAuditEnforced(query: GrantAuditPageQuery, actor: DurableWorkActor): ReturnType<typeof listGrantAuditEnforced> {
    return listGrantAuditEnforced(this.#lg3Value(), query, actor, this.#grantManagementReadEffects());
  }

  replayCreateGrantEnforcement(request: CreateGrantRequest, actor: DurableWorkActor): DurableGrantCreationOutcome | undefined {
    return lg3ReplayCreateGrantEnforcement(this.#lg3Value(), request, actor);
  }

  createGrantEnforced(
    request: CreateGrantRequest,
    allocateGrantUid: () => string,
    actor: DurableWorkActor,
    at: Date = this.trustedNow()): DurableGrantCreationOutcome {
    return createGrantEnforced(this.#lg3Value(), request, allocateGrantUid, actor, at, this.#grantManagementReadEffects());
  }

  revokeGrantIdempotent(
    request: RevokeGrantRequest,
    actor: DurableWorkActor,
    forceAt: MessageShape<typeof TimestampSchema>,
    at: Date = this.trustedNow(), profile?: "harness"): DurableGrantRevocationResult {
    requireTypedUID(actor.principalUid, "pri", "Grant actor principal_uid");
    requireTypedUID(
      actor.participantUid,
      "prt",
      "Grant actor participant_uid");
    requireTypedUID(request.grantUid, "grt", "RevokeGrant grant_uid");
    requireUID(request.idempotencyKey, "RevokeGrant idempotency_key");
    timestampScalar(forceAt, "RevokeGrant force_at");
    const cutoffAt = timestamp(at);
    if (
      compareTimestamps(forceAt, cutoffAt) <= 0 ||
      !validInterruptionGrace(cutoffAt, forceAt)
    ) {
      throw new DurableLedgerInvariantError(
        "RevokeGrant interruption deadline is invalid");
    }
    const normalized = clone(RevokeGrantRequestSchema, request);
    const requestBytes = canonicalProtoBytes(
      RevokeGrantRequestSchema,
      normalized);
    const idempotency: DurableIdempotencyKey = {
      principalUid: actor.principalUid,
      method: profile === "harness" ? HARNESS_PERMISSION_REVOKE_METHOD : REVOKE_GRANT_METHOD,
      key: request.idempotencyKey,
      requestBytes,
    };
    const deferredCommits: Array<{
      readonly spaceUid: string;
      readonly envelope: EventEnvelope;
      readonly attentionSequence?: bigint;
    }> = [];
    const transaction = this.#database.transaction(() => {
      if (profile === "harness") requireHarnessPermissionOwnerInsideTransaction(this.#lg3Value(), actor);
      const head =
        this.#requireCurrentPrincipalAuthorizationHeadInsideTransaction();
      const actorPrincipal =
        requirePrincipalAuthorizationAtHeadInsideTransaction(this.#database, 
          actor.principalUid,
          head).principal;
      if (actorPrincipal.disabledAt !== undefined) {
        throw new DurableLedgerInvariantError(
          "RevokeGrant actor Principal is disabled");
      }
      const actorParticipant = readRequired(this.#database, 
        "participants",
        "participant_uid",
        actor.participantUid,
        ParticipantSchema);
      if (
        actorParticipant.deactivatedAt !== undefined ||
        actorParticipant.principalUid !== actor.principalUid
      ) {
        throw new DurableLedgerInvariantError(
          "RevokeGrant actor Participant is inactive or belongs to another Principal");
      }
      const authority = this.#grantEvaluatorAuthority;
      if (authority === undefined) {
        throw new DurableLedgerInvariantError(
          "RevokeGrant requires durable Grant evaluator authority");
      }
      const existing = idempotencyRow(this.#database, idempotency);
      if (profile !== "harness" || existing !== null) {
        const refusal = authorizeGrantRevocationInsideTransaction(this.#lg3Value(), actor, at, profile);
        if (refusal !== undefined) return refusal;
      }
      if (existing !== null) {
        if (profile === "harness") requireHarnessRevokeTargetInsideTransaction(this.#database, request.grantUid, actor.principalUid);
        if (!bytesEqual(existing.request, requestBytes)) {
          throw new DurableLedgerInvariantError(
            "idempotency key was already used with a different request");
        }
        if (existing.result_type !== RevokeGrantResponseSchema.typeName) {
          throw new DurableLedgerInvariantError(
            "stored RevokeGrant idempotency result type is invalid");
        }
        const response = decodeStoredCanonical(
            RevokeGrantResponseSchema,
            existing.result,
            "stored RevokeGrant response is invalid");
        if (profile === "harness" && (!response.grant || response.grant.grantUid !== request.grantUid || !isHarnessExecutionGrant(response.grant, actor.principalUid))) {
          throw new DurableLedgerInvariantError("Stored Grant is outside the harness permission profile");
        }
        const cutoffs =
          this.#replayGrantRevocationCutoffsInsideTransaction(
            request.grantUid,
            at);
        return {
          response,
          replayed: true,
          grantAuditEnvelopes: [] as EventEnvelope[],
          leaseCutoffs: cutoffs.leaseCutoffs,
          recoverySuccessorCutoffs: cutoffs.recoverySuccessorCutoffs,
          pendingGenerationTeardowns:
            this.listPendingGrantGenerationTeardowns().filter(
              (teardown) => teardown.grantUid === request.grantUid),
        } satisfies DurableGrantRevocationResult;
      }

      const precedingExpiry =
        this.#materializeExpiredGrantAuthorityInsideTransaction(
          head.hostUid,
          forceAt,
          at,
          deferredCommits);
      const preceding = [...precedingExpiry.grantAuditEnvelopes];
      const expiredRefusal = authorizeGrantRevocationInsideTransaction(this.#lg3Value(), actor, at, profile, precedingExpiry);
      if (expiredRefusal !== undefined) return expiredRefusal;
      if (profile === "harness") requireHarnessRevokeTargetInsideTransaction(this.#database, request.grantUid, actor.principalUid);
      const row = this.#database.query(
        `SELECT message, message_sha256, terminal_kind
         FROM grants WHERE grant_uid = ?`).get(request.grantUid) as {
        message: SQLiteBlob;
        message_sha256: SQLiteBlob;
        terminal_kind: number | null;
      } | null;
      if (row === null) {
        throw new DurableLedgerInvariantError("Grant not found");
      }
      const current = decodeStoredCanonical(
        GrantSchema,
        row.message,
        "stored RevokeGrant target is invalid");
      if (
        current.grantUid !== request.grantUid ||
        !bytesEqual(row.message_sha256, sha256(row.message))
      ) {
        throw new DurableLedgerInvariantError(
          "stored RevokeGrant target projection is invalid");
      }
      if (row.terminal_kind !== null) {
        const response = create(RevokeGrantResponseSchema, {
          grant: current,
        });
        insertIdempotencyResult(this.#database, 
          idempotency,
          RevokeGrantResponseSchema.typeName,
          canonicalProtoBytes(RevokeGrantResponseSchema, response));
        return {
          response,
          replayed: false,
          grantAuditEnvelopes: preceding,
          leaseCutoffs: [] as ExecutionLeaseInterruptionResult[],
          recoverySuccessorCutoffs:
            [] as RecoverySuccessorCancellationResult[],
          pendingGenerationTeardowns:
            [] as GrantGenerationTeardownRequest[],
          ...(precedingExpiry.expiredGrantUids.length === 0
            ? {}
            : { precedingExpiry }),
        } satisfies DurableGrantRevocationResult;
      }

      const leaseRows = this.#database.query(
        `SELECT lease.execution_lease_uid, lease.state, lease.message
         FROM execution_lease_authorizing_grants AS dependency
         JOIN execution_leases AS lease
           ON lease.execution_lease_uid = dependency.execution_lease_uid
         WHERE dependency.grant_uid = ?
           AND lease.state IN (?, ?)
         ORDER BY lease.execution_lease_uid`).all(
        request.grantUid,
        ExecutionLeaseState.ISSUED,
        ExecutionLeaseState.CONSUMED) as Array<{
        execution_lease_uid: string;
        state: number;
        message: SQLiteBlob;
      }>;
      const prepared = leaseRows.map((leaseRow) => {
        const lease = decodeStoredCanonical(
          ExecutionLeaseSchema,
          leaseRow.message,
          "RevokeGrant dependent ExecutionLease is invalid");
        validateAgentTurnLeaseShape(lease);
        if (
          lease.executionLeaseUid !== leaseRow.execution_lease_uid ||
          !lease.authorizingGrantUids.includes(request.grantUid)
        ) {
          throw new DurableLedgerInvariantError(
            "RevokeGrant dependency projection is invalid");
        }
        const state = leaseRow.state as
          | ExecutionLeaseState.ISSUED
          | ExecutionLeaseState.CONSUMED;
        const workerGeneration = this.findExecutionLeaseWorkerGeneration(
          lease.executionLeaseUid);
        const recovery =
          state === ExecutionLeaseState.ISSUED &&
          lease.predecessorExecutionLeaseUid !== undefined &&
          !isPreconsumeBudgetReplacement(this.#database, lease);
        const recoveryProof = recovery
          ? this.findRecoverySuccessorCleanupProof(lease.executionLeaseUid)
          : undefined;
        if (recovery && recoveryProof === undefined) {
          throw new DurableLedgerInvariantError(
            "RevokeGrant recovery successor cutoff lacks cleanup proof");
        }
        if (
          state === ExecutionLeaseState.CONSUMED &&
          workerGeneration === undefined
        ) {
          throw new DurableLedgerInvariantError(
            "RevokeGrant consumed lease cutoff lacks Worker generation");
        }
        return {
          lease,
          state,
          workerGeneration,
          recoveryProof,
        };
      });

      const terminal = clone(GrantSchema, current);
      terminal.revokedAt = cutoffAt;
      terminal.revokedByPrincipalUid = actor.principalUid;
      const auditEnvelope = appendGrantAuditInsideTransaction(this.#database, this.#grantAuditEventMaxFrameBytes, 
        head.hostUid,
        create(GrantAuditEventSchema, {
          kind: {
            case: "grantRevoked",
            value: create(GrantRevokedSchema, { grant: terminal }),
          },
        }),
        actor.principalUid,
        actor.participantUid,
        at);
      const terminalBytes = canonicalProtoBytes(GrantSchema, terminal);
      const terminalSha256 = sha256(terminalBytes);
      const auditSeq = encodeSequence(auditEnvelope.seq);
      const closed = this.#database.query(
        `UPDATE grant_versions SET valid_to_audit_seq = ?
         WHERE grant_uid = ? AND valid_to_audit_seq IS NULL`).run(auditSeq, request.grantUid);
      if (closed.changes !== 1) {
        throw new DurableLedgerInvariantError(
          "RevokeGrant version close CAS lost");
      }
      this.#database.query(
        `INSERT INTO grant_versions(
           grant_uid, valid_from_audit_seq, valid_to_audit_seq,
           message, message_sha256
         ) VALUES (?, ?, NULL, ?, ?)`).run(request.grantUid, auditSeq, terminalBytes, terminalSha256);
      const updated = this.#database.query(
        `UPDATE grants
         SET message = ?, message_sha256 = ?, revoked = 1,
             terminal_audit_seq = ?, terminal_kind = 1,
             current_audit_seq = ?
         WHERE grant_uid = ? AND terminal_audit_seq IS NULL`).run(
        terminalBytes,
        terminalSha256,
        auditSeq,
        auditSeq,
        request.grantUid);
      if (updated.changes !== 1) {
        throw new DurableLedgerInvariantError(
          "RevokeGrant terminal CAS lost");
      }

      const leaseCutoffs: ExecutionLeaseInterruptionResult[] = [];
      const recoverySuccessorCutoffs: RecoverySuccessorCancellationResult[] =
        [];
      const witnesses: Array<{
        readonly executionLeaseUid: string;
        readonly priorState: ExecutionLeaseState.ISSUED |
          ExecutionLeaseState.CONSUMED;
        readonly workerGeneration?: bigint;
        readonly interruptionSha256?: Uint8Array;
        readonly recoveryCancellationRequestSha256?: Uint8Array;
        readonly recoveryCleanupProofSha256?: Uint8Array;
      }> = [];
      for (const dependent of prepared) {
        if (dependent.recoveryProof !== undefined) {
          const recovery =
            this.#cancelRecoverySuccessorWithProofInsideTransaction(
              {
                successorExecutionLeaseUid:
                  dependent.lease.executionLeaseUid,
                cleanupProofSha256: dependent.recoveryProof.proofSha256,
                requestingParticipantUid: actor.participantUid,
                state: ExecutionLeaseState.REVOKED,
                reasonRef: "grant_revoked",
                idempotencyKey:
                  `grant-revoke:${request.grantUid}:${
                    dependent.lease.executionLeaseUid
                  }`,
              },
              at);
          if (recovery.envelope !== undefined) {
            deferredCommits.push({
              spaceUid: recovery.agentSession.spaceUid,
              envelope: recovery.envelope,
              ...(recovery.attentionSequence === undefined
                ? {}
                : { attentionSequence: recovery.attentionSequence }),
            });
          }
          recoverySuccessorCutoffs.push(recovery);
          witnesses.push({
            executionLeaseUid: dependent.lease.executionLeaseUid,
            priorState: dependent.state,
            ...(dependent.workerGeneration === undefined
              ? {}
              : { workerGeneration: dependent.workerGeneration }),
            recoveryCancellationRequestSha256:
              recovery.cancellationRequestSha256,
            recoveryCleanupProofSha256: recovery.cleanupProofSha256,
          });
          continue;
        }
        const cutoff = this.beginAgentTurnExecutionLeaseInterruption(
          create(RevokeExecutionLeaseRequestSchema, {
            executionLeaseUid: dependent.lease.executionLeaseUid,
            reasonRef: "grant_revoked",
          }),
          ExecutionLeaseState.REVOKED,
          dependent.workerGeneration,
          dependent.state === ExecutionLeaseState.CONSUMED
            ? forceAt
            : undefined,
          at,
          {
            requestingParticipantUid: actor.participantUid,
            deferPublish: true,
          });
        if (cutoff.deferredCommit !== undefined) {
          deferredCommits.push(cutoff.deferredCommit);
        }
        leaseCutoffs.push(cutoff);
        witnesses.push({
          executionLeaseUid: dependent.lease.executionLeaseUid,
          priorState: dependent.state,
          ...(dependent.workerGeneration === undefined
            ? {}
            : { workerGeneration: dependent.workerGeneration }),
          ...(cutoff.interruptionSha256 === undefined
            ? {}
            : { interruptionSha256: cutoff.interruptionSha256 }),
        });
      }
      const witnessDigests = witnesses.map((witness) =>
        framedSha256(
          witness.recoveryCancellationRequestSha256 === undefined
            ? "spaces.v1/grant-revocation-lease-cutoff/1"
            : "spaces.v1/grant-revocation-lease-cutoff/2",
          [
            Buffer.from(request.grantUid, "utf8"),
            Buffer.from(witness.executionLeaseUid, "utf8"),
            Buffer.from(
              `${witness.priorState}\0${ExecutionLeaseState.REVOKED}`,
              "utf8"),
            witness.workerGeneration === undefined
              ? new Uint8Array()
              : encodeSequence(witness.workerGeneration),
            witness.interruptionSha256 ?? new Uint8Array(),
            ...(witness.recoveryCancellationRequestSha256 === undefined
              ? []
              : [
                witness.recoveryCancellationRequestSha256,
                witness.recoveryCleanupProofSha256!,
              ]),
          ])
      );
      const leaseSetSha256 = framedSha256(
        "spaces.v1/grant-revocation-lease-set/1",
        witnessDigests);
      const revocationSha256 = framedSha256(
        "spaces.v1/grant-revocation/1",
        [
          Buffer.from(request.grantUid, "utf8"),
          terminalSha256,
          auditSeq,
          canonicalProtoBytes(TimestampSchema, cutoffAt),
          Buffer.from(actor.principalUid, "utf8"),
          Buffer.from(actor.participantUid, "utf8"),
          leaseSetSha256,
        ]);
      this.#database.query(
        `INSERT INTO grant_revocation_batches(
           grant_uid, audit_seq, actor_principal_uid,
           actor_participant_uid, cutoff_at, terminal_grant_sha256,
           lease_count, lease_set_sha256, revocation_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        request.grantUid,
        auditSeq,
        actor.principalUid,
        actor.participantUid,
        canonicalProtoBytes(TimestampSchema, cutoffAt),
        terminalSha256,
        witnesses.length,
        leaseSetSha256,
        revocationSha256);
      witnesses.forEach((witness, ordinal) => {
        this.#database.query(
          `INSERT INTO grant_revocation_lease_cutoffs(
             grant_uid, ordinal, execution_lease_uid,
             prior_state, terminal_state, worker_generation,
             interruption_sha256,
             recovery_cancellation_request_sha256,
             recovery_cleanup_proof_sha256, row_sha256
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          request.grantUid,
          ordinal,
          witness.executionLeaseUid,
          witness.priorState,
          ExecutionLeaseState.REVOKED,
          witness.workerGeneration === undefined
            ? null
            : encodeSequence(witness.workerGeneration),
          witness.interruptionSha256 ?? null,
          witness.recoveryCancellationRequestSha256 ?? null,
          witness.recoveryCleanupProofSha256 ?? null,
          witnessDigests[ordinal]!);
      });
      const pendingGenerationTeardowns: GrantGenerationTeardownRequest[] = [];
      for (const witness of witnesses) {
        if (
          witness.priorState !== ExecutionLeaseState.ISSUED ||
          witness.workerGeneration === undefined ||
          witness.recoveryCancellationRequestSha256 !== undefined
        ) {
          continue;
        }
        const teardownRequestSha256 = framedSha256(
          "spaces.v1/grant-generation-teardown-request/1",
          [
            Buffer.from(request.grantUid, "utf8"),
            Buffer.from(witness.executionLeaseUid, "utf8"),
            encodeSequence(witness.workerGeneration),
            revocationSha256,
          ]);
        this.#database.query(
          `INSERT INTO grant_generation_teardowns(
             execution_lease_uid, grant_uid, worker_generation,
             revocation_sha256, request_sha256,
             native_proof, observed_at, confirmed_at, receipt_sha256
           ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`).run(
          witness.executionLeaseUid,
          request.grantUid,
          encodeSequence(witness.workerGeneration),
          revocationSha256,
          teardownRequestSha256);
        pendingGenerationTeardowns.push({
          grantUid: request.grantUid,
          executionLeaseUid: witness.executionLeaseUid,
          workerGeneration: witness.workerGeneration,
          revocationSha256,
          requestSha256: teardownRequestSha256,
        });
      }
      const response = create(RevokeGrantResponseSchema, { grant: terminal });
      insertIdempotencyResult(this.#database, 
        idempotency,
        RevokeGrantResponseSchema.typeName,
        canonicalProtoBytes(RevokeGrantResponseSchema, response));
      return {
        response,
        replayed: false,
        grantAuditEnvelopes: [...preceding, auditEnvelope],
        leaseCutoffs,
        recoverySuccessorCutoffs,
        pendingGenerationTeardowns,
        ...(precedingExpiry.expiredGrantUids.length === 0
          ? {}
          : { precedingExpiry }),
      } satisfies DurableGrantRevocationResult;
    });
    try {
      const result = transaction.immediate();
      this.#publishGrantAuditCommit(result.grantAuditEnvelopes);
      for (const commit of deferredCommits) {
        this.#publishCommit(commit.spaceUid, [commit.envelope]);
      }
      for (const commit of deferredCommits) {
        if (commit.attentionSequence !== undefined) {
          this.#publishAttentionChange(commit.attentionSequence);
        }
      }
      if (result instanceof HarnessPermissionManagementDenied) throw result;
      return result;
    } catch (error) {
      deferredCommits.length = 0;
      throw normalizeSQLiteError(error);
    }
  }

  #replayGrantRevocationCutoffsInsideTransaction(
    grantUid: string,
    at: Date): {
    readonly leaseCutoffs: readonly ExecutionLeaseInterruptionResult[];
    readonly recoverySuccessorCutoffs:
      readonly RecoverySuccessorCancellationResult[];
  } {
    const batch = this.#database.query(
      `SELECT actor_participant_uid
       FROM grant_revocation_batches WHERE grant_uid = ?`).get(grantUid) as { actor_participant_uid: string } | null;
    if (batch === null) {
      return {
        leaseCutoffs: [],
        recoverySuccessorCutoffs: [],
      };
    }
    const rows = this.#database.query(
      `SELECT execution_lease_uid, prior_state, worker_generation,
              recovery_cleanup_proof_sha256
       FROM grant_revocation_lease_cutoffs
       WHERE grant_uid = ? ORDER BY ordinal`).all(grantUid) as Array<{
      execution_lease_uid: string;
      prior_state: number;
      worker_generation: SQLiteBlob | null;
      recovery_cleanup_proof_sha256: SQLiteBlob | null;
    }>;
    const leaseCutoffs: ExecutionLeaseInterruptionResult[] = [];
    const recoverySuccessorCutoffs: RecoverySuccessorCancellationResult[] = [];
    for (const row of rows) {
      if (row.recovery_cleanup_proof_sha256 !== null) {
        recoverySuccessorCutoffs.push(
          this.#cancelRecoverySuccessorWithProofInsideTransaction(
            {
              successorExecutionLeaseUid: row.execution_lease_uid,
              cleanupProofSha256:
                Uint8Array.from(row.recovery_cleanup_proof_sha256),
              requestingParticipantUid: batch.actor_participant_uid,
              state: ExecutionLeaseState.REVOKED,
              reasonRef: "grant_revoked",
              idempotencyKey:
                `grant-revoke:${grantUid}:${row.execution_lease_uid}`,
            },
            at));
        continue;
      }
      const stored = this.findExecutionLeaseInterruption(
        row.execution_lease_uid);
      if (
        row.prior_state === ExecutionLeaseState.CONSUMED &&
        stored === undefined
      ) {
        throw new DurableLedgerInvariantError(
          "stored RevokeGrant replay lost its interruption");
      }
      leaseCutoffs.push(this.beginAgentTurnExecutionLeaseInterruption(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: row.execution_lease_uid,
          reasonRef: "grant_revoked",
        }),
        ExecutionLeaseState.REVOKED,
        row.worker_generation === null
          ? undefined
          : decodeSequence(row.worker_generation),
        stored?.interruption.forceAt,
        at,
        {
          requestingParticipantUid: batch.actor_participant_uid,
          deferPublish: true,
        }));
    }
    return { leaseCutoffs, recoverySuccessorCutoffs };
  }

  #replayAutonomySessionCutoffsInsideTransaction(
    autonomySessionUid: string,
    at: Date,
    deferredCommits: Array<{
      readonly spaceUid: string;
      readonly envelope: EventEnvelope;
      readonly attentionSequence?: bigint;
    }>): {
    readonly leaseCutoffs: readonly ExecutionLeaseInterruptionResult[];
    readonly recoverySuccessorCutoffs:
      readonly RecoverySuccessorCancellationResult[];
  } {
    const ending = this.#database.query(
      `SELECT actor_participant_uid
       FROM autonomy_session_endings WHERE autonomy_session_uid = ?`).get(autonomySessionUid) as {
      actor_participant_uid: string | null;
    } | null;
    if (ending === null) {
      return {
        leaseCutoffs: [],
        recoverySuccessorCutoffs: [],
      };
    }
    const rows = this.#database.query(
      `SELECT execution_lease_uid, prior_state, terminal_state, reason_ref,
              worker_generation, recovery_cleanup_proof_sha256
       FROM autonomy_session_lease_invalidations
       WHERE autonomy_session_uid = ? ORDER BY ordinal`).all(autonomySessionUid) as Array<{
      execution_lease_uid: string;
      prior_state: number;
      terminal_state: number;
      reason_ref: string;
      worker_generation: SQLiteBlob | null;
      recovery_cleanup_proof_sha256: SQLiteBlob | null;
    }>;
    const leaseCutoffs: ExecutionLeaseInterruptionResult[] = [];
    const recoverySuccessorCutoffs: RecoverySuccessorCancellationResult[] = [];
    for (const row of rows) {
      if (
        row.terminal_state !== ExecutionLeaseState.REVOKED &&
        row.terminal_state !== ExecutionLeaseState.EXPIRED
      ) {
        throw new DurableLedgerInvariantError(
          "stored autonomy Stop replay has an invalid terminal lease state");
      }
      if (row.recovery_cleanup_proof_sha256 !== null) {
        const recovery =
          this.#cancelRecoverySuccessorWithProofInsideTransaction(
            {
              successorExecutionLeaseUid: row.execution_lease_uid,
              cleanupProofSha256:
                Uint8Array.from(row.recovery_cleanup_proof_sha256),
              ...(ending.actor_participant_uid === null
                ? { systemAttributed: true as const }
                : {
                  requestingParticipantUid:
                    ending.actor_participant_uid,
                }),
              state: row.terminal_state,
              reasonRef: row.reason_ref,
              idempotencyKey:
                `autonomy-cutoff:${autonomySessionUid}:${
                  row.execution_lease_uid
                }`,
            },
            at);
        if (recovery.envelope !== undefined) {
          deferredCommits.push({
            spaceUid: recovery.agentSession.spaceUid,
            envelope: recovery.envelope,
          });
        }
        recoverySuccessorCutoffs.push(recovery);
        continue;
      }
      const stored = this.findExecutionLeaseInterruption(
        row.execution_lease_uid);
      if (
        row.prior_state === ExecutionLeaseState.CONSUMED &&
        stored === undefined
      ) {
        throw new DurableLedgerInvariantError(
          "stored autonomy Stop replay lost its interruption");
      }
      const cutoff = this.beginAgentTurnExecutionLeaseInterruption(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: row.execution_lease_uid,
          reasonRef: row.reason_ref,
        }),
        row.terminal_state,
        row.worker_generation === null
          ? undefined
          : decodeSequence(row.worker_generation),
        stored?.interruption.forceAt,
        at,
        {
          ...(ending.actor_participant_uid !== null &&
              row.reason_ref === "autonomy_stopped"
            ? {
              requestingParticipantUid:
                ending.actor_participant_uid,
            }
            : {}),
          deferPublish: true,
        });
      if (cutoff.deferredCommit !== undefined) {
        deferredCommits.push(cutoff.deferredCommit);
      }
      leaseCutoffs.push(cutoff);
    }
    return { leaseCutoffs, recoverySuccessorCutoffs };
  }

  /**
   * Compatibility-only envelope projection for callers that have proved no
   * live lease dependency. Runtime enforcement must use the rich authority
   * materializer so cutoff delivery cannot be discarded.
   */
  materializeExpiredGrants(
    at: Date = this.trustedNow()): readonly EventEnvelope[] {
    const transaction = this.#database.transaction(() => {
      const head = this.#database.query(
        "SELECT host_uid FROM grant_audit_heads WHERE singleton = 1").get() as { host_uid: string } | null;
      if (head === null) {
        const due = this.#database.query(
          `SELECT 1 FROM grants
           WHERE terminal_audit_seq IS NULL
             AND expires_seconds IS NOT NULL
           LIMIT 1`).get();
        if (due !== null) {
          throw new DurableLedgerInvariantError(
            "due Grant lacks its audit Host");
        }
        return [] as readonly EventEnvelope[];
      }
      return this.#materializeExpiredGrantsInsideTransaction(
        head.host_uid,
        at);
    });
    try {
      const envelopes = transaction.immediate();
      this.#publishGrantAuditCommit(envelopes);
      return envelopes;
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  /**
   * Returns the earliest live temporal-authority deadline without filtering
   * against wall time. Autonomy wins an exact tie so the continuous owner can
   * preserve linked session-before-Grant terminalization.
   */
  nextAuthorityExpiryDeadline(): DurableAuthorityExpiryDeadline | undefined {
    return lg3NextAuthorityExpiryDeadline(this.#lg3Value());
  }

  materializeExpiredGrantAuthority(
    forceAt: MessageShape<typeof TimestampSchema>,
    at: Date = this.trustedNow()): DurableGrantExpiryResult {
    const cutoffAt = timestamp(at);
    if (
      compareTimestamps(forceAt, cutoffAt) <= 0 ||
      !validInterruptionGrace(cutoffAt, forceAt)
    ) {
      throw new DurableLedgerInvariantError(
        "Grant expiry interruption deadline is invalid");
    }
    const deferredCommits: Array<{
      readonly spaceUid: string;
      readonly envelope: EventEnvelope;
      readonly attentionSequence?: bigint;
    }> = [];
    const transaction = this.#database.transaction(() => {
      const head = this.#database.query(
        "SELECT host_uid FROM grant_audit_heads WHERE singleton = 1").get() as { host_uid: string } | null;
      if (head === null) {
        const due = this.#database.query(
          `SELECT 1 FROM grants
           WHERE terminal_audit_seq IS NULL
             AND expires_seconds IS NOT NULL
           LIMIT 1`).get();
        if (due !== null) {
          throw new DurableLedgerInvariantError(
            "due Grant lacks its audit Host");
        }
        return {
          grantAuditEnvelopes: [],
          expiredGrantUids: [],
          leaseCutoffs: [],
          recoverySuccessorCutoffs: [],
          pendingGenerationTeardowns: [],
        } satisfies DurableGrantExpiryResult;
      }
      return this.#materializeExpiredGrantAuthorityInsideTransaction(
        head.host_uid,
        forceAt,
        at,
        deferredCommits);
    });
    try {
      const result = transaction.immediate();
      this.#publishGrantAuditCommit(result.grantAuditEnvelopes);
      for (const commit of deferredCommits) {
        this.#publishCommit(commit.spaceUid, [commit.envelope]);
      }
      for (const commit of deferredCommits) {
        if (commit.attentionSequence !== undefined) {
          this.#publishAttentionChange(commit.attentionSequence);
        }
      }
      return result;
    } catch (error) {
      deferredCommits.length = 0;
      throw normalizeSQLiteError(error);
    }
  }

  #grantManagementReadEffects(): GrantManagementReadEffects {
    return this.#k.grantManagementReadEffects((hostUid, forceAt, at, commits) =>
      this.#materializeExpiredGrantAuthorityInsideTransaction(hostUid, forceAt, at, commits));
  }

  #materializeExpiredGrantAuthorityInsideTransaction(
    hostUid: string,
    forceAt: MessageShape<typeof TimestampSchema>,
    at: Date,
    deferredCommits: Array<{
      readonly spaceUid: string;
      readonly envelope: EventEnvelope;
      readonly attentionSequence?: bigint;
    }>): DurableGrantExpiryResult {
    return materializeExpiredGrantAuthorityInsideTransaction({
      database: this.#database,
      grantAuditEventMaxFrameBytes: this.#grantAuditEventMaxFrameBytes,
      findExecutionLeaseWorkerGeneration: (uid) => this.findExecutionLeaseWorkerGeneration(uid),
      findRecoverySuccessorCleanupProof: (uid) => this.findRecoverySuccessorCleanupProof(uid),
      cancelRecoverySuccessorWithProofInsideTransaction: (request, at) =>
        this.#cancelRecoverySuccessorWithProofInsideTransaction(request, at),
      beginAgentTurnExecutionLeaseInterruption: (...args) =>
        this.beginAgentTurnExecutionLeaseInterruption(...args),
    }, hostUid, forceAt, at, deferredCommits);
  }

  #materializeExpiredGrantsInsideTransaction(
    hostUid: string,
    at: Date): readonly EventEnvelope[] {
    const observedAt = timestamp(at);
    const due = this.#database.query(
      `SELECT grant_uid, message, message_sha256,
              expires_seconds, expires_nanos
       FROM grants
       WHERE terminal_audit_seq IS NULL
         AND expires_seconds IS NOT NULL
         AND (
           expires_seconds < ? OR
           (expires_seconds = ? AND expires_nanos <= ?)
         )
       ORDER BY expires_seconds, expires_nanos, grant_uid COLLATE BINARY`).all(
      Number(observedAt.seconds),
      Number(observedAt.seconds),
      observedAt.nanos) as Array<{
      grant_uid: string;
      message: SQLiteBlob;
      message_sha256: SQLiteBlob;
      expires_seconds: number;
      expires_nanos: number;
    }>;
    for (const row of due) {
      const grant = decodeStoredCanonical(
        GrantSchema,
        row.message,
        "stored due Grant is invalid");
      if (
        grant.grantUid !== row.grant_uid ||
        grant.revokedAt !== undefined ||
        grant.expiresAt === undefined ||
        Number(grant.expiresAt.seconds) !== row.expires_seconds ||
        grant.expiresAt.nanos !== row.expires_nanos ||
        compareTimestamps(grant.expiresAt, observedAt) > 0 ||
        !bytesEqual(row.message_sha256, sha256(row.message))
      ) {
        throw new DurableLedgerInvariantError(
          "due Grant expiry projection is invalid");
      }
      const liveDependency = this.#database.query(
        `SELECT lease.execution_lease_uid
         FROM execution_lease_authorizing_grants AS dependency
         JOIN execution_leases AS lease
           ON lease.execution_lease_uid = dependency.execution_lease_uid
         WHERE dependency.grant_uid = ?
           AND lease.state IN (?, ?)
         ORDER BY lease.execution_lease_uid
         LIMIT 1`).get(
        grant.grantUid,
        ExecutionLeaseState.ISSUED,
        ExecutionLeaseState.CONSUMED) as { execution_lease_uid: string } | null;
      if (liveDependency !== null) {
        throw new DurableLedgerInvariantError(
          "Grant expiry with live ExecutionLease authority requires atomic cutoff");
      }
    }
    if (due.length === 0) return [];
    const deferredCommits: Array<{
      readonly spaceUid: string;
      readonly envelope: EventEnvelope;
      readonly attentionSequence?: bigint;
    }> = [];
    const result = this.#materializeExpiredGrantAuthorityInsideTransaction(
      hostUid,
      timestamp(new Date(at.getTime() + 1_000)),
      at,
      deferredCommits);
    if (
      result.leaseCutoffs.length !== 0 ||
      result.recoverySuccessorCutoffs.length !== 0 ||
      result.pendingGenerationTeardowns.length !== 0 ||
      deferredCommits.length !== 0
    ) {
      throw new DurableLedgerInvariantError(
        "envelope-only Grant expiry produced authority-loss delivery");
    }
    return result.grantAuditEnvelopes;
  }

  #recordWorkStartPromptInsideTransaction(input: {
    readonly idempotency: DurableIdempotencyKey;
    readonly requestBytes: Uint8Array;
    readonly workItem: WorkItem;
    readonly actor: DurableWorkActor;
    readonly evaluatedAt: MessageShape<typeof TimestampSchema>;
    readonly at: Date;
    readonly evaluatorRevisionSha256: Uint8Array;
    readonly grantAuditAsOf: bigint;
    readonly grantSetSha256: Uint8Array;
    readonly principalAuthorizationHead: PrincipalAuthorizationHead;
    readonly actorPrincipal: DurablePrincipalAuthorizationSnapshot;
    readonly actorContext: MessageShape<typeof EvaluateGrantRequestSchema>;
    readonly actorResponse: MessageShape<typeof EvaluateGrantResponseSchema>;
    readonly execution?: {
      readonly principal: DurablePrincipalAuthorizationSnapshot;
      readonly context: MessageShape<typeof EvaluateGrantRequestSchema>;
      readonly response: MessageShape<typeof EvaluateGrantResponseSchema>;
    };
    readonly candidateAskUid: string;
    readonly challengeNonce: Uint8Array;
    readonly precedingGrantAuditEnvelopes: readonly EventEnvelope[];
    readonly retry?: {
      readonly actionSha256: Uint8Array;
      readonly evaluationIndex: number;
      readonly actorOnceAuthorizationSha256?: Uint8Array;
    };
  }): Extract<DurableEligibleManualWorkAttemptOutcome, {
    readonly case: "prompted";
  }> {
    return lg3RecordWorkStartPromptInsideTransaction(this.#lg3Value(), input);
  }

  #expireAutonomyAskInsideTransaction(ask: Ask, _observingParticipantUid: string, at: Date): {
    readonly ask: Ask;
    readonly envelopes: readonly EventEnvelope[];
    readonly grantAuditEnvelopes: readonly EventEnvelope[];
    readonly attentionSequence: bigint;
  } {
    return lg3ExpireAutonomyAskInsideTransaction(this.#lg3Value(), ask, _observingParticipantUid, at);
  }

  materializeExpiredBudgetAsks(
    at: Date = this.trustedNow()): readonly Ask[] {
    const atTimestamp = timestamp(at);
    const due = this.#database.query(
      `SELECT ask_uid FROM ask_expiry_schedule
       WHERE resolved_seq IS NULL
         AND (
           expires_seconds < ?
           OR (expires_seconds = ? AND expires_nanos <= ?)
         )
       ORDER BY expires_seconds, expires_nanos, ask_uid`).all(
      Number(atTimestamp.seconds),
      Number(atTimestamp.seconds),
      atTimestamp.nanos) as Array<{ ask_uid: string }>;
    const expired: Ask[] = [];
    for (const row of due) {
      const transaction = this.#database.transaction(() => {
        const ask = readRequired(this.#database, 
          "asks",
          "ask_uid",
          row.ask_uid,
          AskSchema);
        if (
          ask.state !== AskState.PENDING ||
          ask.kind !== AskKind.BUDGET
        ) {
          return undefined;
        }
        return expireBlockedBudgetAskInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, ask, at);
      });
      const result = transaction.immediate();
      if (result === undefined) continue;
      this.#publishCommit(result.ask.spaceUid, result.envelopes);
      expired.push(result.ask);
    }
    return expired;
  }

  findTurnView(turnUid: string): TurnView | undefined {
    return lg3FindTurnView(this.#lg3Value(), turnUid);
  }

  findTurnSpaceUid(turnUid: string): string | undefined {
    return lg3FindTurnSpaceUid(this.#lg3Value(), turnUid);
  }

  conversationAt(spaceUid: string, sequence: bigint): DurableConversationProjection {
    return lg3ConversationAt(this.#lg3Value(), spaceUid, sequence);
  }

  #validateArtifactLimits(spaceUid: string, sizeBytes: bigint, limits: DurableArtifactLimits, contentSha256: Uint8Array): void {
    return lg3ValidateArtifactLimits(this.#lg3Value(), spaceUid, sizeBytes, limits, contentSha256);
  }

  #insertBundleImportInsideTransaction(
    records: ReturnType<typeof materializeVerifiedBundleImportPlanSources>["records"],
    restoration: ReturnType<typeof materializeVerifiedBundleImportPlanSources>["restoration"],
    limits: DurableBundleImportLimits) {
    const spaceUid = records.space.spaceUid;
    if (this.#database.query("SELECT 1 FROM spaces WHERE space_uid = ?").get(spaceUid) !== null) {
      throw new DurableBundleSpaceCollisionError(spaceUid);
    }
    if (limits.maxArtifactBytes < 1n || (limits.quotaBytes !== undefined && limits.quotaBytes < 0n)) {
      throw new DurableLedgerInvariantError("Bundle Artifact limits are invalid");
    }
    for (const record of records.artifacts) {
      for (const version of record.versions) {
        if (
          !version.contentEvicted &&
          (version.sizeBytes > BigInt(Number.MAX_SAFE_INTEGER) ||
            version.sizeBytes > limits.maxArtifactBytes)
        ) throw new DurableLedgerInvariantError("Bundle ArtifactVersion exceeds supported limits");
      }
    }
    const retainedBytes = records.contentBlobs.reduce(
      (total, blob) => total + blob.sizeBytes,
      0n);
    if (limits.quotaBytes !== undefined && retainedBytes > limits.quotaBytes) {
      throw new DurableArtifactQuotaError(spaceUid, limits.quotaBytes, 0n, retainedBytes);
    }
    this.#database.query("INSERT INTO spaces(space_uid, message) VALUES (?, ?)")
      .run(spaceUid, toBinary(SpaceSchema, records.space));
    this.#database.query("INSERT INTO stream_heads(space_uid, last_seq) VALUES (?, ?)")
      .run(spaceUid, ZERO_SEQUENCE);
    this.#database.query("INSERT INTO memory_stream_heads(space_uid, last_seq) VALUES (?, ?)")
      .run(spaceUid, ZERO_SEQUENCE);
    this.#database.query("INSERT INTO board_stream_heads(space_uid, last_seq) VALUES (?, ?)")
      .run(spaceUid, ZERO_SEQUENCE);
    for (const participant of records.participants) {
      storeParticipant(this.#database, participant);
      this.#database.query(
        "INSERT INTO space_participants(space_uid, participant_uid) VALUES (?, ?)").run(spaceUid, participant.participantUid);
    }
    admitRequiredParticipantsInsideTransaction(this.#database, this.#requiredParticipants, spaceUid);
    for (const item of restoration.conversation) {
      appendRestorationLedgerEvent(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, spaceUid, item.event, item.emittedAt);
    }
    for (const entry of records.memories) {
      insertEntity(this.#database, 
        "memory_entries", "memory_entry_uid", entry.memoryEntryUid,
        spaceUid, MemoryEntrySchema, entry);
    }
    for (const record of records.artifacts) {
      const artifact = requireMessage(record.artifact, "BundleArtifactRecord.artifact");
      insertEntity(this.#database, 
        "artifacts", "artifact_uid", artifact.artifactUid,
        spaceUid, ArtifactSchema, artifact);
      for (const version of record.versions) {
        this.#database.query(
          "INSERT INTO artifact_versions(artifact_uid, version, message, content_sha256, size_bytes, content_evicted) VALUES (?, ?, ?, ?, ?, ?)").run(
          artifact.artifactUid, version.version, toBinary(ArtifactVersionSchema, version),
          version.contentSha256,
          version.contentEvicted ? 0 : Number(version.sizeBytes),
          version.contentEvicted ? 1 : 0);
      }
    }
    for (const blob of records.contentBlobs) {
      if (blob.sizeBytes > limits.maxArtifactBytes || blob.sizeBytes > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new DurableLedgerInvariantError("Bundle content blob exceeds supported limits");
      }
      // The verified source prevents a whole-container allocation. Bun's SQLite binding requires
      // one BLOB value, bounded here by maxArtifactBytes, for the final transactional insertion.
      const bytes = blob.read(0n, Number(blob.sizeBytes));
      this.#database.query(
        "INSERT OR IGNORE INTO artifact_blobs(content_sha256, bytes) VALUES (?, ?)").run(blob.sha256, bytes);
    }
    for (const item of restoration.memory) {
      appendRestorationMemoryEvent(this.#database, spaceUid, item.event, item.emittedAt);
    }
    const boardEnvelopes = records.space.status === SpaceStatus.ARCHIVED
      ? [
        appendBoardStreamEndInsideTransaction(this.#database, this.#boardEventMaxFrameBytes, 
          spaceUid,
          undefined,
          timestampDate(
            requireMessage(
              records.space.archivedAt,
              "archived Bundle Space.archived_at"),
            "archived Bundle Space.archived_at"),
          "space_archived"),
      ]
      : [];
    return {
      space: clone(SpaceSchema, records.space),
      conversationEventCount: restoration.conversation.length,
      memoryEventCount: restoration.memory.length,
      conversationEnvelopes: this.replay(spaceUid, 1n),
      memoryEnvelopes: restoration.memory.length === 0 ? [] : this.replayMemoryPage(
        spaceUid, 1n, restoration.memory.length),
      boardEnvelopes,
    };
  }

  #reconcileBundleStages(at: Date): void {
    return lg3ReconcileBundleStages(this.#lg3Value(), at);
  }

  #publishCommit(
    spaceUid: string,
    envelopes: readonly EventEnvelope[],
    additionalBoardEnvelopes: readonly EventEnvelope[] = []): void {
    return this.#publication.publishCommit(spaceUid, envelopes, additionalBoardEnvelopes);
  }

  #publishMemoryCommit(spaceUid: string, envelopes: readonly EventEnvelope[]): void {
    return this.#publication.publishMemoryCommit(spaceUid, envelopes);
  }

  #publishBoardCommit(spaceUid: string, envelopes: readonly EventEnvelope[]): void {
    return this.#publication.publishBoardCommit(spaceUid, envelopes);
  }

  #publishGrantAuditCommit(envelopes: readonly EventEnvelope[]): void {
    return this.#publication.publishGrantAuditCommit(envelopes);
  }

  #publishRetiredAgentTurnAskCommits(commits: readonly RetiredAgentTurnAskCommit[]): void {
    return this.#publication.publishRetiredAgentTurnAskCommits(commits);
  }

  #advanceAttentionSequenceInsideTransaction(): bigint {
    return lg3AdvanceAttentionSequenceInsideTransaction(this.#lg3Value());
  }

  #publishAttentionChange(sequence: bigint): void {
    return this.#publication.publishAttentionChange(sequence);
  }

  #revokeInitialIssuedAgentTurnInsideTransaction(lease: ExecutionLease, request: RevokeExecutionLeaseRequest, state: ExecutionLeaseState.REVOKED | ExecutionLeaseState.EXPIRED, requestedAt: MessageShape<typeof TimestampSchema>, at: Date, requestingParticipantUid?: string): {
    readonly envelope: EventEnvelope;
    readonly spaceUid: string;
    readonly attentionSequence?: bigint;
  } {
    return lg3RevokeInitialIssuedAgentTurnInsideTransaction(this.#lg3Value(), lease, request, state, requestedAt, at, requestingParticipantUid);
  }

  #validateMaterializedExecutionContext(lease: ExecutionLease, session: AgentSession, dispatch: Dispatch, context: MaterializedExecutionContext): Uint8Array {
    return lg3ValidateMaterializedExecutionContext(this.#lg3Value(), lease, session, dispatch, context);
  }

  #suspendAccountingCapSiblingsInsideTransaction(
    input: AccountingCapSuspensionInput,
  ): void {
    return lg3SuspendAccountingCapSiblingsInsideTransaction(this.#lg3Value(), input);
  }

  #validateProviderUsageReconciliationInsideTransaction(turnUid: string, revisionCount: number): void {
    return lg3ValidateProviderUsageReconciliationInsideTransaction(this.#lg3Value(), turnUid, revisionCount);
  }

  #completeAgentTurnExecutionLease(
    request: CompleteExecutionLeaseRequest,
    acceptedDate: Date | undefined,
    terminalSessionState: AgentSessionState,
    retireWaitingAsk:
      | "agent_detached"
      | {
        readonly kind: "session_lost";
        readonly askUid: string;
        readonly workerGeneration: bigint;
        readonly nativeProof: Uint8Array;
        readonly idempotencyKey: string;
      }
      | undefined = undefined,
    ordinaryWorkerCompletion = false): {
    readonly response: CompleteExecutionLeaseResponse;
    readonly replayed: boolean;
  } {
    requireUID(request.executionLeaseUid, "execution_lease_uid");
    if (request.resultSha256.byteLength !== 32) {
      throw new DurableLedgerInvariantError("ExecutionLease result_sha256 must be 32 bytes");
    }
    if (request.idempotencyKey.length === 0) {
      throw new DurableLedgerInvariantError("ExecutionLease completion requires an idempotency key");
    }
    const completion = request.agentTurn;
    if (completion === undefined || request.finalLeaseCumulativeUsage === undefined) {
      throw new DurableLedgerInvariantError("AGENT_TURN completion requires result and final usage");
    }
    if (
      completion.terminalStatus !== TurnStatus.COMPLETED &&
      completion.terminalStatus !== TurnStatus.FAILED &&
      completion.terminalStatus !== TurnStatus.CANCELLED
    ) {
      throw new DurableLedgerInvariantError("AGENT_TURN completion status must be terminal");
    }
    if (
      (completion.terminalStatus === TurnStatus.FAILED) !==
        (completion.error !== undefined)
    ) {
      throw new DurableLedgerInvariantError("only a failed AGENT_TURN completion carries an Error");
    }
    const canonicalCompletion = canonicalProtoBytes(AgentTurnCompletionSchema, completion);
    const expectedDigest = createHash("sha256")
      .update(canonicalCompletion)
      .digest();
    if (!bytesEqual(request.resultSha256, expectedDigest)) {
      throw new DurableLedgerInvariantError("AGENT_TURN result_sha256 does not bind agent_turn");
    }
    const requestBytes = canonicalProtoBytes(CompleteExecutionLeaseRequestSchema, request);
    const requestSha256 = createHash("sha256").update(requestBytes).digest();
    const grantAuditEnvelopes: EventEnvelope[] = [];
    const transaction = this.#database.transaction(() => {
      const row = executionLeaseRow(this.#database, request.executionLeaseUid);
      const storedCompletion = this.findExecutionLeaseCompletion(
        request.executionLeaseUid);
      if (storedCompletion !== undefined) {
        if (!bytesEqual(
            canonicalProtoBytes(
              CompleteExecutionLeaseRequestSchema,
              storedCompletion.request),
            requestBytes)) {
          throw new DurableLedgerInvariantError("ExecutionLease completion replay conflicts");
        }
        return {
          replayed: true as const,
          response: storedCompletion.response,
          envelopes: [] as EventEnvelope[],
          spaceUid: undefined,
        };
      }
      const completedDate = acceptedDate ?? this.#clock();
      const completedAt = timestamp(completedDate);
      if (row.state !== ExecutionLeaseState.CONSUMED) {
        throw new DurableLedgerInvariantError("ExecutionLease is not CONSUMED");
      }
      const lease = fromBinary(ExecutionLeaseSchema, row.message);
      validateAgentTurnLeaseShape(lease);
      const execution = agentTurnExecutionRow(this.#database, lease.turnUid!);
      if (
        execution.current_execution_lease_uid !== lease.executionLeaseUid ||
        request.finalProgressSeq !== decodeSequence(execution.last_progress_seq)
      ) {
        throw new DurableLedgerInvariantError("completion final_progress_seq does not match durable progress");
      }
      const maximumOutputBytes = lease.authority?.resources?.maximumOutputBytes;
      if (
        maximumOutputBytes !== undefined &&
        (maximumOutputBytes <= 0n ||
          (completion.terminalStatus !== TurnStatus.FAILED &&
            BigInt(canonicalCompletion.byteLength) > maximumOutputBytes))
      ) {
        throw new DurableLedgerInvariantError(
          "AGENT_TURN completion exceeds signed maximum_output_bytes");
      }
      const session = readRequired(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        lease.agentSessionUid!,
        AgentSessionSchema);
      if (completion.terminalStatus === TurnStatus.FAILED &&
        completion.error?.details[0]?.typeUrl ===
          "type.googleapis.com/spaces.v1.HarnessFailureDetail") {
        const detail = decodeStoredCanonical(
          HarnessFailureDetailSchema,
          completion.error.details[0].value,
          "ordinary Worker failure detail is not canonical");
        if (detail.harnessRef !== session.harnessRef ||
          detail.agentSessionUid !== session.agentSessionUid) {
          throw new DurableLedgerInvariantError(
            "ordinary Worker failure detail lost its durable session binding");
        }
      }
      if (
        session.state !== AgentSessionState.RUNNING &&
        !(
          retireWaitingAsk !== undefined &&
          session.state === AgentSessionState.WAITING_ASK
        )
      ) {
        throw new DurableLedgerInvariantError("AgentSession is not RUNNING");
      }
      const turn = readRequired(this.#database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
      if (ordinaryWorkerCompletion &&
        completion.terminalStatus === TurnStatus.FAILED &&
        completion.finalParts.length !== turn.parts.length) {
        throw new DurableLedgerInvariantError(
          "ordinary Worker failure cannot append or delete acknowledged parts");
      }
      if (
        turn.status !== TurnStatus.RUNNING ||
        turn.dispatchUid !== lease.dispatchUid ||
        turn.participantUid !== lease.participantUid ||
        turn.spaceUid !== session.spaceUid ||
        turn.threadUid !== session.threadUid
      ) {
        throw new DurableLedgerInvariantError("consumed AGENT_TURN lease lost its running Turn binding");
      }
      if (typeof retireWaitingAsk === "object") {
        const providerTurnBinding =
          this.findAgentTurnProviderBinding(lease.turnUid!);
        const becameResumable =
          session.providerSessionRef !== undefined &&
          session.providerSessionPersistence ===
            AgentProviderSessionPersistence.PERSISTENT &&
          session.providerStateRef !== undefined &&
          session.providerStateRef.length > 0 &&
          providerTurnBinding?.providerSessionPersistence ===
            AgentProviderSessionPersistence.PERSISTENT &&
          providerTurnBinding.providerStateRef === session.providerStateRef;
        const binding = this.#database.query(
          `SELECT worker_generation
           FROM agent_turn_ask_bindings
           WHERE ask_uid = ? AND execution_lease_uid = ?
             AND agent_session_uid = ?`).get(
          retireWaitingAsk.askUid,
          lease.executionLeaseUid,
          session.agentSessionUid) as { worker_generation: SQLiteBlob } | null;
        if (
          binding === null ||
          decodeSequence(binding.worker_generation) !==
            retireWaitingAsk.workerGeneration ||
          this.findExecutionLeaseWorkerGeneration(lease.executionLeaseUid) !==
            retireWaitingAsk.workerGeneration ||
          this.#database.query(
            `SELECT 1 FROM execution_lease_interruptions
             WHERE execution_lease_uid = ?`).get(lease.executionLeaseUid) !== null ||
          becameResumable
        ) {
          throw new DurableLedgerInvariantError(
            "nonresumable Agent-Turn Ask session loss lost its exact live binding");
        }
        validateNativeWorkerAbsenceProof(
          retireWaitingAsk.workerGeneration,
          retireWaitingAsk.nativeProof);
      }
      const retiredAsk = retireWaitingAsk !== undefined
        ? this.#retireAgentTurnAskForLostRuntimeInsideTransaction(
          lease,
          session,
          typeof retireWaitingAsk === "string"
            ? retireWaitingAsk
            : retireWaitingAsk.kind,
          completedAt,
          completedDate)
        : {};
      const terminalUsage = accountTerminalAgentTurnUsageInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, 
        lease,
        session,
        turn,
        request.finalLeaseCumulativeUsage!,
        completedAt);
      if (completion.finalParts.length < turn.parts.length) {
        throw new DurableLedgerInvariantError("AGENT_TURN final snapshot deletes acknowledged parts");
      }
      for (let index = 0; index < turn.parts.length; index += 1) {
        if (!equals(ContentPartSchema, turn.parts[index]!, completion.finalParts[index]!)) {
          throw new DurableLedgerInvariantError("AGENT_TURN final snapshot conflicts with acknowledged progress");
        }
      }
      const dispatch = readRequired(this.#database, 
        "dispatches",
        "dispatch_uid",
        lease.dispatchUid!,
        DispatchSchema);
      this.#requireCurrentAutonomyLeaseAuthorityInsideTransaction(
        lease,
        session,
        turn,
        dispatch,
        completedDate);
      const targets = dispatch.targets.map((target) =>
        create(DispatchTargetSchema, {
          participantUid: target.participantUid,
          turnUid: target.turnUid,
          turnStatus: target.turnUid === turn.turnUid
            ? completion.terminalStatus
            : target.turnStatus,
        })
      );
      const dispatchStatus = aggregateDispatchStatus(
        targets.map((target) => target.turnStatus));
      const dispatchSnapshot = create(DispatchStatusChangedSchema, {
        dispatchUid: dispatch.dispatchUid,
        status: dispatchStatus,
        targets,
        ...(terminalDispatch(dispatchStatus) ? { completedAt } : {}),
      });
      const remainingParts = completion.finalParts.slice(turn.parts.length);
      const appends: DurableLedgerAppend[] = remainingParts.map((part, partIndex) => ({
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "partAdded",
            value: create(TurnPartAddedSchema, {
              turnUid: turn.turnUid,
              partIndex: turn.parts.length + partIndex,
              part,
            }),
          },
        }),
        participantUid: lease.participantUid,
        emittedAt: completedDate,
      }));
      const terminalEvent = completion.terminalStatus === TurnStatus.COMPLETED
        ? {
          case: "turnCompleted" as const,
          value: create(TurnCompletedSchema, {
            turnUid: turn.turnUid,
            usage: terminalUsage,
            completedAt,
            dispatchStatusChanged: dispatchSnapshot,
          }),
        }
        : completion.terminalStatus === TurnStatus.FAILED
        ? {
          case: "turnFailed" as const,
          value: create(TurnFailedSchema, {
            turnUid: turn.turnUid,
            error: completion.error!,
            usage: terminalUsage,
            completedAt,
            dispatchStatusChanged: dispatchSnapshot,
          }),
        }
        : {
          case: "turnCancelled" as const,
          value: create(TurnCancelledSchema, {
            turnUid: turn.turnUid,
            usage: terminalUsage,
            completedAt,
            dispatchStatusChanged: dispatchSnapshot,
          }),
        };
      appends.push({
        event: create(SpaceLedgerEventSchema, { event: terminalEvent }),
        participantUid: lease.participantUid,
        emittedAt: completedDate,
      });
      const envelopes = [
        ...(retiredAsk.envelope === undefined
          ? []
          : [retiredAsk.envelope]),
        ...appends.map((append) =>
          appendInsideTransaction(this.#database, this.#askStorageLimits, this.#boardEventMaxFrameBytes, this.#clock, session.spaceUid, append)
        ),
      ];
      validateDispatchAggregates(this.#database, session.spaceUid);
      // A Turn failure is not evidence that the reusable foreign conversation failed.
      // Session-health transitions require separate structured harness evidence.
      session.state = terminalSessionState;
      session.lastError = terminalSessionState === AgentSessionState.FAILED
        ? clone(ErrorSchema, completion.error!)
        : undefined;
      session.updatedAt = clone(TimestampSchema, completedAt);
      updateEntity(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        session.agentSessionUid,
        AgentSessionSchema,
        session);
      const changed = this.#database.query(
        `UPDATE execution_leases
         SET state = ?, completed_at = ?, result_sha256 = ?
         WHERE execution_lease_uid = ? AND state = ?`).run(
        ExecutionLeaseState.COMPLETED,
        toBinary(TimestampSchema, completedAt),
        request.resultSha256,
        lease.executionLeaseUid,
        ExecutionLeaseState.CONSUMED);
      if (changed.changes !== 1) {
        throw new DurableLedgerInvariantError("ExecutionLease completion CAS lost");
      }
      const committedTurn = readRequired(this.#database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
      const committedSequence = envelopes.at(-1)?.seq;
      if (committedSequence === undefined) {
        throw new DurableLedgerInvariantError("AGENT_TURN completion emitted no terminal event");
      }
      const autonomyActivity =
        lease.authority?.obligations?.reportUsage !== true &&
          turnUsageHasNonzeroValue(request.finalLeaseCumulativeUsage!)
        ? recordAutonomySessionActivityInsideTransaction(this.#database, this.#autonomyHostUid, this.#grantAuditEventMaxFrameBytes, {
          lease,
          kind: AutonomyActivityKind.COMPLETION_USAGE_ACCEPTED,
          sourceSha256: requestSha256,
          sourceSeq: committedSequence,
          acceptedAt: completedAt,
          at: completedDate,
        })
        : undefined;
      if (autonomyActivity !== undefined) {
        grantAuditEnvelopes.push(autonomyActivity);
      }
      const response = create(CompleteExecutionLeaseResponseSchema, {
        lease,
        state: ExecutionLeaseState.COMPLETED,
        turn: committedTurn,
        agentSession: session,
        committedSpaceLedgerSeq: committedSequence,
      });
      const responseBytes = canonicalProtoBytes(CompleteExecutionLeaseResponseSchema, response);
      this.#database.query(
        `INSERT INTO execution_lease_completions(
           execution_lease_uid, idempotency_key, request_sha256, request,
           response, committed_space_ledger_seq, completed_at,
           autonomy_activity_required, autonomy_activity_audit_seq
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        lease.executionLeaseUid,
        request.idempotencyKey,
        requestSha256,
        requestBytes,
        responseBytes,
        encodeSequence(committedSequence),
        toBinary(TimestampSchema, completedAt),
        autonomyActivity === undefined ? 0 : 1,
        autonomyActivity === undefined
          ? null
          : encodeSequence(autonomyActivity.seq));
      if (typeof retireWaitingAsk === "object") {
        if (
          retiredAsk.askUid !== retireWaitingAsk.askUid ||
          retiredAsk.envelope === undefined ||
          retiredAsk.attentionSequence === undefined
        ) {
          throw new DurableLedgerInvariantError(
            "nonresumable Agent-Turn Ask session loss retired no Ask");
        }
        insertAgentTurnAskSessionLossReceiptInsideTransaction(this.#database, {
          askUid: retireWaitingAsk.askUid,
          executionLeaseUid: lease.executionLeaseUid,
          workerGeneration: retireWaitingAsk.workerGeneration,
          nativeProof: retireWaitingAsk.nativeProof,
          error: completion.error!,
          idempotencyKey: retireWaitingAsk.idempotencyKey,
          disposition: AGENT_TURN_ASK_SESSION_LOSS_NONRESUMABLE,
          envelope: retiredAsk.envelope,
          observedAt: completedAt,
          recordedAt: completedAt,
          agentSession: session,
          turn: committedTurn,
          leaseState: ExecutionLeaseState.COMPLETED,
          attentionSequence: retiredAsk.attentionSequence,
        });
      }
      return {
        replayed: false as const,
        response,
        envelopes,
        spaceUid: session.spaceUid,
        attentionSequence: retiredAsk.attentionSequence ??
          this.#advanceAttentionSequenceInsideTransaction(),
      };
    });
    try {
      const result = transaction.immediate();
      this.#publishGrantAuditCommit(grantAuditEnvelopes);
      if (!result.replayed && result.spaceUid !== undefined) {
        this.#publishCommit(result.spaceUid, result.envelopes);
        if (result.attentionSequence !== undefined) {
          this.#publishAttentionChange(result.attentionSequence);
        }
      }
      return {
        response: result.response,
        replayed: result.replayed,
      };
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

  #validateBudgetScopeTopology(draft: BudgetDraft): void {
    return lg3ValidateBudgetScopeTopology(this.#lg3Value(), draft);
  }

  #replanLiveBudgetReservationsInsideTransaction(previous: Budget, current: Budget, changeSeq: Uint8Array, replannedAt: MessageShape<typeof TimestampSchema>, consumedControls: Map<
      string,
      BudgetConsumedLeaseSupersessionControl
    >, resolveConsumedControl:
      | ((executionLeaseUid: string) =>
        BudgetConsumedLeaseSupersessionControl | undefined)
      | undefined, retiredAskCommits: RetiredAgentTurnAskCommit[]): void {
    return lg3ReplanLiveBudgetReservationsInsideTransaction(this.#lg3Value(), previous, current, changeSeq, replannedAt, consumedControls, resolveConsumedControl, retiredAskCommits);
  }

  #validateAgentTurnAskBindingsInsideTransaction(): void {
    for (const [name, expected] of [
      [
        "agent_turn_ask_bindings_update",
        `CREATE TRIGGER agent_turn_ask_bindings_update
         BEFORE UPDATE ON agent_turn_ask_bindings BEGIN
           SELECT RAISE(ABORT, 'Agent-Turn Ask bindings are immutable');
         END`,
      ],
      [
        "agent_turn_ask_bindings_delete",
        `CREATE TRIGGER agent_turn_ask_bindings_delete
         BEFORE DELETE ON agent_turn_ask_bindings BEGIN
           SELECT RAISE(ABORT, 'Agent-Turn Ask bindings are append-only');
         END`,
      ],
      [
        "active_agent_turn_asks_update",
        `CREATE TRIGGER active_agent_turn_asks_update
         BEFORE UPDATE ON active_agent_turn_asks BEGIN
           SELECT RAISE(ABORT, 'Active Agent-Turn Ask ownership is immutable');
        END`,
      ],
      [
        "execution_lease_interruption_retired_ask_update",
        `CREATE TRIGGER execution_lease_interruption_retired_ask_update
         BEFORE UPDATE OF retired_agent_turn_ask_uid
         ON execution_lease_interruptions BEGIN
           SELECT RAISE(ABORT, 'Retired Agent-Turn Ask interruption ownership is immutable');
         END`,
      ],
      [
        "agent_turn_ask_prepared_resolutions_update",
        `CREATE TRIGGER agent_turn_ask_prepared_resolutions_update
         BEFORE UPDATE ON agent_turn_ask_prepared_resolutions BEGIN
           SELECT RAISE(ABORT, 'Prepared Agent-Turn Ask resolutions are immutable');
         END`,
      ],
      [
        "agent_turn_ask_prepared_resolutions_delete",
        `CREATE TRIGGER agent_turn_ask_prepared_resolutions_delete
         BEFORE DELETE ON agent_turn_ask_prepared_resolutions BEGIN
           SELECT RAISE(ABORT, 'Prepared Agent-Turn Ask resolutions are append-only');
         END`,
      ],
      [
        "agent_turn_ask_resolution_receipts_update",
        `CREATE TRIGGER agent_turn_ask_resolution_receipts_update
         BEFORE UPDATE ON agent_turn_ask_resolution_receipts BEGIN
           SELECT RAISE(ABORT, 'Agent-Turn Ask resolution receipts are immutable');
         END`,
      ],
      [
        "agent_turn_ask_resolution_receipts_delete",
        `CREATE TRIGGER agent_turn_ask_resolution_receipts_delete
         BEFORE DELETE ON agent_turn_ask_resolution_receipts BEGIN
           SELECT RAISE(ABORT, 'Agent-Turn Ask resolution receipts are append-only');
         END`,
      ],
      [
        "agent_turn_ask_session_loss_receipts_update",
        `CREATE TRIGGER agent_turn_ask_session_loss_receipts_update
         BEFORE UPDATE ON agent_turn_ask_session_loss_receipts BEGIN
           SELECT RAISE(ABORT, 'Agent-Turn Ask session-loss receipts are immutable');
         END`,
      ],
      [
        "agent_turn_ask_session_loss_receipts_delete",
        `CREATE TRIGGER agent_turn_ask_session_loss_receipts_delete
         BEFORE DELETE ON agent_turn_ask_session_loss_receipts BEGIN
           SELECT RAISE(ABORT, 'Agent-Turn Ask session-loss receipts are append-only');
         END`,
      ],
      [
        "agent_turn_ask_resolution_sources_update",
        `CREATE TRIGGER agent_turn_ask_resolution_sources_update
         BEFORE UPDATE ON agent_turn_ask_resolution_sources BEGIN
           SELECT RAISE(ABORT, 'Agent-Turn Ask resolution sources are immutable');
         END`,
      ],
      [
        "agent_turn_ask_resolution_sources_delete",
        `CREATE TRIGGER agent_turn_ask_resolution_sources_delete
         BEFORE DELETE ON agent_turn_ask_resolution_sources BEGIN
           SELECT RAISE(ABORT, 'Agent-Turn Ask resolution sources are append-only');
         END`,
      ],
    ] as const) {
      const trigger = this.#database.query(
        `SELECT sql FROM sqlite_schema
         WHERE type = 'trigger' AND name = ?`).get(name) as { sql: string } | null;
      if (
        trigger === null ||
        canonicalSql(trigger.sql) !== canonicalSql(expected)
      ) {
        throw new DurableLedgerInvariantError(
          "Agent-Turn Ask binding trigger is invalid");
      }
    }
    for (const [name, expected] of [
      [
        "agent_turn_ask_bindings_session",
        `CREATE INDEX agent_turn_ask_bindings_session
         ON agent_turn_ask_bindings(
           agent_session_uid, raised_space_ledger_seq, ask_uid
         )`,
      ],
      [
        "active_agent_turn_asks_space_thread",
        `CREATE INDEX active_agent_turn_asks_space_thread
         ON active_agent_turn_asks(space_uid, thread_uid, ask_uid)`,
      ],
      [
        "agent_turn_ask_prepared_delivery",
        `CREATE INDEX agent_turn_ask_prepared_delivery
         ON agent_turn_ask_prepared_resolutions(
           execution_lease_uid, worker_generation, delivery_sha256
         )`,
      ],
      [
        "agent_turn_ask_public_answer_source",
        `CREATE UNIQUE INDEX agent_turn_ask_public_answer_source
         ON agent_turn_ask_resolution_sources(
           source_principal_uid, source_method, source_idempotency_key
         ) WHERE source_kind = 1`,
      ],
    ] as const) {
      const index = this.#database.query(
        `SELECT sql FROM sqlite_schema
         WHERE type = 'index' AND name = ?`).get(name) as { sql: string } | null;
      if (
        index === null ||
        canonicalSql(index.sql) !== canonicalSql(expected)
      ) {
        throw new DurableLedgerInvariantError(
          "Agent-Turn Ask binding index is invalid");
      }
    }

    const rows = this.#database.query(
      `SELECT ask_uid, execution_lease_uid, worker_generation,
              agent_session_uid, space_uid, thread_uid, dispatch_uid,
              turn_uid, asking_participant_uid, acknowledged_progress_seq,
              request_idempotency_key, request_sha256, request,
              materialized_context_sha256, raised_space_ledger_seq,
              raised_envelope_sha256, runtime_binding_sha256, raised_at
       FROM agent_turn_ask_bindings ORDER BY ask_uid`).all() as AgentTurnAskBindingRow[];
    for (const row of rows) {
      const request = decodeStoredCanonical(
        RequestAgentTurnAskRequestSchema,
        row.request,
        "stored Agent-Turn Ask request is invalid");
      const requestSha256 = sha256(row.request);
      const raisedSeq = decodeSequence(row.raised_space_ledger_seq);
      const envelope = readLedgerEnvelopeAt(this.#database, row.space_uid, raisedSeq);
      const raisedAsk = envelope.event.case === "ledger" &&
          envelope.event.value.event.case === "askRaised"
        ? envelope.event.value.event.value.ask
        : undefined;
      const currentAsk = readRequired(this.#database, 
        "asks",
        "ask_uid",
        row.ask_uid,
        AskSchema);
      const session = readRequired(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        row.agent_session_uid,
        AgentSessionSchema);
      const execution = agentTurnExecutionRow(this.#database, row.turn_uid);
      const lease = decodeStoredCanonical(
        ExecutionLeaseSchema,
        executionLeaseRow(this.#database, row.execution_lease_uid).message,
        "stored Agent-Turn Ask lease is invalid");
      const intent = requireMessage(
        request.intent,
        "stored Agent-Turn Ask intent");
      const generation = this.#database.query(
        `SELECT execution_lease_uid
         FROM execution_lease_worker_generations
         WHERE worker_generation = ?`).get(row.worker_generation) as { execution_lease_uid: string } | null;
      const liveOwner = this.#database.query(
        `SELECT agent_session_uid, execution_lease_uid
         FROM active_agent_turn_asks WHERE ask_uid = ?`).get(row.ask_uid) as {
        agent_session_uid: string;
        execution_lease_uid: string;
      } | null;
      if (
        raisedAsk === undefined ||
        generation?.execution_lease_uid !== row.execution_lease_uid ||
        request.executionLeaseUid !== row.execution_lease_uid ||
        request.idempotencyKey !== row.request_idempotency_key ||
        request.acknowledgedProgressSeq !==
          decodeSequence(row.acknowledged_progress_seq) ||
        !bytesEqual(row.request_sha256, requestSha256) ||
        raisedAsk.askUid !== row.ask_uid ||
        raisedAsk.raisedSeq !== raisedSeq ||
        raisedAsk.spaceUid !== row.space_uid ||
        raisedAsk.threadUid !== row.thread_uid ||
        raisedAsk.dispatchUid !== row.dispatch_uid ||
        raisedAsk.turnUid !== row.turn_uid ||
        raisedAsk.askingParticipantUid !== row.asking_participant_uid ||
        lease.agentSessionUid !== row.agent_session_uid ||
        lease.turnUid !== row.turn_uid ||
        lease.dispatchUid !== row.dispatch_uid ||
        lease.participantUid !== row.asking_participant_uid ||
        raisedAsk.kind !== intent.kind ||
        raisedAsk.prompt !== intent.prompt ||
        raisedAsk.body !== intent.body ||
        raisedAsk.allowsFreeText !== intent.allowsFreeText ||
        raisedAsk.defaultOptionKey !== intent.defaultOptionKey ||
        raisedAsk.timeoutMs !== intent.timeoutMs ||
        raisedAsk.expiryBehavior !== intent.expiryBehavior ||
        raisedAsk.options.length !== intent.options.length ||
        raisedAsk.options.some((option, index) =>
          !equals(AskOptionSchema, option, intent.options[index]!)
        ) ||
        (
          intent.extension === undefined
            ? raisedAsk.detail.case !== undefined
            : raisedAsk.detail.case !== "extension" ||
              !equals(
                ExtensionDetailSchema,
                raisedAsk.detail.value,
                intent.extension)
        ) ||
        (
          intent.timeoutMs === undefined
            ? raisedAsk.expiresAt !== undefined
            : raisedAsk.expiresAt === undefined ||
              timestampScalar(
                  raisedAsk.expiresAt,
                  "stored Agent-Turn Ask.expires_at") -
                  timestampScalar(
                    requireMessage(
                      raisedAsk.createdAt,
                      "stored Agent-Turn Ask.created_at"),
                    "stored Agent-Turn Ask.created_at") !== intent.timeoutMs * 1_000_000n
        ) ||
        raisedAsk.commitMode !== AnswerCommitMode.IN_PLACE ||
        raisedAsk.state !== AskState.PENDING ||
        currentAsk.askUid !== raisedAsk.askUid ||
        (
          currentAsk.state === AskState.PENDING &&
          (
            !equals(AskSchema, currentAsk, raisedAsk) ||
            liveOwner?.agent_session_uid !== row.agent_session_uid ||
            liveOwner?.execution_lease_uid !== row.execution_lease_uid
          )
        ) ||
        session.spaceUid !== row.space_uid ||
        session.threadUid !== row.thread_uid ||
        execution.agent_session_uid !== row.agent_session_uid ||
        !bytesEqual(
          execution.materialized_context_sha256,
          row.materialized_context_sha256) ||
        !bytesEqual(
          row.raised_envelope_sha256,
          sha256(canonicalProtoBytes(EventEnvelopeSchema, envelope))) ||
        !bytesEqual(
          row.runtime_binding_sha256,
          agentTurnAskRuntimeBindingSha256({
            ask: raisedAsk,
            executionLeaseUid: row.execution_lease_uid,
            agentSessionUid: row.agent_session_uid,
            workerGeneration: decodeSequence(row.worker_generation),
            acknowledgedProgressSeq:
              decodeSequence(row.acknowledged_progress_seq),
            requestSha256,
            materializedContextSha256:
              new Uint8Array(row.materialized_context_sha256),
            raisedEnvelopeSha256:
              new Uint8Array(row.raised_envelope_sha256),
          })) ||
        !bytesEqual(
          row.raised_at,
          canonicalProtoBytes(
            TimestampSchema,
            requireMessage(raisedAsk.createdAt, "Agent-Turn Ask.created_at")))
      ) {
        throw new DurableLedgerInvariantError(
          "stored Agent-Turn Ask binding is inconsistent");
      }
    }
    const active = this.#database.query(
      `SELECT agent_session_uid, ask_uid, execution_lease_uid,
              space_uid, thread_uid, turn_uid
       FROM active_agent_turn_asks ORDER BY agent_session_uid`).all() as ActiveAgentTurnAskRow[];
    for (const row of active) {
      const ask = readRequired(this.#database, "asks", "ask_uid", row.ask_uid, AskSchema);
      const session = readRequired(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        row.agent_session_uid,
        AgentSessionSchema);
      const binding = rows.find((candidate) =>
        candidate.ask_uid === row.ask_uid
      );
      if (
        binding === undefined ||
        binding.agent_session_uid !== row.agent_session_uid ||
        binding.execution_lease_uid !== row.execution_lease_uid ||
        binding.space_uid !== row.space_uid ||
        binding.thread_uid !== row.thread_uid ||
        binding.turn_uid !== row.turn_uid ||
        ask.state !== AskState.PENDING ||
        session.state !== AgentSessionState.WAITING_ASK
      ) {
        throw new DurableLedgerInvariantError(
          "active Agent-Turn Ask ownership is inconsistent");
      }
    }
    const preparedRows = this.#database.query(
      `SELECT ask_uid, execution_lease_uid, worker_generation, state,
              envelope_participant_uid, resolution_sha256, resolution,
              committed_mode, candidate_sha256, delivery_sha256,
              prepared_sha256, prepared, response_sha256, response,
              prepared_at
       FROM agent_turn_ask_prepared_resolutions ORDER BY ask_uid`).all() as AgentTurnAskPreparedResolutionRow[];
    for (const row of preparedRows) {
      const binding = rows.find((candidate) =>
        candidate.ask_uid === row.ask_uid
      );
      if (binding === undefined) {
        throw new DurableLedgerInvariantError(
          "prepared Agent-Turn Ask resolution lost its binding");
      }
      const ask = readRequired(this.#database, "asks", "ask_uid", row.ask_uid, AskSchema);
      const resolution = decodeStoredCanonical(
        AskResolutionSchema,
        row.resolution,
        "stored prepared Agent-Turn Ask resolution is invalid");
      const prepared = decodeStoredCanonical(
        PreparedAgentTurnAskResolutionSchema,
        row.prepared,
        "stored PreparedAgentTurnAskResolution is invalid");
      const response = decodeStoredCanonical(
        RequestAgentTurnAskResponseSchema,
        row.response,
        "stored Agent-Turn Ask prepared response is invalid");
      const preparedAt = decodeStoredCanonical(
        TimestampSchema,
        row.prepared_at,
        "stored Agent-Turn Ask preparation time is invalid");
      const normalizedOutcome = normalizedAgentTurnAskResolutionOutcome(
        row.state as AskState,
        resolution.outcome);
      const candidateSha256 = agentTurnAskResolutionCandidateSha256({
        askUid: row.ask_uid,
        state: row.state as AskState,
        outcome: normalizedOutcome,
        ...(row.envelope_participant_uid === null
          ? {}
          : { envelopeParticipantUid: row.envelope_participant_uid }),
        requestSha256: new Uint8Array(binding.request_sha256),
        runtimeBindingSha256:
          new Uint8Array(binding.runtime_binding_sha256),
      });
      const deliverySha256 = agentTurnAskResolutionDeliverySha256({
        askUid: row.ask_uid,
        executionLeaseUid: row.execution_lease_uid,
        workerGeneration: decodeSequence(row.worker_generation),
        state: row.state as AskState,
        resolution,
        committedMode: row.committed_mode as AnswerCommitMode,
        requestSha256: new Uint8Array(binding.request_sha256),
        runtimeBindingSha256:
          new Uint8Array(binding.runtime_binding_sha256),
        candidateSha256,
        preparedAt,
      });
      validateAskResolution(
        clone(AskSchema, {
          ...ask,
          state: AskState.PENDING,
          resolution: undefined,
        }),
        row.state as AskState,
        resolution);
      if (
        resolution.resolvedAt === undefined ||
        !equals(TimestampSchema, resolution.resolvedAt, preparedAt) ||
        compareTimestamps(
          preparedAt,
          requireMessage(
            ask.createdAt,
            "stored Agent-Turn Ask.created_at")) < 0
      ) {
        throw new DurableLedgerInvariantError(
          "stored Agent-Turn Ask preparation timestamp is inconsistent");
      }
      validatePreparedAgentTurnAskExpiry(ask, resolution, preparedAt);
      validateAgentTurnAskResolutionAttribution(
        ask,
        row.state as AskState,
        resolution,
        row.envelope_participant_uid ?? undefined,
        this);
      if (
        binding.execution_lease_uid !== row.execution_lease_uid ||
        !bytesEqual(binding.worker_generation, row.worker_generation) ||
        row.committed_mode !== AnswerCommitMode.IN_PLACE ||
        !bytesEqual(row.resolution_sha256, sha256(row.resolution)) ||
        !bytesEqual(row.candidate_sha256, candidateSha256) ||
        !bytesEqual(row.delivery_sha256, deliverySha256) ||
        !bytesEqual(row.prepared_sha256, sha256(row.prepared)) ||
        !bytesEqual(row.response_sha256, sha256(row.response)) ||
        prepared.askUid !== row.ask_uid ||
        prepared.executionLeaseUid !== row.execution_lease_uid ||
        prepared.workerGeneration !==
          decodeSequence(row.worker_generation) ||
        prepared.state !== row.state ||
        prepared.resolution === undefined ||
        !equals(AskResolutionSchema, prepared.resolution, resolution) ||
        prepared.committedMode !== row.committed_mode ||
        !bytesEqual(
          prepared.runtimeBindingSha256,
          binding.runtime_binding_sha256) ||
        !bytesEqual(prepared.deliverySha256, row.delivery_sha256) ||
        prepared.preparedAt === undefined ||
        !equals(TimestampSchema, prepared.preparedAt, preparedAt) ||
        response.preparedResolution === undefined ||
        !equals(
          PreparedAgentTurnAskResolutionSchema,
          response.preparedResolution,
          prepared)
      ) {
        throw new DurableLedgerInvariantError(
          "stored prepared Agent-Turn Ask resolution is inconsistent");
      }
      const hasReceipt = this.#database.query(
        `SELECT 1 FROM agent_turn_ask_resolution_receipts WHERE ask_uid = ?`).get(row.ask_uid) !== null;
      const live = active.find((candidate) =>
        candidate.ask_uid === row.ask_uid
      );
      if (
        !hasReceipt &&
        ask.state === AskState.PENDING &&
        (
          live?.execution_lease_uid !== row.execution_lease_uid ||
          readRequired(this.#database, 
              "agent_sessions",
              "agent_session_uid",
              binding.agent_session_uid,
              AgentSessionSchema).state !== AgentSessionState.WAITING_ASK
        )
      ) {
        throw new DurableLedgerInvariantError(
          "unacknowledged Agent-Turn Ask preparation lost live ownership");
      }
      if (
        !hasReceipt &&
        ask.state !== AskState.PENDING &&
        !(
          ask.state === AskState.CANCELLED ||
          (
            ask.state === AskState.EXPIRED &&
            ask.resolution?.outcome.case === "expiry" &&
            ask.resolution.outcome.value.reason === "session_lost"
          )
        )
      ) {
        throw new DurableLedgerInvariantError(
          "unacknowledged Agent-Turn Ask preparation has an invalid terminal winner");
      }
    }

    const sourceRows = this.#database.query(
      `SELECT ask_uid, execution_lease_uid, worker_generation,
              runtime_binding_sha256, source_kind, source_session_uid,
              source_principal_uid, source_participant_uid,
              source_client_uid, source_method, source_idempotency_key,
              source_request_sha256, source_request,
              expiry_schedule_sha256, candidate_sha256, source_at,
              source_sha256
       FROM agent_turn_ask_resolution_sources ORDER BY ask_uid`).all() as AgentTurnAskResolutionSourceRow[];
    if (sourceRows.length !== preparedRows.length) {
      throw new DurableLedgerInvariantError(
        "Agent-Turn Ask resolution source cardinality is inconsistent");
    }
    for (const row of sourceRows) {
      const binding = rows.find((candidate) =>
        candidate.ask_uid === row.ask_uid
      );
      const prepared = preparedRows.find((candidate) =>
        candidate.ask_uid === row.ask_uid
      );
      if (binding === undefined || prepared === undefined) {
        throw new DurableLedgerInvariantError(
          "Agent-Turn Ask resolution source lost its preparation");
      }
      const ask = readRequired(this.#database, "asks", "ask_uid", row.ask_uid, AskSchema);
      const resolution = decodeStoredCanonical(
        AskResolutionSchema,
        prepared.resolution,
        "stored sourced Agent-Turn Ask resolution is invalid");
      const sourceAt = decodeStoredCanonical(
        TimestampSchema,
        row.source_at,
        "stored Agent-Turn Ask resolution source time is invalid");
      const preparedAt = decodeStoredCanonical(
        TimestampSchema,
        prepared.prepared_at,
        "stored sourced Agent-Turn Ask preparation time is invalid");
      const commonIsConsistent =
        row.execution_lease_uid === prepared.execution_lease_uid &&
        bytesEqual(row.worker_generation, prepared.worker_generation) &&
        row.execution_lease_uid === binding.execution_lease_uid &&
        bytesEqual(row.worker_generation, binding.worker_generation) &&
        bytesEqual(
          row.runtime_binding_sha256,
          binding.runtime_binding_sha256) &&
        bytesEqual(row.candidate_sha256, prepared.candidate_sha256) &&
        equals(TimestampSchema, sourceAt, preparedAt);
      let sourceIsConsistent = false;
      let expectedSourceSha256: Uint8Array;
      if (row.source_kind === AGENT_TURN_ASK_SOURCE_PUBLIC_ANSWER) {
        const publicRequest = row.source_request === null
          ? undefined
          : decodeStoredCanonical(
            AnswerAskRequestSchema,
            row.source_request,
            "stored Agent-Turn AnswerAsk source request is invalid");
        const answer = resolution.outcome.case === "answer"
          ? resolution.outcome.value
          : undefined;
        const sourceParticipant = row.source_participant_uid === null
          ? undefined
          : this.participantInSpace(
            ask.spaceUid,
            row.source_participant_uid);
        sourceIsConsistent =
          row.source_session_uid !== null &&
          row.source_session_uid.length > 0 &&
          row.source_principal_uid !== null &&
          row.source_principal_uid.length > 0 &&
          row.source_participant_uid !== null &&
          row.source_client_uid !== "" &&
          row.source_method === AnswerAskRequestSchema.typeName &&
          row.source_idempotency_key !== null &&
          row.source_request_sha256 !== null &&
          row.source_request !== null &&
          row.expiry_schedule_sha256 === null &&
          publicRequest !== undefined &&
          publicRequest.askUid === row.ask_uid &&
          publicRequest.idempotencyKey === row.source_idempotency_key &&
          publicRequest.detail.case === undefined &&
          bytesEqual(
            row.source_request_sha256,
            sha256(row.source_request)) &&
          answer !== undefined &&
          answer.selectedOptionKey === publicRequest.selectedOptionKey &&
          answer.text === publicRequest.text &&
          answer.answeringParticipantUid === row.source_participant_uid &&
          answer.answeringClientUid ===
            (row.source_client_uid ?? undefined) &&
          answer.committedMode === AnswerCommitMode.IN_PLACE &&
          prepared.envelope_participant_uid ===
            row.source_participant_uid &&
          sourceParticipant?.kind === ParticipantKind.HUMAN &&
          sourceParticipant.principalUid === row.source_principal_uid;
        expectedSourceSha256 = agentTurnAskResolutionSourceSha256({
          askUid: row.ask_uid,
          executionLeaseUid: row.execution_lease_uid,
          workerGeneration: decodeSequence(row.worker_generation),
          runtimeBindingSha256:
            new Uint8Array(row.runtime_binding_sha256),
          sourceKind: row.source_kind,
          ...(row.source_session_uid === null
            ? {}
            : { sessionUid: row.source_session_uid }),
          ...(row.source_principal_uid === null
            ? {}
            : { principalUid: row.source_principal_uid }),
          ...(row.source_participant_uid === null
            ? {}
            : { participantUid: row.source_participant_uid }),
          ...(row.source_client_uid === null
            ? {}
            : { clientUid: row.source_client_uid }),
          ...(row.source_method === null
            ? {}
            : { method: row.source_method }),
          ...(row.source_idempotency_key === null
            ? {}
            : { idempotencyKey: row.source_idempotency_key }),
          ...(row.source_request_sha256 === null
            ? {}
            : {
              requestSha256: new Uint8Array(
                row.source_request_sha256),
            }),
          candidateSha256: new Uint8Array(row.candidate_sha256),
          sourceAt,
        });
        const result = this.#database.query(
          `SELECT request, result_type, result
           FROM idempotency_results
           WHERE principal_uid = ? AND method = ? AND idempotency_key = ?`).get(
          row.source_principal_uid,
          row.source_method,
          row.source_idempotency_key) as {
          request: SQLiteBlob;
          result_type: string;
          result: SQLiteBlob;
        } | null;
        const hasReceipt = this.#database.query(
          `SELECT 1 FROM agent_turn_ask_resolution_receipts
           WHERE ask_uid = ?`).get(row.ask_uid) !== null;
        if (hasReceipt) {
          const expectedPublicResponse = canonicalProtoBytes(
            AnswerAskResponseSchema,
            create(AnswerAskResponseSchema, { ask }));
          sourceIsConsistent = sourceIsConsistent &&
            result !== null &&
            row.source_request !== null &&
            bytesEqual(result.request, row.source_request) &&
            result.result_type === AnswerAskResponseSchema.typeName &&
            bytesEqual(result.result, expectedPublicResponse);
        } else {
          sourceIsConsistent = sourceIsConsistent && result === null;
        }
      } else if (row.source_kind === AGENT_TURN_ASK_SOURCE_TIMEOUT) {
        sourceIsConsistent =
          row.source_session_uid === null &&
          row.source_principal_uid === null &&
          row.source_participant_uid === null &&
          row.source_client_uid === null &&
          row.source_method === null &&
          row.source_idempotency_key === null &&
          row.source_request_sha256 === null &&
          row.source_request === null &&
          row.expiry_schedule_sha256 !== null &&
          resolution.outcome.case === "expiry" &&
          bytesEqual(
            row.expiry_schedule_sha256,
            askExpiryScheduleDigest(ask));
        expectedSourceSha256 = agentTurnAskResolutionSourceSha256({
          askUid: row.ask_uid,
          executionLeaseUid: row.execution_lease_uid,
          workerGeneration: decodeSequence(row.worker_generation),
          runtimeBindingSha256:
            new Uint8Array(row.runtime_binding_sha256),
          sourceKind: row.source_kind,
          ...(row.expiry_schedule_sha256 === null
            ? {}
            : {
              expiryScheduleSha256:
                new Uint8Array(row.expiry_schedule_sha256),
            }),
          candidateSha256: new Uint8Array(row.candidate_sha256),
          sourceAt,
        });
      } else {
        sourceIsConsistent =
          (
            row.source_kind === AGENT_TURN_ASK_SOURCE_LEGACY ||
            row.source_kind === AGENT_TURN_ASK_SOURCE_INTERNAL
          ) &&
          row.source_session_uid === null &&
          row.source_principal_uid === null &&
          row.source_participant_uid === null &&
          row.source_client_uid === null &&
          row.source_method === null &&
          row.source_idempotency_key === null &&
          row.source_request_sha256 === null &&
          row.source_request === null &&
          row.expiry_schedule_sha256 === null;
        expectedSourceSha256 = agentTurnAskResolutionSourceSha256({
          askUid: row.ask_uid,
          executionLeaseUid: row.execution_lease_uid,
          workerGeneration: decodeSequence(row.worker_generation),
          runtimeBindingSha256:
            new Uint8Array(row.runtime_binding_sha256),
          sourceKind: row.source_kind,
          candidateSha256: new Uint8Array(row.candidate_sha256),
          sourceAt,
        });
      }
      if (
        !commonIsConsistent ||
        !sourceIsConsistent ||
        !bytesEqual(row.source_sha256, expectedSourceSha256)
      ) {
        throw new DurableLedgerInvariantError(
          "stored Agent-Turn Ask resolution source is inconsistent");
      }
    }
    const publicAnswerResults = this.#database.query(
      `SELECT principal_uid, method, idempotency_key, request, result
       FROM idempotency_results
       WHERE method = ? AND result_type = ?
       ORDER BY principal_uid, idempotency_key`).all(
      AnswerAskRequestSchema.typeName,
      AnswerAskResponseSchema.typeName) as Array<{
      principal_uid: string;
      method: string;
      idempotency_key: string;
      request: SQLiteBlob;
      result: SQLiteBlob;
    }>;
    for (const row of publicAnswerResults) {
      const response = decodeStoredCanonical(
        AnswerAskResponseSchema,
        row.result,
        "stored AnswerAsk idempotency response is invalid");
      const resultAsk = response.ask;
      if (
        resultAsk === undefined ||
        !rows.some((binding) => binding.ask_uid === resultAsk.askUid)
      ) {
        continue;
      }
      const source = sourceRows.find((candidate) =>
        candidate.ask_uid === resultAsk.askUid
      );
      const receipt = this.#database.query(
        `SELECT 1 FROM agent_turn_ask_resolution_receipts
         WHERE ask_uid = ?`).get(resultAsk.askUid);
      const currentAsk = readRequired(this.#database, 
        "asks",
        "ask_uid",
        resultAsk.askUid,
        AskSchema);
      if (
        source?.source_kind !== AGENT_TURN_ASK_SOURCE_PUBLIC_ANSWER ||
        source.source_principal_uid !== row.principal_uid ||
        source.source_method !== row.method ||
        source.source_idempotency_key !== row.idempotency_key ||
        source.source_request === null ||
        !bytesEqual(source.source_request, row.request) ||
        receipt === null ||
        !equals(AskSchema, resultAsk, currentAsk)
      ) {
        throw new DurableLedgerInvariantError(
          "Agent-Turn AnswerAsk public result has no exact source");
      }
    }

    const receiptRows = this.#database.query(
      `SELECT ask_uid, execution_lease_uid, worker_generation,
              request_idempotency_key, delivery_sha256, request_sha256,
              request, response_sha256, response, space_uid,
              resolved_space_ledger_seq, resolved_envelope_sha256,
              acknowledged_at, receipt_sha256
       FROM agent_turn_ask_resolution_receipts ORDER BY ask_uid`).all() as AgentTurnAskResolutionReceiptRow[];
    for (const row of receiptRows) {
      const preparedRow = preparedRows.find((candidate) =>
        candidate.ask_uid === row.ask_uid
      );
      const binding = rows.find((candidate) =>
        candidate.ask_uid === row.ask_uid
      );
      if (preparedRow === undefined || binding === undefined) {
        throw new DurableLedgerInvariantError(
          "Agent-Turn Ask resolution receipt lost its preparation");
      }
      const request = decodeStoredCanonical(
        AcknowledgeAgentTurnAskResolutionRequestSchema,
        row.request,
        "stored Agent-Turn Ask acknowledgement request is invalid");
      const response = decodeStoredCanonical(
        AcknowledgeAgentTurnAskResolutionResponseSchema,
        row.response,
        "stored Agent-Turn Ask acknowledgement response is invalid");
      const acknowledgedAt = decodeStoredCanonical(
        TimestampSchema,
        row.acknowledged_at,
        "stored Agent-Turn Ask acknowledgement time is invalid");
      const envelope = readLedgerEnvelopeAt(this.#database, 
        row.space_uid,
        decodeSequence(row.resolved_space_ledger_seq));
      const resolution = decodeStoredCanonical(
        AskResolutionSchema,
        preparedRow.resolution,
        "stored acknowledged Agent-Turn Ask resolution is invalid");
      const ask = readRequired(this.#database, "asks", "ask_uid", row.ask_uid, AskSchema);
      const receiptSha256 = agentTurnAskResolutionReceiptSha256({
        askUid: row.ask_uid,
        executionLeaseUid: row.execution_lease_uid,
        workerGeneration: decodeSequence(row.worker_generation),
        deliverySha256: new Uint8Array(row.delivery_sha256),
        requestSha256: new Uint8Array(row.request_sha256),
        responseSha256: new Uint8Array(row.response_sha256),
        resolvedSpaceLedgerSeq:
          decodeSequence(row.resolved_space_ledger_seq),
        resolvedEnvelopeSha256:
          new Uint8Array(row.resolved_envelope_sha256),
        acknowledgedAt,
      });
      const resolvedEvent = envelope.event.case === "ledger" &&
          envelope.event.value.event.case === "askResolved"
        ? envelope.event.value.event.value
        : undefined;
      if (
        row.execution_lease_uid !== preparedRow.execution_lease_uid ||
        !bytesEqual(row.worker_generation, preparedRow.worker_generation) ||
        row.request_idempotency_key !== request.idempotencyKey ||
        request.askUid !== row.ask_uid ||
        request.executionLeaseUid !== row.execution_lease_uid ||
        !bytesEqual(request.deliverySha256, row.delivery_sha256) ||
        !bytesEqual(row.delivery_sha256, preparedRow.delivery_sha256) ||
        !bytesEqual(row.request_sha256, sha256(row.request)) ||
        !bytesEqual(row.response_sha256, sha256(row.response)) ||
        row.space_uid !== binding.space_uid ||
        !bytesEqual(
          row.resolved_envelope_sha256,
          sha256(canonicalProtoBytes(EventEnvelopeSchema, envelope))) ||
        envelope.emittedAt === undefined ||
        !equals(TimestampSchema, envelope.emittedAt, acknowledgedAt) ||
        !bytesEqual(row.receipt_sha256, receiptSha256) ||
        resolvedEvent?.askUid !== row.ask_uid ||
        resolvedEvent.state !== preparedRow.state ||
        resolvedEvent.resolution === undefined ||
        !equals(AskResolutionSchema, resolvedEvent.resolution, resolution) ||
        ask.state !== preparedRow.state ||
        ask.resolution === undefined ||
        !equals(AskResolutionSchema, ask.resolution, resolution) ||
        response.ask === undefined ||
        !equals(AskSchema, response.ask, ask) ||
        response.agentSession === undefined ||
        response.agentSession.agentSessionUid !== binding.agent_session_uid ||
        response.agentSession.spaceUid !== binding.space_uid ||
        response.agentSession.threadUid !== binding.thread_uid ||
        response.agentSession.participantUid !==
          binding.asking_participant_uid ||
        response.agentSession.state !== AgentSessionState.RUNNING ||
        response.agentSession.updatedAt === undefined ||
        !equals(
          TimestampSchema,
          response.agentSession.updatedAt,
          acknowledgedAt) ||
        response.committedSpaceLedgerSeq !==
          decodeSequence(row.resolved_space_ledger_seq) ||
        response.acknowledgedAt === undefined ||
        !equals(TimestampSchema, response.acknowledgedAt, acknowledgedAt) ||
        compareTimestamps(
          acknowledgedAt,
          decodeStoredCanonical(
            TimestampSchema,
            preparedRow.prepared_at,
            "stored acknowledged Agent-Turn Ask preparation time is invalid")) < 0 ||
        active.some((candidate) => candidate.ask_uid === row.ask_uid)
      ) {
        throw new DurableLedgerInvariantError(
          "stored Agent-Turn Ask resolution receipt is inconsistent");
      }
    }
    const sessionLossRows = this.#database.query(
      `SELECT ask_uid, execution_lease_uid, worker_generation,
              runtime_binding_sha256, native_proof, native_proof_sha256,
              error_sha256,
              idempotency_key, disposition, space_uid,
              resolved_space_ledger_seq, resolved_envelope_sha256,
              observed_at, recorded_at, agent_session, turn, lease_state,
              attention_sequence, receipt_sha256
       FROM agent_turn_ask_session_loss_receipts ORDER BY ask_uid`).all() as AgentTurnAskSessionLossReceiptRow[];
    for (const row of sessionLossRows) {
      const binding = rows.find((candidate) =>
        candidate.ask_uid === row.ask_uid
      );
      if (binding === undefined) {
        throw new DurableLedgerInvariantError(
          "stored Agent-Turn Ask session-loss receipt lost its binding");
      }
      const ask = readRequired(this.#database, 
        "asks",
        "ask_uid",
        row.ask_uid,
        AskSchema);
      const session = decodeStoredCanonical(
        AgentSessionSchema,
        row.agent_session,
        "stored Agent-Turn Ask session-loss session is invalid");
      const turn = decodeStoredCanonical(
        TurnSchema,
        row.turn,
        "stored Agent-Turn Ask session-loss Turn is invalid");
      const observedAt = decodeStoredCanonical(
        TimestampSchema,
        row.observed_at,
        "stored Agent-Turn Ask session-loss observation is invalid");
      const recordedAt = decodeStoredCanonical(
        TimestampSchema,
        row.recorded_at,
        "stored Agent-Turn Ask session-loss record time is invalid");
      const resolvedSeq = decodeSequence(row.resolved_space_ledger_seq);
      const attentionSequence = decodeSequence(row.attention_sequence);
      const envelope = readLedgerEnvelopeAt(this.#database, row.space_uid, resolvedSeq);
      const envelopeEvent = envelope.event.case === "ledger" &&
          envelope.event.value.event.case === "askResolved"
        ? envelope.event.value.event.value
        : undefined;
      const nativeProofSha256 = sha256(row.native_proof);
      const expectedReceiptSha256 =
        agentTurnAskSessionLossReceiptSha256({
          askUid: row.ask_uid,
          executionLeaseUid: row.execution_lease_uid,
          workerGeneration: decodeSequence(row.worker_generation),
          runtimeBindingSha256: row.runtime_binding_sha256,
          nativeProofSha256,
          errorSha256: row.error_sha256,
          idempotencyKey: row.idempotency_key,
          disposition: row.disposition,
          spaceUid: row.space_uid,
          resolvedSpaceLedgerSeq: resolvedSeq,
          resolvedEnvelopeSha256: row.resolved_envelope_sha256,
          observedAt,
          recordedAt,
          agentSessionSha256: sha256(row.agent_session),
          turnSha256: sha256(row.turn),
          leaseState: row.lease_state as ExecutionLeaseState,
          attentionSequence,
        });
      const leaseRow = executionLeaseRow(this.#database, row.execution_lease_uid);
      const interruption = this.#database.query(
        `SELECT 1 AS present FROM execution_lease_interruptions
         WHERE execution_lease_uid = ?`).get(row.execution_lease_uid);
      const completionMetadata = this.#database.query(
        `SELECT idempotency_key, completed_at
         FROM execution_lease_completions
         WHERE execution_lease_uid = ?`).get(row.execution_lease_uid) as {
        idempotency_key: string;
        completed_at: SQLiteBlob;
      } | null;
      const completion = completionMetadata === null
        ? undefined
        : this.findExecutionLeaseCompletion(row.execution_lease_uid);
      const sessionProviderBinding =
        this.findAgentSessionProviderBinding(binding.agent_session_uid);
      const turnProviderBinding =
        this.findAgentTurnProviderBinding(binding.turn_uid);
      const resumableOutcomeIsConsistent =
        row.disposition === AGENT_TURN_ASK_SESSION_LOSS_RESUMABLE &&
        row.lease_state === ExecutionLeaseState.REVOKED &&
        leaseRow.state === ExecutionLeaseState.REVOKED &&
        completionMetadata === null &&
        interruption === null &&
        session.state === AgentSessionState.DISCONNECTED &&
        session.updatedAt !== undefined &&
        equals(TimestampSchema, session.updatedAt, recordedAt) &&
        session.participantUid === binding.asking_participant_uid &&
        session.providerSessionRef !== undefined &&
        session.providerSessionPersistence ===
          AgentProviderSessionPersistence.PERSISTENT &&
        session.providerStateRef !== undefined &&
        session.providerStateRef.length > 0 &&
        sessionProviderBinding?.agentSession !== undefined &&
        sessionProviderBinding.agentSession.harnessRef === session.harnessRef &&
        sessionProviderBinding.agentSession.providerRef === session.providerRef &&
        sessionProviderBinding.agentSession.providerSessionRef ===
          session.providerSessionRef &&
        sessionProviderBinding.agentSession.providerSessionPersistence ===
          AgentProviderSessionPersistence.PERSISTENT &&
        sessionProviderBinding.agentSession.providerStateRef ===
          session.providerStateRef &&
        turnProviderBinding !== undefined &&
        turnProviderBinding.agentSessionUid === session.agentSessionUid &&
        turnProviderBinding.establishingExecutionLeaseUid ===
          row.execution_lease_uid &&
        turnProviderBinding.providerSessionRef === session.providerSessionRef &&
        turnProviderBinding.providerSessionPersistence ===
          AgentProviderSessionPersistence.PERSISTENT &&
        turnProviderBinding.providerStateRef === session.providerStateRef &&
        turn.status === TurnStatus.RUNNING &&
        turn.dispatchUid === binding.dispatch_uid &&
        turn.participantUid === binding.asking_participant_uid;
      const nonresumableOutcomeIsConsistent =
        row.disposition === AGENT_TURN_ASK_SESSION_LOSS_NONRESUMABLE &&
        row.lease_state === ExecutionLeaseState.COMPLETED &&
        leaseRow.state === ExecutionLeaseState.COMPLETED &&
        interruption === null &&
        completionMetadata?.idempotency_key ===
          `session-loss:${row.idempotency_key}` &&
        equals(
          TimestampSchema,
          decodeStoredCanonical(
            TimestampSchema,
            completionMetadata?.completed_at ?? new Uint8Array(),
            "stored Agent-Turn Ask session-loss completion time is invalid"),
          recordedAt) &&
        completion?.response.agentSession !== undefined &&
        equals(
          AgentSessionSchema,
          completion.response.agentSession,
          session) &&
        completion.response.turn !== undefined &&
        equals(TurnSchema, completion.response.turn, turn) &&
        session.state === AgentSessionState.FAILED &&
        session.updatedAt !== undefined &&
        equals(TimestampSchema, session.updatedAt, recordedAt) &&
        session.participantUid === binding.asking_participant_uid &&
        turn.status === TurnStatus.FAILED &&
        turn.completedAt !== undefined &&
        equals(TimestampSchema, turn.completedAt, recordedAt) &&
        turn.dispatchUid === binding.dispatch_uid &&
        turn.participantUid === binding.asking_participant_uid;
      validateNativeWorkerAbsenceProof(
        decodeSequence(row.worker_generation),
        row.native_proof);
      if (
        binding.execution_lease_uid !== row.execution_lease_uid ||
        !bytesEqual(binding.worker_generation, row.worker_generation) ||
        !bytesEqual(
          binding.runtime_binding_sha256,
          row.runtime_binding_sha256) ||
        !bytesEqual(row.native_proof_sha256, nativeProofSha256) ||
        session.lastError === undefined ||
        !bytesEqual(
          row.error_sha256,
          sha256(canonicalProtoBytes(ErrorSchema, session.lastError))) ||
        compareTimestamps(recordedAt, observedAt) < 0 ||
        ask.state !== AskState.EXPIRED ||
        ask.resolution?.outcome.case !== "expiry" ||
        ask.resolution.outcome.value.reason !== "session_lost" ||
        ask.resolution.outcome.value.appliedDefaultOptionKey !== undefined ||
        ask.resolution.resolvedAt === undefined ||
        !equals(TimestampSchema, ask.resolution.resolvedAt, recordedAt) ||
        envelope.participantUid !== undefined ||
        envelopeEvent?.askUid !== row.ask_uid ||
        envelopeEvent.state !== AskState.EXPIRED ||
        envelopeEvent.resolution === undefined ||
        !equals(AskResolutionSchema, envelopeEvent.resolution, ask.resolution) ||
        envelope.emittedAt === undefined ||
        !equals(TimestampSchema, envelope.emittedAt, recordedAt) ||
        !bytesEqual(
          row.resolved_envelope_sha256,
          sha256(canonicalProtoBytes(EventEnvelopeSchema, envelope))) ||
        session.agentSessionUid !== binding.agent_session_uid ||
        session.spaceUid !== binding.space_uid ||
        session.threadUid !== binding.thread_uid ||
        turn.turnUid !== binding.turn_uid ||
        turn.spaceUid !== binding.space_uid ||
        turn.threadUid !== binding.thread_uid ||
        attentionSequence < 1n ||
        attentionSequence > this.attentionSequence() ||
        (!resumableOutcomeIsConsistent &&
          !nonresumableOutcomeIsConsistent) ||
        !bytesEqual(row.receipt_sha256, expectedReceiptSha256)
      ) {
        throw new DurableLedgerInvariantError(
          "stored Agent-Turn Ask session-loss receipt is inconsistent");
      }
    }
    const waitingSessions = this.#database.query(
      `SELECT agent_session_uid, message
       FROM agent_sessions ORDER BY agent_session_uid`).all() as Array<{
      agent_session_uid: string;
      message: SQLiteBlob;
    }>;
    for (const row of waitingSessions) {
      const session = decodeStoredCanonical(
        AgentSessionSchema,
        row.message,
        "stored AgentSession is invalid during Agent-Turn Ask audit");
      if (session.state !== AgentSessionState.WAITING_ASK) continue;
      const live = active.filter((candidate) =>
        candidate.agent_session_uid === row.agent_session_uid
      );
      if (live.length !== 1) {
        throw new DurableLedgerInvariantError(
          "WAITING_ASK AgentSession lacks exactly one active Ask");
      }
    }
    for (const binding of rows) {
      const ask = readRequired(this.#database, 
        "asks",
        "ask_uid",
        binding.ask_uid,
        AskSchema);
      if (ask.state === AskState.PENDING) continue;
      if (active.some((candidate) => candidate.ask_uid === ask.askUid)) {
        throw new DurableLedgerInvariantError(
          "terminal Agent-Turn Ask retains active ownership");
      }
      if (
        receiptRows.some((candidate) => candidate.ask_uid === ask.askUid)
      ) {
        continue;
      }
      if (
        sessionLossRows.some((candidate) => candidate.ask_uid === ask.askUid)
      ) {
        continue;
      }
      if (
        ask.state !== AskState.CANCELLED ||
        ask.resolution?.outcome.case !== "cancellation" ||
        ask.resolution.resolvedAt === undefined
      ) {
        throw new DurableLedgerInvariantError(
          "terminal Agent-Turn Ask has no recognized winner journal");
      }
      const interruption = this.#database.query(
        `SELECT reason_ref, requested_at, retired_agent_turn_ask_uid
         FROM execution_lease_interruptions
         WHERE execution_lease_uid = ?`).get(binding.execution_lease_uid) as {
        reason_ref: string;
        requested_at: SQLiteBlob;
        retired_agent_turn_ask_uid: string | null;
      } | null;
      const expectedInterruptionReason =
        interruption?.reason_ref === "turn_cancelled" ||
          interruption?.reason_ref === "dispatch_cancelled"
          ? interruption.reason_ref
          : "agent_detached";
      if (
        interruption !== null &&
        interruption.retired_agent_turn_ask_uid === ask.askUid &&
        ask.resolution.outcome.value.reason === expectedInterruptionReason &&
        equals(
          TimestampSchema,
          ask.resolution.resolvedAt,
          decodeStoredCanonical(
            TimestampSchema,
            interruption.requested_at,
            "stored interrupted Agent-Turn Ask time is invalid"))
      ) {
        continue;
      }
      const completion = this.#database.query(
        `SELECT idempotency_key, completed_at
         FROM execution_lease_completions
         WHERE execution_lease_uid = ?`).get(binding.execution_lease_uid) as {
        idempotency_key: string;
        completed_at: SQLiteBlob;
      } | null;
      const session = readRequired(this.#database, 
        "agent_sessions",
        "agent_session_uid",
        binding.agent_session_uid,
        AgentSessionSchema);
      if (
        completion !== null &&
        completion.idempotency_key ===
          `crash:${binding.execution_lease_uid}` &&
        ask.resolution.outcome.value.reason === "agent_detached" &&
        session.state === AgentSessionState.FAILED &&
        equals(
          TimestampSchema,
          ask.resolution.resolvedAt,
          decodeStoredCanonical(
            TimestampSchema,
            completion.completed_at,
            "stored crashed Agent-Turn Ask time is invalid"))
      ) {
        continue;
      }
      const leaseRow = executionLeaseRow(this.#database, binding.execution_lease_uid);
      if (
        leaseRow.state === ExecutionLeaseState.REVOKED &&
        session.state === AgentSessionState.DISCONNECTED &&
        session.updatedAt !== undefined &&
        ask.resolution.outcome.value.reason === "agent_detached" &&
        equals(
          TimestampSchema,
          ask.resolution.resolvedAt,
          session.updatedAt)
      ) {
        continue;
      }
      throw new DurableLedgerInvariantError(
        "terminal Agent-Turn Ask has no recognized winner journal");
    }
  }

  #validateAutonomyLeaseAuthority(lease: ExecutionLease, agentSession: AgentSession, turn: Turn, dispatch: Dispatch, trustedNow: Date, enforceStartIdleDeadline = true): VerifiedAutonomyLeaseAuthority | undefined {
    return lg3ValidateAutonomyLeaseAuthority(this.#lg3Value(), lease, agentSession, turn, dispatch, trustedNow, enforceStartIdleDeadline);
  }

  #requireCurrentAutonomyLeaseAuthorityInsideTransaction(lease: ExecutionLease, agentSession: AgentSession, turn: Turn, dispatch: Dispatch, trustedNow: Date): void {
    return lg3RequireCurrentAutonomyLeaseAuthorityInsideTransaction(this.#lg3Value(), lease, agentSession, turn, dispatch, trustedNow);
  }

}

import {
  ActiveAgentTurnAskRow,
  AgentTurnAskBindingRow,
  AgentTurnAskPreparedResolutionRow,
  AgentTurnAskResolutionReceiptRow,
  AgentTurnAskResolutionSourceIdentityRow,
  AgentTurnAskResolutionSourceRow,
  AgentTurnAskSessionLossReceiptRow,
  BudgetAdmissionUsage,
  accountingCapSiblingSuspensionFinalizationDigest,
  addTurnUsage,
  agentTurnAskResolutionCandidateSha256,
  agentTurnAskResolutionDeliverySha256,
  agentTurnAskResolutionReceiptSha256,
  agentTurnAskResolutionSourceMatches,
  agentTurnAskResolutionSourceSha256,
  agentTurnAskRuntimeBindingSha256,
  agentTurnAskSessionLossReceiptSha256,
  aggregateDispatchStatus,
  askExpiryScheduleDigest,
  autonomyAnswerDeliverySha256,
  autonomyAnswerRequestIdentitySha256,
  autonomyApprovalDecisionSha256,
  autonomySessionEffectiveDeadline,
  boardArchiveEndFrameByteLength,
  budgetCapsEqual,
  budgetCapsStrictlyDecrease,
  budgetConsumedLeaseSupersessionDigest,
  budgetConsumedLeaseSupersessionFinalizationDigest,
  budgetOverrideVariant,
  budgetReservationCompatible,
  bytesEqual,
  canonicalGrantPromptPolicy,
  canonicalGrantPromptPolicyBytes,
  canonicalSql,
  cloneBudgetDraft,
  compareBudgetViolations,
  compareMemoryRecency,
  compareTimestamps,
  compareUtf8,
  concatenateBytes,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  encodeSignedMagnitude,
  errorMessage,
  exceedsLeaseUsageCaps,
  exceedsSignedLeaseUsageCaps,
  framedSha256,
  grantScopeForEvaluationContext,
  harnessInterruptionError,
  isDurableGrantPromptChoice,
  normalizeCreateGrantRequest,
  normalizeSQLiteError,
  normalizedAgentTurnAskResolutionOutcome,
  providerUsageAdjustmentDigest,
  providerUsageReconciliationDigest,
  requireInterruptionReason,
  requireMessage,
  requireSpace,
  requireText,
  requireTypedUID,
  requireUID,
  sameCommitPttRequest,
  sameCreateDispatchRequest,
  sameCreateThreadRequest,
  sameRegenerateTurnRequest,
  sha256,
  subtractCumulativeTurnUsage,
  subtractReconciledTurnUsage,
  terminal,
  terminalDispatch,
  timestamp,
  timestampDate,
  timestampScalar,
  turnUsageHasNonzeroValue,
  validInterruptionGrace,
  validateAgentSessionShape,
  validateAgentTurnAskResolutionAttribution,
  validateAgentTurnAskResolutionSource,
  validateAgentTurnLeaseShape,
  validateAnnotationInput,
  validateArtifact,
  validateAskResolution,
  validateAskStorageLimits,
  validateBudgetConsumedLeaseSupersessionControl,
  validateBudgetRuntimePlan,
  validateBudgetStorageLimits,
  validateCumulativeTurnUsage,
  validateDurableBudgetDraft,
  validateMemoryEntry,
  validateOrdinaryWorkerFailureCompletion,
  validateParticipant,
  validatePreparedAgentTurnAskExpiry,
  validateVoiceStorageLimits,
  validateWorkStorageLimits,
  workGrantPromptOptions,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
  DurableBoardEventFrameCapacityError,
  DurableWorkResponseFrameCapacityError,
  DurableAskAlreadyResolvedError,
  DurableArtifactQuotaError,
  DurableBudgetCapacityError,
  DurableTransferIntegrityError,
  DurableBundleSpaceCollisionError,
} from "./durable-space-ledger-errors.ts";
import {
  readOptional,
  readRequired,
  requireLiveSpace,
  requireMutableSpace,
  requireParticipant,
  idempotencyRow,
  insertIdempotencyResult,
} from "./durable-space-ledger-kernel.ts";
import {
  interruptionOwnsRetiredAgentTurnAsk,
  insertAgentTurnAskSessionLossReceiptInsideTransaction,
  findAgentTurnAskSessionLossReceipt,
  grantAskAnswerReplayInsideTransaction,
  grantAuditSequenceInsideTransaction,
  grantSetAtAuditSequenceInsideTransaction,
  replayWorkStartPromptInsideTransaction,
  availableGrantOnceAuthorizationForStageInsideTransaction,
  recordWorkStartRetryEvaluationEpochInsideTransaction,
  writeTransferRow,
  artifactVersion,
  storeCommitResult,
  deleteUnreferencedBlob,
  annotationResponse,
  readLedgerEnvelopeAt,
  readWorkItemProjection,
  updateWorkItemProjectionInsideTransaction,
  insertWorkAttemptProjectionInsideTransaction,
  memoryLastSequenceInsideTransaction,
  currentMemoryEntryForKey,
  appendStreamEndInsideTransaction,
  storeParticipant,
  insertEntity,
  updateEntity,
  validateAgentSessionAttentionStatesInsideTransaction,
  executionLeaseRow,
  agentTurnExecutionRow,
  validateExecutionLeaseBudgetBindingsInsideTransaction,
  insertExecutionLeasePricingBinding,
  readExecutionLeasePricingBinding,
  validateDispatchAggregateChargeSetForAttributionInsideTransaction,
  validateBudgetChargeSetForAttributionInsideTransaction,
  validateDispatchAggregateAccountingInsideTransaction,
  insertReconciledUsageAccountingEntryInsideTransaction,
  applyProviderAggregateReconciliationInsideTransaction,
  budgetRequestReplay,
  insertBudgetRequestJournalInsideTransaction,
  nextBudgetChangeSequenceInsideTransaction,
  insertBudgetRevisionInsideTransaction,
  validateStoredBudgetMirrors,
  budgetHasLiveReservations,
  budgetHasCharges,
  executionLeaseHasBudgetInvalidation,
  isPreconsumeBudgetReplacement,
  validatePendingAskInventoryHistoryInsideTransaction,
  validateAskQueryProjectionInsideTransaction,
  validateAskTemporalMembershipsInsideTransaction,
  validateVoiceRouteAskOwnersInsideTransaction,
  validateBudgetRevisionProjectionInsideTransaction,
  validateBudgetSnapshotSequencesInsideTransaction,
  validateBudgetThresholdMarkersInsideTransaction,
  validateBudgetBindingLifecycleInsideTransaction,
  insertAutonomyLeaseAuthorityInsideTransaction,
  insertExecutionLeaseGrantProjectionInsideTransaction,
  validateAutonomyLeaseAuthorityProjectionInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import {
  appendBoardEventInsideTransaction,
  appendBoardStreamEndInsideTransaction,
} from "./durable-space-ledger-board.ts";
import {
  migrate,
} from "./durable-space-ledger-migrations.ts";
import {
  pinGrantPromptPolicy,
  insertExecutionLeaseBudgetBindingsInsideTransaction,
  ownedTransfer,
  requirePrincipalAuthorizationAtHeadInsideTransaction,
  approveBlockedBudgetAskInsideTransaction,
  materializeTransferExpiry,
  requireBudgetScopeMoveCapacityInsideTransaction,
  matchingBudgetsForAdmission,
  validateAskBudgetOverrideStateInsideTransaction,
  validateStoredPreconsumeBudgetReplacementInsideTransaction,
  sweepBudgetReservationsInsideTransaction,
  requireFoundationWorkAttemptResponseFrameCapacity,
  createAutonomyAuthorityInsideTransaction,
  evaluateBudgetTargetAdmission,
  validateWorkStartEligibilityInsideTransaction,
  resolveBlockedBudgetDenialInsideTransaction,
  validateBudgetPreconsumeGenerationTeardownsInsideTransaction,
  resolveInitialUsagePricingBasis,
  budgetViewInsideTransaction,
  requireMatchingIdempotency,
  chargeBudgetAttributionInsideTransaction,
  allocateDispatchAggregateCaps,
  appendInsideTransaction,
  appendMemoryEventInsideTransaction,
  createSpaceInsideTransaction,
  readBudget,
  reconcileRequiredParticipantsInsideTransaction,
  appendUsageAttributionInsideTransaction,
  validatePendingAskHostInventoryHistoryInsideTransaction,
  recordAutonomySessionActivityInsideTransaction,
  recordWorkStartDenialInsideTransaction,
  insertDispatchAggregateReservationInsideTransaction,
  validateWorkStartDenialsInsideTransaction,
  expireBlockedBudgetAskInsideTransaction,
  validateExecutionLeaseGrantProjectionInsideTransaction,
  validatePendingAskCapacityInsideTransaction,
  appendMemoryStreamEndInsideTransaction,
  validateInitialAutonomyApprovalInsideTransaction,
  artifactIdempotency,
  insertBudgetReservationInsideTransaction,
  transferCreatedVersion,
  materializeExpiredMemoryInsideTransaction,
  failTransferInsideTransaction,
  validateDispatchAggregates,
  requireActiveWorkAttemptCapacityInsideTransaction,
  requireNoLiveProducers,
  appendRestorationMemoryEvent,
  appendRestorationLedgerEvent,
  admitRequiredParticipantsInsideTransaction,
  upsertGrantInsideTransaction,
  validateGrantPromptSubstrateInsideTransaction,
  insertDispatchTargetAdmissionPlanInsideTransaction,
  requireBudgetThresholdCapacity,
  appendGrantAuditInsideTransaction,
  chargeDispatchAggregateAttributionInsideTransaction,
  applyProviderBudgetReconciliationInsideTransaction,
  priceLeaseUsage,
  pinGrantEvaluatorAuthority,
  requireBundleStaging,
  accountTerminalAgentTurnUsageInsideTransaction,
} from "./durable-ledger-ops.ts";
import type {
  lg3Ctx,
} from "./durable-ledger-ops2.ts";
import {
  lg3AbortTransferIdempotent,
  lg3ActivatePrincipalAuthorizationMirror,
  lg3AdmitParticipant,
  lg3AdvanceAttentionSequenceInsideTransaction,
  lg3AllocateExecutionLeaseWorkerGeneration,
  lg3AllocateWorkEffectWorkerGeneration,
  lg3ApplyPrincipalAuthorizationChanges,
  lg3ArchiveBudget,
  lg3ArchiveMemoryEntryIdempotencyResult,
  lg3ArtifactStoreUsage,
  lg3AskStorageLimits,
  lg3AttentionSequence,
  lg3AuditUsageAccountingProjection,
  lg3BeginArtifactDownloadIdempotent,
  lg3BeginArtifactUploadIdempotent,
  lg3BeginBoundWorkDispatchCancellationIntent,
  lg3BeginBudgetPreconsumeGenerationTeardown,
  lg3BeginBundleExportDownloadIdempotent,
  lg3BeginBundleImportUploadIdempotent,
  lg3BeginPttIdempotencyResult,
  lg3BeginPttIdempotent,
  lg3BindAgentTurnProvider,
  lg3BoardEventMaxFrameBytes,
  lg3BoardStreamBoundary,
  lg3BudgetAdmissionRuntimeAvailable,
  lg3BudgetStorageLimits,
  lg3CancelRecoverySuccessorWithProofInsideTransaction,
  lg3CommitPttIdempotencyResult,
  lg3ConfirmAutonomyGenerationTeardown,
  lg3ConfirmBudgetPreconsumeGenerationTeardown,
  lg3ConfirmGrantExpiryGenerationTeardown,
  lg3ConfirmGrantGenerationTeardown,
  lg3ConfirmRecoverySuccessorPendingGenerationTeardown,
  lg3ConsumeWorkEffectExecutionLease,
  lg3ConversationAt,
  lg3CreateBudget,
  lg3CreateThreadIdempotencyResult,
  lg3DeleteSpaceIdempotencyResult,
  lg3DeleteSpaceIdempotent,
  lg3DispatchIdempotencyResult,
  lg3ExpireAutonomyAskInsideTransaction,
  lg3FailBundleImportTransfer,
  lg3FindAccountingCapSiblingSuspension,
  lg3FindAgentSession,
  lg3FindAgentSessionProviderBinding,
  lg3FindAgentTurnAskPreparedResolution,
  lg3FindAgentTurnExecution,
  lg3FindAgentTurnProviderBinding,
  lg3FindAgentTurnProviderTerminalReceipt,
  lg3FindAgentTurnProviderTerminalResponse,
  lg3FindAsk,
  lg3FindAskAuthorizationSpaceUid,
  lg3FindAutonomyGenerationTeardown,
  lg3FindBudget,
  lg3FindBudgetAuthorizationScope,
  lg3FindBudgetAuthorizationScopeAtRevision,
  lg3FindBudgetAuthorizedView,
  lg3FindBudgetConsumedLeaseSupersession,
  lg3FindBudgetPreconsumeGenerationTeardown,
  lg3FindCurrentMemoryEntryByKey,
  lg3FindDispatch,
  lg3FindExecutionLease,
  lg3FindExecutionLeaseCompletion,
  lg3FindExecutionLeaseInterruption,
  lg3FindExecutionLeaseInterruptionFinalization,
  lg3FindExecutionLeaseWorkerGeneration,
  lg3FindExecutionLeaseWorkerGenerationSeal,
  lg3FindGrant,
  lg3FindGrantAuthorizationScope,
  lg3FindGrantExpiryGenerationTeardown,
  lg3FindGrantGenerationTeardown,
  lg3FindLiveWorkEffectLeaseForAttempt,
  lg3FindMemoryEntry,
  lg3FindNativeWorkerAbsenceReceipt,
  lg3FindParticipant,
  lg3FindRecoverySuccessorCleanupProof,
  lg3FindRecoverySuccessorPendingGenerationTeardown,
  lg3FindSpace,
  lg3FindThread,
  lg3FindTurnSpaceUid,
  lg3FindTurnView,
  lg3FindVoiceCall,
  lg3FindVoiceCallByCaptureIdentity,
  lg3FindWorkAttempt,
  lg3FindWorkEffectLease,
  lg3FindWorkItem,
  lg3GetArtifact,
  lg3GetTransfer,
  lg3GetUsageTotals,
  lg3GrantAuditEventMaxFrameBytes,
  lg3GrantAuditStreamBoundary,
  lg3GrantSecurityProfile,
  lg3IntegrityCheck,
  lg3InvalidatePrincipalAuthorizationReadiness,
  lg3IssueCompatibleAgentTurnSuccessorLease,
  lg3IssueNarrowedAgentTurnReplacementLease,
  lg3IssueNarrowedAgentTurnSuccessorLease,
  lg3JournalMode,
  lg3LastSequence,
  lg3LatestUsageAttribution,
  lg3ListAccountingCapSiblingSuspensionsForTrigger,
  lg3ListAgentSessionAttentionSources,
  lg3ListArtifacts,
  lg3ListAsksAt,
  lg3ListBudgetPage,
  lg3ListBudgets,
  lg3ListGrantAuditPage,
  lg3ListGrantPage,
  lg3ListParticipants,
  lg3ListPendingAccountingCapSiblingSuspensions,
  lg3ListPendingAgentTurnAskSessionLossCandidates,
  lg3ListPendingAutonomyGenerationTeardowns,
  lg3ListPendingBudgetConsumedLeaseSupersessions,
  lg3ListPendingBudgetPreconsumeGenerationTeardowns,
  lg3ListPendingExecutionLeaseInterruptions,
  lg3ListPendingGrantExpiryGenerationTeardowns,
  lg3ListPendingGrantGenerationTeardowns,
  lg3ListPendingRecoverySuccessorGenerationTeardowns,
  lg3ListPendingVoiceRouteAskDeadlines,
  lg3ListPendingWireAskDeadlines,
  lg3ListReadCursors,
  lg3ListSpaces,
  lg3ListUsageAttributions,
  lg3ListWorkAttemptPage,
  lg3ListWorkItemPage,
  lg3ListWorkSnapshotPage,
  lg3MaxGrantPageSize,
  lg3MemoryAt,
  lg3MemoryStreamBoundary,
  lg3NextAuthorityExpiryDeadline,
  lg3ParticipantInSpace,
  lg3PreflightBudget,
  lg3PreflightBundleImportCommit,
  lg3PrincipalAuthorizationMirrorHead,
  lg3PrincipalAuthorizationReady,
  lg3PrincipalAuthorizationSnapshot,
  lg3ReconcileBundleStages,
  lg3RecordAgentTurnProviderTerminal,
  lg3RecordNativeWorkerAbsence,
  lg3RecordRecoverySuccessorCleanupProof,
  lg3RecordWorkStartPromptInsideTransaction,
  lg3RegenerateTurnIdempotencyResult,
  lg3ReplanLiveBudgetReservationsInsideTransaction,
  lg3Replay,
  lg3ReplayAcceptedBoardSubscriptionPage,
  lg3ReplayAcceptedMemorySubscriptionPage,
  lg3ReplayAcceptedSubscriptionPage,
  lg3ReplayBoardPage,
  lg3ReplayBundleExport,
  lg3ReplayCreateGrantEnforcement,
  lg3ReplayGrantAskAnswerIdempotent,
  lg3ReplayGrantAuditPage,
  lg3ReplayMemoryPage,
  lg3ReplayPage,
  lg3ReplayTransferPage,
  lg3ReplayVoiceRouteAnswer,
  lg3RequireCurrentAutonomyLeaseAuthorityInsideTransaction,
  lg3RequireCurrentPrincipalAuthorizationHeadInsideTransaction,
  lg3ResolveDueWireAskInsideTransaction,
  lg3RetireAgentTurnAskForInterruptionInsideTransaction,
  lg3RetireAgentTurnAskForLostRuntimeInsideTransaction,
  lg3RevokeInitialIssuedAgentTurnInsideTransaction,
  lg3SendTransferChunk,
  lg3Snapshot,
  lg3StoredRegenerateTurnResult,
  lg3StreamBoundary,
  lg3SuspendAccountingCapSiblingsInsideTransaction,
  lg3SweepBundleStages,
  lg3ThreadsAt,
  lg3TransferDomain,
  lg3TransferStreamBoundary,
  lg3UsageAccountingSequence,
  lg3ValidateArtifactLimits,
  lg3ValidateAutonomyLeaseAuthority,
  lg3ValidateBudgetScopeTopology,
  lg3AdmitExecutionLeaseBudgetIssuance, lg3ExecutionLeaseBudgetValidBefore, lg3ValidateExecutionLeaseBudgetAdmissionForConsume,
  lg3ValidateMaterializedExecutionContext,
  lg3ValidateProviderUsageReconciliationInsideTransaction,
  lg3VoiceRouteAnswerContext,
  lg3VoiceRouteAskOwner,
  lg3VoiceStorageLimits,
  lg3WireAskOwner,
  lg3WithBundleExportSnapshot,
  lg3WorkStorageLimits,
  lg3WriteMemoryEntryIdempotencyResult,
} from "./durable-ledger-ops2.ts";
import type {
  AccountingCapSiblingSuspension,
  AskStorageLimits,
  AutonomyGenerationTeardownReceipt,
  AutonomyGenerationTeardownRequest,
  AutonomySessionPage,
  AutonomySessionPageQuery,
  AutonomySessionSnapshot,
  BudgetAdmissionRuntimePlan,
  BudgetAdmissionRuntimePolicy,
  BudgetAuthorizedView,
  BudgetBlockedDispatchIdentity,
  BudgetConsumedLeaseSupersession,
  BudgetConsumedLeaseSupersessionControl,
  BudgetPage,
  BudgetPageQuery,
  BudgetPreconsumeGenerationTeardown,
  BudgetPreconsumeGenerationTeardownReceipt,
  BudgetPreconsumeGenerationTeardownRequest,
  BudgetStorageLimits,
  BudgetUpdateOptions,
  CreateDurableSpace,
  DurableAgentSessionAttentionSource,
  DurableAgentTurnAskAcknowledgement,
  DurableAgentTurnAskAnswerActor,
  DurableAgentTurnAskAnswerClaim,
  DurableAgentTurnAskBinding,
  DurableAgentTurnAskPreparedResolution,
  DurableAgentTurnAskRaiseInput,
  DurableAgentTurnAskResolutionCandidate,
  DurableAgentTurnAskResolutionSource,
  DurableAgentTurnAskSessionLossCandidate,
  DurableAgentTurnAskSessionLossResult,
  DurableAgentTurnExecution,
  DurableAnnotationUpdateResult,
  DurableArtifactDownload,
  DurableArtifactEvictionResult,
  DurableArtifactLimits,
  DurableArtifactProjection,
  DurableArtifactQuery,
  DurableArtifactRecord,
  DurableArtifactUpload,
  DurableAskPageQuery,
  DurableAttentionChangeListener,
  DurableAuthorityExpiryDeadline,
  DurableAutonomyApprovalPolicy,
  DurableAutonomyAskAnswerResult,
  DurableAutonomySessionEndResult,
  DurableBlockedDispatchCancellationResult,
  DurableBoardCommitListener,
  DurableBudgetAskAnswerResult,
  DurableBundleExportDownload,
  DurableBundleExportSnapshot,
  DurableBundleImportCommitPreflight,
  DurableBundleImportLimits,
  DurableBundleImportResult,
  DurableBundleImportUpload,
  DurableConversationProjection,
  DurableEligibleManualWorkAttemptOutcome,
  DurableGrantAskAnswerPreparation,
  DurableGrantAskAnswerResult,
  DurableGrantAuditCommitListener,
  DurableGrantCreationOutcome,
  DurableGrantEvaluatorAuthority,
  DurableGrantExpiryResult,
  DurableGrantMutationResult,
  DurableGrantPromptChoice,
  DurableGrantPromptPolicy,
  DurableGrantRevocationResult,
  DurableIdempotencyKey,
  DurableInitialWorkAttemptResult,
  DurableLedgerAppend,
  DurableLedgerCommitListener,
  DurableMemoryCommitListener,
  DurableMemoryProjection,
  DurableMemoryQuery,
  DurablePrincipalAuthorizationSnapshot,
  DurableQueuedTurnCancellationResult,
  DurableReadCursorUpdateResult,
  DurableScheduledWorkEligibility,
  DurableScheduledWorkEvaluationResult,
  DurableSpaceSnapshot,
  DurableSpaceUpdateResult,
  DurableStreamBoundary,
  DurableThreadUpdateResult,
  DurableTransferDomainKind,
  DurableWireAskActor,
  DurableWireAskDeadline,
  DurableWireAskMutationResult,
  DurableWireAskOwner,
  DurableWorkActor,
  DurableWorkAttemptPage,
  DurableWorkAttemptPageQuery,
  DurableWorkDispatchAllocation,
  DurableWorkDispatchBindingResult,
  DurableWorkExecutionIdentity,
  DurableWorkItemControlResult,
  DurableWorkItemCreationResult,
  DurableWorkItemPage,
  DurableWorkItemPageQuery,
  DurableWorkItemUpdateResult,
  DurableWorkSnapshotPage,
  DurableWorkSnapshotPageQuery,
  ExecutionLeaseInterruptionOptions,
  ExecutionLeaseInterruptionResult,
  ExecutionLeaseUsageSettlementBinding,
  ExecutionLeaseWorkerGenerationSeal,
  GrantAuditPage,
  GrantAuditPageQuery,
  GrantExpiryGenerationTeardownReceipt,
  GrantExpiryGenerationTeardownRequest,
  GrantGenerationTeardownReceipt,
  GrantGenerationTeardownRequest,
  GrantPage,
  GrantPageQuery,
  IdempotentArtifactArchiveResult,
  IdempotentArtifactCreationResult,
  IdempotentBeginPttResult,
  IdempotentCommitPttResult,
  IdempotentDispatchCreationResult,
  IdempotentMemoryArchiveResult,
  IdempotentMemoryWriteResult,
  IdempotentSpaceCreationResult,
  IdempotentSpaceDeletionResult,
  IdempotentThreadCreationResult,
  IdempotentTransferCommitResult,
  IdempotentTransferResult,
  IdempotentTurnRegenerationResult,
  RecoverySuccessorCancellationResult,
  RecoverySuccessorPendingGenerationTeardown,
  RetiredAgentTurnAskCommit,
  SQLiteBlob,
  UsageAttributionPage,
  UsageAttributionPageQuery,
  UsageAttributionReadQuery,
  VoiceRouteAnswerContext,
  VoiceStorageLimits,
  WorkStorageLimits,
} from "./durable-ledger-types.ts";

export { grantPromptPolicyRevisionSha256 } from "./durable-space-ledger-support.ts";
export type { DurableIntelligenceTurnCompletion, DurableIntelligenceTurnStart } from "./durable-intelligence-turn.ts";

void [
  boardArchiveEndFrameByteLength, canonicalGrantPromptPolicy,
  canonicalGrantPromptPolicyBytes, validateAskStorageLimits,
  validateBudgetStorageLimits, validateParticipant, validateVoiceStorageLimits,
  validateWorkStorageLimits, DurableBoardEventFrameCapacityError,
  DurableWorkResponseFrameCapacityError, DurableBudgetCapacityError,
  validateAgentSessionAttentionStatesInsideTransaction,
  validateDispatchAggregateAccountingInsideTransaction,
  validateStoredBudgetMirrors, validatePendingAskInventoryHistoryInsideTransaction,
  validateAskQueryProjectionInsideTransaction, validateAskTemporalMembershipsInsideTransaction,
  validateVoiceRouteAskOwnersInsideTransaction,
  validateBudgetRevisionProjectionInsideTransaction,
  validateBudgetSnapshotSequencesInsideTransaction,
  validateBudgetThresholdMarkersInsideTransaction,
  validateBudgetBindingLifecycleInsideTransaction,
  validateAutonomyLeaseAuthorityProjectionInsideTransaction, migrate,
  pinGrantPromptPolicy, validateAskBudgetOverrideStateInsideTransaction,
  validateWorkStartEligibilityInsideTransaction,
  validateBudgetPreconsumeGenerationTeardownsInsideTransaction,
  reconcileRequiredParticipantsInsideTransaction,
  validatePendingAskHostInventoryHistoryInsideTransaction,
  validateWorkStartDenialsInsideTransaction,
  validateExecutionLeaseGrantProjectionInsideTransaction,
  validatePendingAskCapacityInsideTransaction,
  validateGrantPromptSubstrateInsideTransaction, pinGrantEvaluatorAuthority,
];

export {
  DurableLedgerInvariantError,
  DurableBoardEventFrameCapacityError,
  DurableGrantAuditEventFrameCapacityError,
  DurableGrantAuditSnapshotUnavailableError,
  DurableWorkResponseFrameCapacityError,
  DurableAskAlreadyResolvedError,
  DurableBudgetAskExceededError, DurableBudgetRolloverExceededError,
  AgentTurnExecutionLeaseRaceError,
  BlockedDispatchCancellationRaceError,
  DurableBudgetConsumedControlUnavailableError,
  DurableContentEvictedError,
  DurableArtifactQuotaError,
  DurableWorkCapacityError,
  DurableBudgetCapacityError,
  DurableAskCapacityError,
  DurableTransferIntegrityError,
  DurableBundleSpaceCollisionError,
} from "./durable-space-ledger-errors.ts";

export type {
  AccountingCapSiblingSuspension,
  AskStorageLimits,
  AutonomyApprovalPolicyDecision,
  AutonomyApprovalPolicyInput,
  AutonomyGenerationTeardownReceipt,
  AutonomyGenerationTeardownRequest,
  AutonomySessionOrderKey,
  AutonomySessionPage,
  AutonomySessionPageQuery,
  AutonomySessionSnapshot,
  BudgetAdmissionRuntimePlan,
  BudgetAdmissionRuntimePolicy,
  BudgetAuthorizedView,
  BudgetBlockedDispatchIdentity,
  BudgetConsumedLeaseSupersession,
  BudgetConsumedLeaseSupersessionControl,
  BudgetOrderKey,
  BudgetPage,
  BudgetPageQuery,
  BudgetPreconsumeGenerationTeardown,
  BudgetPreconsumeGenerationTeardownReceipt,
  BudgetPreconsumeGenerationTeardownRequest,
  BudgetStorageLimits,
  BudgetUpdateOptions,
  CreateDurableSpace,
  DurableAgentSessionAttentionSource,
  DurableAgentTurnAskAcknowledgement,
  DurableAgentTurnAskAnswerActor,
  DurableAgentTurnAskAnswerClaim,
  DurableAgentTurnAskBinding,
  DurableAgentTurnAskPreparedResolution,
  DurableAgentTurnAskRaiseInput,
  DurableAgentTurnAskResolutionCandidate,
  DurableAgentTurnAskResolutionSource,
  DurableAgentTurnAskSessionLossCandidate,
  DurableAgentTurnAskSessionLossResult,
  DurableAgentTurnExecution,
  DurableAnnotationUpdateResult,
  DurableArtifactDownload,
  DurableArtifactEvictionResult,
  DurableArtifactLimits,
  DurableArtifactProjection,
  DurableArtifactQuery,
  DurableArtifactRecord,
  DurableArtifactUpload,
  DurableAskPageQuery,
  DurableAttentionChangeListener,
  DurableAuthorityExpiryDeadline,
  DurableAutonomyApprovalPolicy,
  DurableAutonomyAskAnswerResult,
  DurableAutonomySessionEndResult,
  DurableBlockedDispatchCancellationResult,
  DurableBoardCommit,
  DurableBoardCommitListener,
  DurableBudgetAskAnswerResult,
  DurableBundleExportDownload,
  DurableBundleExportSnapshot,
  DurableBundleImportCommitContext,
  DurableBundleImportCommitPreflight,
  DurableBundleImportLimits,
  DurableBundleImportResult,
  DurableBundleImportUpload,
  DurableConversationProjection,
  DurableEligibleManualWorkAttemptOutcome,
  DurableGrantAskAnswerPreparation,
  DurableGrantAskAnswerResult,
  DurableGrantAuditCommit,
  DurableGrantAuditCommitListener,
  DurableGrantCreationOutcome,
  DurableGrantEvaluatorAuthority,
  DurableGrantExpiryResult,
  DurableGrantMutationResult,
  DurableGrantPromptCapabilityPolicy,
  DurableGrantPromptChoice,
  DurableGrantPromptPolicy,
  DurableGrantRevocationResult,
  DurableIdempotencyKey,
  DurableInitialWorkAttemptResult,
  DurableLedgerAppend,
  DurableLedgerCommit,
  DurableLedgerCommitListener,
  DurableMemoryCommit,
  DurableMemoryCommitListener,
  DurableMemoryProjection,
  DurableMemoryQuery,
  DurablePrincipalAuthorizationSnapshot,
  DurableQueuedTurnCancellationResult,
  DurableReadCursorUpdateResult,
  DurableScheduledWorkEligibility,
  DurableScheduledWorkEvaluationResult,
  DurableSpaceSnapshot,
  DurableSpaceUpdateResult,
  DurableStreamBoundary,
  DurableThreadUpdateResult,
  DurableTransferDomainKind,
  DurableWireAskActor,
  DurableWireAskDeadline,
  DurableWireAskMutationResult,
  DurableWireAskOwner,
  DurableWorkActor,
  DurableWorkAttemptPage,
  DurableWorkAttemptPageQuery,
  DurableWorkDispatchAllocation,
  DurableWorkDispatchAuthorityPolicy,
  DurableWorkDispatchBindingResult,
  DurableWorkExecutionIdentity,
  DurableWorkItemControlInput,
  DurableWorkItemControlResult,
  DurableWorkItemCreationResult,
  DurableWorkItemPage,
  DurableWorkItemPageQuery,
  DurableWorkItemUpdateResult,
  DurableWorkSnapshotOrderKey,
  DurableWorkSnapshotPage,
  DurableWorkSnapshotPageQuery,
  DurableWorkSnapshotRowCase,
  ExecutionLeaseInterruptionOptions,
  ExecutionLeaseInterruptionResult,
  ExecutionLeaseUsageSettlementBinding,
  ExecutionLeaseWorkerGenerationSeal,
  GrantAuditPage,
  GrantAuditPageQuery,
  GrantExpiryGenerationTeardownReceipt,
  GrantExpiryGenerationTeardownRequest,
  GrantGenerationTeardownReceipt,
  GrantGenerationTeardownRequest,
  GrantOrderKey,
  GrantPage,
  GrantPageQuery,
  HistoricalAsk,
  HistoricalDispatch,
  HistoricalTurnView,
  IdempotentArtifactArchiveResult,
  IdempotentArtifactCreationResult,
  IdempotentBeginPttResult,
  IdempotentCommitPttResult,
  IdempotentDispatchCreationResult,
  IdempotentMemoryArchiveResult,
  IdempotentMemoryWriteResult,
  IdempotentSpaceCreationResult,
  IdempotentSpaceDeletionResult,
  IdempotentThreadCreationResult,
  IdempotentTransferCommitResult,
  IdempotentTransferResult,
  IdempotentTurnRegenerationResult,
  RecoverySuccessorCancellationResult,
  RecoverySuccessorPendingGenerationTeardown,
  RetiredAgentTurnAskCommit,
  SQLiteBlob,
  UsageAttributionOrderKey,
  UsageAttributionPage,
  UsageAttributionPageQuery,
  UsageAttributionReadQuery,
  VoiceRouteAnswerContext,
  VoiceStorageLimits,
  WorkStorageLimits,
} from "./durable-ledger-types.ts";
