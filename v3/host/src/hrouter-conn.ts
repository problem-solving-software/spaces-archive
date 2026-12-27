/**
 * Re-export barrel: hrouter-conn.ts split by domain.
 * Every declaration is re-exported so consumer imports are unchanged.
 */

export {
  hcxAttachTerminationSink,
  hcxAuthorize,
  hcxAuthorizeActor,
  hcxCancelPtt,
  hcxCapabilityLimit,
  hcxGetHealth,
  hcxGetSecurityProfile,
  hcxHandshakeExpired,
  hcxHasCapability,
  hcxHasStreamCapability,
  hcxOpenConversationSnapshot,
  hcxPageSize,
  hcxReportPresence,
  hcxRequiredBridgeService,
  hcxSendChunk,
  hcxServerHello,
  hcxSetAnnotation,
  hcxSetReadCursor,
  hcxStreamCapability,
  hcxValidateContentParts,
  type hcxCtx,
} from "./hrouter-connx-group0.ts";
export {
  hcxArchiveBudget,
  hcxAttentionEnvelope,
  hcxAttentionLimits,
  hcxBudgetPageSize,
  hcxCreateBudget,
  hcxGetBudget,
  hcxPreflightBudget,
  hcxUpdateBudget,
} from "./hrouter-connx-group1.ts";
export {
  hcxArchiveMemoryEntry,
  hcxGetMemoryEntry,
  hcxRevokeAutonomySession,
  hcxWriteMemoryEntry,
} from "./hrouter-connx-group2.ts";
export { hcxGetAutonomySession } from "./host-router-autonomy-read.ts";
export {
  hcxAskMutationActor,
  hcxCancelAsk,
  hcxCapabilityGranted,
  hcxCreateSpace,
  hcxDeleteSpace,
  hcxGetAsk,
  hcxGetSpace,
  hcxRaiseAsk,
  hcxUpdateSpace,
} from "./hrouter-connx-group3.ts";
export {
  hcxCreateGrant,
  hcxGetGrant,
  hcxRevokeGrant,
} from "./host-router-grant-mutations.ts";
export {
  hcxCancelDispatch,
  hcxCancelTurn,
  hcxCreateThread,
  hcxGetDispatch,
  hcxGetThread,
  hcxGetTurn,
  hcxGetVoiceCall,
  hcxUpdateThread,
  hcxVoiceAnchorError,
  hcxVoiceRouteFailure,
  hcxVoiceRouteShapeError,
  hcxWithVoiceFailure,
} from "./hrouter-connx-group4.ts";
export {
  hcxAbortTransfer,
  hcxAcceptBinaryTransferChunk,
  hcxArchiveArtifact,
  hcxControlWorkItem,
  hcxCreateArtifact,
  hcxGetArtifact,
  hcxGetTransfer,
  hcxGetUsageAttribution,
  hcxGetUsageTotals,
  hcxGetWorkAttempt,
  hcxGetWorkItem,
  hcxRequiredWorkService,
  hcxUsageAllowedSpaceUids,
  hcxUsagePageSize,
} from "./hrouter-connx-group5.ts";

export {
  clone,
  create,
  equals,
  toBinary,
} from "@bufbuild/protobuf";
export {
  type MessageShape,
} from "@bufbuild/protobuf";
export {
  anyPack,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
export {
  type ReadCursor,
  type Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  CreateThreadResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
export {
  VoiceRouteSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
export {
  AnnotationKind,
  AskState,
  AutonomyState,
  ContentPartSchema,
  DispatchStatus,
  GrantDenialSchema,
  GrantLevel,
  ReadCursorSchema,
  ThreadSchema,
  ThreadStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  CreateGrantRequestSchema,
  CreateGrantResponseSchema,
  RevokeGrantRequestSchema,
  RevokeGrantResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
export {
  CancelAskRequestSchema,
  CancelAskResponseSchema,
  RaiseAskRequestSchema,
  RaiseAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
export {
  RevokeAutonomySessionRequestSchema,
  RevokeAutonomySessionResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
export {
  type EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
export {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
export {
  type Error as ProtocolError,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
export {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
export {
  ParticipantKind,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
export {
  ArtifactKind,
  ArtifactSchema,
  MemoryEntryKind,
  MemoryEntrySchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
export {
  ArchiveArtifactResponseSchema,
  ArchiveMemoryEntryResponseSchema,
  CreateArtifactResponseSchema,
  WriteMemoryEntryResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
export {
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
export {
  UpdateBudgetRequestSchema,
  UpdateBudgetResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
export {
  type UsageQueryScope,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
export {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
export {
  compareUtf8,
  timestamp,
} from "./durable-space-ledger-support.ts";
export {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
export {
  compareRecentResults,
} from "./attention-recent-results.ts";
export {
  BridgeRpcService,
} from "./bridge-rpc-service.ts";
export {
  BridgeTransitionError,
} from "./bridge-service-contracts.ts";
export {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
export {
  askMutationFailure,
} from "./host-router-helpers-ask.ts";
export {
  autonomySessionRevocationFailure,
} from "./host-router-helpers-autonomy.ts";
export {
  budgetFailure,
  budgetGrantScope,
} from "./host-router-helpers-budget.ts";
export {
  createGrantFailure,
  grantRevocationFailure,
} from "./host-router-helpers-grant.ts";
export {
  canonicalWriteMemoryEntryRequestBytes,
  memoryFailure,
} from "./host-router-helpers-memory.ts";
export {
  principalReadFailure,
} from "./host-router-helpers-principal.ts";
export {
  validateUsageQuery,
} from "./host-router-helpers-usage.ts";
export {
  agentPresenceRank,
  agentPresenceState,
  artifactFailure,
  attentionEventThreadUid,
  attentionThreadKey,
  boundedUint32,
  capabilityKey,
  compareTimestamp,
  compareTimestampDescending,
  deriveHostHealthSnapshot,
  encodeCursor,
  invalidPayload,
  lifecycleFailure,
  notFound,
  protocolError,
  requireUid,
  routedError,
  routedPayload,
  terminalTurnStatus,
  transferFailure,
  unpackRequest,
} from "./hrh-misc-group1.ts";
export {
  CORE_ARTIFACTS,
  CORE_ASKS,
  CORE_ATTENTION,
  CORE_ATTENTION_VERSION,
  CORE_BUDGETS,
  CORE_GRANTS,
  CORE_MEMORY,
  CORE_TRANSFER,
  CORE_TRANSFER_VERSION,
  HostAttentionCoordinator,
  PROFILE_USAGE,
  PROFILE_VOICE,
  PROFILE_WORK,
} from "./hrouter-group1.ts";
export {
  type GrantRequest,
  type HostAskMutationActor,
} from "./hrouter-group1.ts";
export {
  type AuthenticatedSession,
  type DerivedHostHealthSnapshot,
  type HostConnectionState,
  type HostRouterConfiguration,
  type RoutedRequest,
} from "./hrouter-misc.ts";
export {
  CORE_CONVERSATION,
  CORE_CONVERSATION_VERSION,
  HostExecutionCancellationUnavailableError,
  METHODS,
} from "./hrouter-misc.ts";
export {
  protoJsonResponseFrameByteLength,
} from "./proto-json-frame-codec.ts";
export {
  WorkRpcService,
} from "./work-service.ts";
export {
  validTimestamp,
  validUid,
  validUnicodeScalars,
  workFailure,
} from "./y-hrh-misc-group0-group0.ts";
export {
  type DescMessage,
} from "@bufbuild/protobuf";
export {
  type ContentPart,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  AutonomyMode,
  GrantDecision as GrantDecisionValue,
  GrantLevel as GrantLevelValue,
  GrantScopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  GetAskRequestSchema,
  GetAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
export {
  collectRecentResults,
} from "./attention-recent-results.ts";
export {
  GetAutonomySessionRequestSchema,
  GetAutonomySessionResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
export {
  GetGrantRequestSchema,
  GetGrantResponseSchema,
  GetSecurityProfileRequestSchema,
  GetSecurityProfileResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
export {
  GetPrincipalRequestSchema,
  GetPrincipalResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/principal_service_pb.ts";
export {
  CancelDispatchRequestSchema,
  CancelDispatchResponseSchema,
  CancelTurnRequestSchema,
  CancelTurnResponseSchema,
  CreateThreadRequestSchema,
  GetDispatchRequestSchema,
  GetDispatchResponseSchema,
  GetThreadRequestSchema,
  GetThreadResponseSchema,
  GetTurnRequestSchema,
  GetTurnResponseSchema,
  OpenConversationSnapshotRequestSchema,
  OpenConversationSnapshotResponseSchema,
  SetAnnotationRequestSchema,
  SetAnnotationResponseSchema,
  SetReadCursorRequestSchema,
  SetReadCursorResponseSchema,
  UpdateThreadRequestSchema,
  UpdateThreadResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
export {
  CancelPttRequestSchema,
  CancelPttResponseSchema,
  GetVoiceCallRequestSchema,
  GetVoiceCallResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
export {
  VoiceFailureReason,
  VoiceFailureSchema,
  VoiceRouteKind,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
export {
  ReportPresenceRequestSchema,
  ReportPresenceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/attention_service_pb.ts";
export {
  GetHealthRequestSchema,
  GetHealthResponseSchema,
  SubsystemHealthSchema,
} from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
export {
  GetWorkAttemptRequestSchema,
  GetWorkAttemptResponseSchema,
  GetWorkItemRequestSchema,
  GetWorkItemResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
export {
  ArchiveBudgetRequestSchema,
  ArchiveBudgetResponseSchema,
  CreateBudgetRequestSchema,
  CreateBudgetResponseSchema,
  GetBudgetRequestSchema,
  GetBudgetResponseSchema,
  GetUsageAttributionRequestSchema,
  GetUsageAttributionResponseSchema,
  GetUsageTotalsRequestSchema,
  GetUsageTotalsResponseSchema,
  PreflightBudgetRequestSchema,
  PreflightBudgetResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
export {
  AgentPresenceSchema,
  AgentPresenceState,
  AgentSessionActivitySchema,
  AttentionProjectionSchema,
  AttentionSnapshotSchema,
  HumanAttention,
  HumanPresenceSchema,
  PendingAskRefSchema,
  ThreadAttentionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
export {
  CreateSpaceRequestSchema,
  DeleteSpaceRequestSchema,
  DeleteSpaceResponseSchema,
  GetSpaceRequestSchema,
  GetSpaceResponseSchema,
  UpdateSpaceRequestSchema,
  UpdateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
export {
  AbortTransferRequestSchema,
  AbortTransferResponseSchema,
  ArchiveArtifactRequestSchema,
  ArchiveMemoryEntryRequestSchema,
  CreateArtifactRequestSchema,
  GetArtifactRequestSchema,
  GetArtifactResponseSchema,
  GetMemoryEntryRequestSchema,
  GetMemoryEntryResponseSchema,
  GetTransferRequestSchema,
  GetTransferResponseSchema,
  SendChunkRequestSchema,
  SendChunkResponseSchema,
  WriteMemoryEntryRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
export {
  type Request,
  type ServerHello,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  ServerHelloSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
export {
  StreamCapabilitySchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
export {
  type StreamCapability,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
export {
  type StreamRef,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
export {
  StreamRefSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
