import { hcxCreateDispatch } from "./host-router-create-dispatch.ts";
import { hcxRegenerateTurn } from "./host-router-regenerate-turn.ts";
import { assertHarnessPermissionOffer } from "./harness-permission-router-runtime.ts";
import {
  clone,
  create,
  equals,
  toBinary,
} from "@bufbuild/protobuf";
import type {
  DescMessage,
  MessageShape,
} from "@bufbuild/protobuf";
import {
  anyPack,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import type {
  ContentPart,
  GrantLevel,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnnotationKind,
  AskKind,
  AskSchema,
  AskState,
  ContentPartSchema,
  DispatchCreatedSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchTargetSchema,
  GrantLevel as GrantLevelValue,
  ReadCursorSchema,
  SpaceLedgerEventSchema,
  ThreadSchema,
  ThreadStatus,
  TextPartSchema,
  TurnSchema,
  TurnStatus,
  GrantDenialSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
  ListAsksRequestSchema,
  ListAsksResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  GetSecurityProfileResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import type {
  AnswerAskRequest,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  CreateDispatchResponseSchema,
  ListAnnotationsRequestSchema,
  ListAnnotationsResponseSchema,
  ListDispatchesRequestSchema,
  ListDispatchesResponseSchema,
  ListReadCursorsRequestSchema,
  ListReadCursorsResponseSchema,
  ListThreadsRequestSchema,
  ListThreadsResponseSchema,
  ListTurnsRequest_ListOrder,
  ListTurnsRequestSchema,
  ListTurnsResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  BeginPttRequestSchema,
  BeginPttResponseSchema,
  CommitPttRequestSchema,
  CommitPttResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import {
  VoiceCallSchema,
  VoiceCallState,
  VoiceCaptureProvenanceSchema,
  VoiceFailureReason,
  VoiceLimitsSchema,
  VoiceRouteKind,
  VoiceRouteSchema,
  VoiceSourceSurface,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import {
  CancelWorkItemRequestSchema,
  CancelWorkItemResponseSchema,
  CreateWorkItemRequestSchema,
  CreateWorkItemResponseSchema,
  CreateBridgeRequestSchema,
  CreateBridgeResponseSchema,
  DeleteBridgeRequestSchema,
  DeleteBridgeResponseSchema,
  GetBridgeRequestSchema,
  GetBridgeResponseSchema,
  ListBridgesRequestSchema,
  ListBridgesResponseSchema,
  ListWorkAttemptsRequestSchema,
  ListWorkAttemptsResponseSchema,
  ListWorkItemsRequestSchema,
  ListWorkItemsResponseSchema,
  ListWorkSnapshotRequestSchema,
  ListWorkSnapshotResponseSchema,
  PauseBridgeRequestSchema,
  PauseBridgeResponseSchema,
  PauseWorkItemRequestSchema,
  PauseWorkItemResponseSchema,
  ResumeBridgeRequestSchema,
  ResumeBridgeResponseSchema,
  ResumeWorkItemRequestSchema,
  ResumeWorkItemResponseSchema,
  StartWorkItemRequestSchema,
  StartWorkItemResponseSchema,
  UpdateBridgeRequestSchema,
  UpdateBridgeResponseSchema,
  UpdateWorkItemRequestSchema,
  UpdateWorkItemResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  ListBudgetsRequestSchema,
  ListBudgetsResponseSchema,
  ListUsageAttributionsRequestSchema,
  ListUsageAttributionsResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import type {
  UsageQueryScope,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  BudgetState,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  HumanAttention,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import type {
  Error as ProtocolError,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type { HostRouterConfiguration } from "./host-router-configuration.ts";
export type { HostRouterConfiguration } from "./host-router-configuration.ts";

import type {
  Participant,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  ListParticipantsRequestSchema,
  ListParticipantsResponseSchema,
  ListSpacesRequestSchema,
  ListSpacesResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  ArtifactKind,
  ArtifactSchema,
  MemoryEntryKind,
  MemoryEntrySchema,
  StoreStatusSchema,
  TransferDirection,
  TransferSchema,
  TransferState,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  BeginArtifactDownloadRequestSchema,
  BeginArtifactDownloadResponseSchema,
  BeginArtifactUploadRequestSchema,
  BeginArtifactUploadResponseSchema,
  CommitTransferRequestSchema,
  CommitTransferResponseSchema,
  GetStoreStatusRequestSchema,
  GetStoreStatusResponseSchema,
  ListArtifactsRequestSchema,
  ListArtifactsResponseSchema,
  QueryMemoryRequestSchema,
  QueryMemoryResponseSchema,
  ExportSpaceRequestSchema,
  ExportSpaceResponseSchema,
  ImportSpaceRequestSchema,
  ImportSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
import type {
  Capability,
  ClientHello,
  Principal,
  PublicSigningKey,
  Request,
  Response,
  ServerHello,
  Welcome,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  CapabilitySchema,
  PrincipalSchema,
  PublicSigningKeySchema,
  ServerHelloSchema,
  SessionAuthTranscriptSchema,
  WelcomeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  StreamDeliveryClass,
  StreamKind,
  StreamRetentionMode,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import type {
  StreamCapability,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import type {
  StreamRef,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  StreamRefSchema,
  SubscribeAck_StreamAckSchema,
  SubscribeRequestSchema,
  SubscribeResponseSchema,
  UnsubscribeRequestSchema,
  UnsubscribeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  publicSigningKeyFingerprint,
  verifySessionAuthTranscript,
} from "../../sdk/ts/src/session-auth.ts";
import {
  DurableLedgerInvariantError,
  MAXIMUM_WORKER_BODY_BYTES,
} from "./durable-space-ledger.ts";
import {
  HostWorkerExecutionCoordinator,
  HostWorkerExecutionError,
} from "./host-worker-execution-coordinator.ts";
import {
  HostWorkerTurnCancellationController,
} from "./host-worker-turn-cancellation.ts";
import {
  DurablePrincipalAuthorizationCoordinator,
} from "./principal-authorization-coordinator.ts";
import {
  DurableWireAskController,
} from "./durable-wire-ask-controller.ts";
import {
  HARNESS_METHODS,
} from "./harness-service-runtime.ts";
import {
  assertHarnessServiceOffer,
  routeHarnessAsync,
  routeHarnessSynchronous,
} from "./harness-router-delegate.ts";
import {
  capabilityDenialForHostMethod,
} from "./host-router-capability-delegate.ts";
import type {
  AutonomyApprovalVerificationRequest,
  VerifiedAutonomyApprovalReceipt,
} from "./autonomy-approval.ts";

import {
  BundleCoordinatorError,
  HostBundleCoordinator,
} from "./host-bundle-coordinator.ts";
import {
  BridgeRpcService,
} from "./bridge-service.ts";
import {
  WorkRpcService,
} from "./work-service.ts";
import {
  protoJsonSuccessResponseFrameByteLength,
} from "./proto-json-frame-codec.ts";
import {
  MAXIMUM_PRINCIPAL_PAGE_CURSOR_TOKEN,
} from "./principal-page-cursor.ts";
import {
  canonicalBeginPttRequestBytes,
  canonicalCommitPttRequestBytes,
  canonicalVoiceRouteConfirmation,
  voiceCaptureIdempotencyKey,
  voiceTranscriptIsEmpty,
} from "../../shared/ts/voice-identity.ts";
import {
  AnnotationPageCursor,
  DispatchPageCursor,
  TurnPageCursor,
  annotationCursorKey,
  artifactFailure,
  askFailure,
  askMutationFailure,
  askOrderKey,
  askSequenceMapBytes,
  bridgeFailure,
  budgetFailure,
  bundleFailure,
  capabilityKey,
  compareArtifactOrderToCursor,
  compareMemoryOrderToCursor,
  configuredHealthSubsystems,
  decodeAskCursor,
  decodeBudgetCursor,
  decodeCursor,
  encodeAskCursor,
  encodeBudgetCursor,
  encodeCursor,
  grantAskFailure,
  hasDuplicateCapabilityRequests,
  invalidPayload,
  memoryFailure,
  memoryQueryFilter,
  notFound,
  parseAskSequenceMap,
  protocolError,
  readCursorKey,
  requireUid,
  routedError,
  routedPayload,
  streamKey,
  timestamp,
  transferFailure,
  uniqueUtf8,
  unpackRequest,
  usageAuthorizationBinding,
  usageQueryBinding,
  validClientInfo,
  validStreamRef,
  validTimestamp,
  validUid,
  validUnicodeScalars,
  validateArtifactPolicy,
  validateServerHello,
  validateUsageQuery,
  workFailure,
} from "./host-router-support.ts";

import {
  COMPLETE_ASK_RUNTIME_TOKEN,
  CORE_ARTIFACTS,
  CORE_ASKS,
  CORE_ASKS_VERSION,
  CORE_ATTENTION,
  CORE_BUDGETS,
  CORE_BUDGETS_VERSION,
  CORE_BUNDLES,
  CORE_BUNDLES_VERSION,
  CORE_GRANTS,
  CORE_GRANTS_VERSION,
  CORE_MEMORY,
  CORE_TRANSFER,
  CORE_TRANSFER_VERSION,
  HostAttentionCoordinator,
  INCOMPLETE_ASK_RUNTIME_TEST_TOKEN,
  INCOMPLETE_GRANT_RUNTIME_TEST_TOKEN,
  PROFILE_USAGE,
  PROFILE_USAGE_VERSION,
  PROFILE_VOICE,
  PROFILE_VOICE_VERSION,
  PROFILE_WORK,
  PROFILE_WORK_VERSION,
  type GrantRequest,
  type GrantResult,
  type HostAskMutationActor,
  type TrustedPrincipalRecord,
} from "./hrouter-group1.ts";
import type {
  hcxCtx,
} from "./hrouter-conn.ts";
import { GRANT_POINT_METHODS, routeGrantPointRequest } from "./host-router-grant-dispatch.ts";
import { hcxListGrants } from "./host-router-grant-list.ts";
import { hcxGetPrincipal, hcxListPrincipals } from "./host-router-principal-read.ts";
import { hcxGetAutonomySession, hcxListAutonomySessions } from "./host-router-autonomy-read.ts";
import { hcxListGrantAudit } from "./host-router-grant-audit.ts";
import { prepareGrantAuditSubscription } from "./host-router-grant-audit-subscription.ts";
import { principalReadFailure } from "./host-router-helpers-principal.ts";
import { prepareHostRouterConnection } from "./host-router-connection-frame-limit.ts";
import {
  hcxAbortTransfer,
  hcxAcceptBinaryTransferChunk,
  hcxArchiveArtifact,
  hcxArchiveBudget,
  hcxArchiveMemoryEntry,
  hcxAskMutationActor,
  hcxAttachTerminationSink,
  hcxAttentionEnvelope,
  hcxAuthorize,
  hcxAuthorizeActor,
  hcxBudgetPageSize,
  hcxCancelAsk,
  hcxCancelDispatch,
  hcxCancelPtt,
  hcxCancelTurn,
  hcxCapabilityGranted,
  hcxControlWorkItem,
  hcxCreateArtifact,
  hcxCreateBudget,
  hcxCreateSpace,
  hcxCreateThread,
  hcxDeleteSpace,
  hcxGetArtifact,
  hcxGetAsk,
  hcxGetBudget,
  hcxGetDispatch,
  hcxGetHealth,
  hcxGetMemoryEntry,
  hcxGetSecurityProfile,
  hcxGetSpace,
  hcxGetThread,
  hcxGetTransfer,
  hcxGetTurn,
  hcxGetUsageAttribution,
  hcxGetUsageTotals,
  hcxGetVoiceCall,
  hcxGetWorkAttempt,
  hcxGetWorkItem,
  hcxHandshakeExpired,
  hcxHasCapability,
  hcxHasStreamCapability,
  hcxOpenConversationSnapshot,
  hcxPageSize,
  hcxPreflightBudget,
  hcxRaiseAsk,
  hcxReportPresence,
  hcxRequiredBridgeService,
  hcxRequiredWorkService,
  hcxRevokeAutonomySession,
  hcxSendChunk,
  hcxServerHello,
  hcxSetAnnotation,
  hcxSetReadCursor,
  hcxStreamCapability,
  hcxUpdateBudget,
  hcxUpdateSpace,
  hcxUpdateThread,
  hcxUsageAllowedSpaceUids,
  hcxUsagePageSize,
  hcxValidateContentParts,
  hcxVoiceAnchorError,
  hcxVoiceRouteFailure,
  hcxVoiceRouteShapeError,
  hcxWithVoiceFailure,
  hcxWriteMemoryEntry,
} from "./hrouter-conn.ts";

export const CORE_CONVERSATION = "core.conversation";

export const CORE_CONVERSATION_VERSION = 1;

export const CORE_HEALTH = "core.health";

export const CORE_HEALTH_VERSION = 1;

export const PROFILE_BRIDGES = "profile.bridges";

export const PROFILE_BRIDGES_VERSION = 1;

export const TRANSPORT_BINARY = "transport.binary";

export const TRANSPORT_BINARY_VERSION = 1;

export const SUBSCRIPTION_PUMP_BATCH = 64;

export const PRESENCE_GRANULARITY_MILLISECONDS = 5_000;

export const PRESENCE_STALE_MILLISECONDS = PRESENCE_GRANULARITY_MILLISECONDS * 3;

export const MAX_UINT64 = (1n << 64n) - 1n;

export { HEALTH_DIAGNOSTIC_REF, HOST_HEALTH_SUBSYSTEMS, HOST_HEALTH_DIAGNOSTICS, type HostHealthSubsystemRef, type HostHealthDiagnosticRef } from "./host-health-registry.ts";

export type { HostHealthProvider, DerivedHostHealthSnapshot } from "./host-health-provider.ts";

export const METHODS = {
  createSpace: "spaces.v1.SpaceService.CreateSpace",
  getSpace: "spaces.v1.SpaceService.GetSpace",
  listSpaces: "spaces.v1.SpaceService.ListSpaces",
  updateSpace: "spaces.v1.SpaceService.UpdateSpace",
  deleteSpace: "spaces.v1.SpaceService.DeleteSpace",
  listParticipants: "spaces.v1.SpaceService.ListParticipants",
  openConversationSnapshot:
    "spaces.v1.ConversationService.OpenConversationSnapshot",
  getThread: "spaces.v1.ConversationService.GetThread",
  createThread: "spaces.v1.ConversationService.CreateThread",
  listThreads: "spaces.v1.ConversationService.ListThreads",
  updateThread: "spaces.v1.ConversationService.UpdateThread",
  createDispatch: "spaces.v1.ConversationService.CreateDispatch",
  beginPtt: "spaces.v1.VoiceService.BeginPtt",
  commitPtt: "spaces.v1.VoiceService.CommitPtt",
  cancelPtt: "spaces.v1.VoiceService.CancelPtt",
  getVoiceCall: "spaces.v1.VoiceService.GetVoiceCall",
  regenerateTurn: "spaces.v1.ConversationService.RegenerateTurn",
  cancelTurn: "spaces.v1.ConversationService.CancelTurn",
  cancelDispatch: "spaces.v1.ConversationService.CancelDispatch",
  getTurn: "spaces.v1.ConversationService.GetTurn",
  getDispatch: "spaces.v1.ConversationService.GetDispatch",
  listTurns: "spaces.v1.ConversationService.ListTurns",
  listDispatches: "spaces.v1.ConversationService.ListDispatches",
  listAnnotations: "spaces.v1.ConversationService.ListAnnotations",
  setAnnotation: "spaces.v1.ConversationService.SetAnnotation",
  setReadCursor: "spaces.v1.ConversationService.SetReadCursor",
  listReadCursors: "spaces.v1.ConversationService.ListReadCursors",
  reportPresence: "spaces.v1.AttentionService.ReportPresence",
  writeMemoryEntry: "spaces.v1.MemoryService.WriteMemoryEntry",
  getMemoryEntry: "spaces.v1.MemoryService.GetMemoryEntry",
  queryMemory: "spaces.v1.MemoryService.QueryMemory",
  archiveMemoryEntry: "spaces.v1.MemoryService.ArchiveMemoryEntry",
  createArtifact: "spaces.v1.ArtifactService.CreateArtifact",
  getArtifact: "spaces.v1.ArtifactService.GetArtifact",
  listArtifacts: "spaces.v1.ArtifactService.ListArtifacts",
  archiveArtifact: "spaces.v1.ArtifactService.ArchiveArtifact",
  beginArtifactUpload: "spaces.v1.ArtifactService.BeginArtifactUpload",
  beginArtifactDownload: "spaces.v1.ArtifactService.BeginArtifactDownload",
  getStoreStatus: "spaces.v1.ArtifactService.GetStoreStatus",
  getTransfer: "spaces.v1.TransferService.GetTransfer",
  sendChunk: "spaces.v1.TransferService.SendChunk",
  commitTransfer: "spaces.v1.TransferService.CommitTransfer",
  abortTransfer: "spaces.v1.TransferService.AbortTransfer",
  exportSpace: "spaces.v1.BundleService.ExportSpace",
  importSpace: "spaces.v1.BundleService.ImportSpace",
  getHealth: "spaces.v1.HealthService.GetHealth",
  getBudget: "spaces.v1.BudgetService.GetBudget",
  listBudgets: "spaces.v1.BudgetService.ListBudgets",
  createBudget: "spaces.v1.BudgetService.CreateBudget",
  updateBudget: "spaces.v1.BudgetService.UpdateBudget",
  archiveBudget: "spaces.v1.BudgetService.ArchiveBudget",
  preflightBudget: "spaces.v1.BudgetService.PreflightBudget",
  raiseAsk: "spaces.v1.AskService.RaiseAsk",
  answerAsk: "spaces.v1.AskService.AnswerAsk",
  cancelAsk: "spaces.v1.AskService.CancelAsk",
  getAsk: "spaces.v1.AskService.GetAsk",
  listAsks: "spaces.v1.AskService.ListAsks",
  ...GRANT_POINT_METHODS,
  listGrants: "spaces.v1.GrantService.ListGrants",
  listGrantAudit: "spaces.v1.GrantService.ListGrantAudit",
  getSecurityProfile: "spaces.v1.GrantService.GetSecurityProfile",
  getAutonomySession: "spaces.v1.AutonomyService.GetAutonomySession",
  listAutonomySessions: "spaces.v1.AutonomyService.ListAutonomySessions",
  revokeAutonomySession:
    "spaces.v1.AutonomyService.RevokeAutonomySession",
  getPrincipal: "spaces.v1.PrincipalService.GetPrincipal",
  listPrincipals: "spaces.v1.PrincipalService.ListPrincipals",
  getUsageAttribution: "spaces.v1.UsageService.GetUsageAttribution",
  listUsageAttributions: "spaces.v1.UsageService.ListUsageAttributions",
  getUsageTotals: "spaces.v1.UsageService.GetUsageTotals",
  createWorkItem: "spaces.v1.WorkService.CreateWorkItem",
  getWorkItem: "spaces.v1.WorkService.GetWorkItem",
  listWorkItems: "spaces.v1.WorkService.ListWorkItems",
  updateWorkItem: "spaces.v1.WorkService.UpdateWorkItem",
  startWorkItem: "spaces.v1.WorkService.StartWorkItem",
  pauseWorkItem: "spaces.v1.WorkService.PauseWorkItem",
  resumeWorkItem: "spaces.v1.WorkService.ResumeWorkItem",
  cancelWorkItem: "spaces.v1.WorkService.CancelWorkItem",
  getWorkAttempt: "spaces.v1.WorkService.GetWorkAttempt",
  listWorkAttempts: "spaces.v1.WorkService.ListWorkAttempts",
  listWorkSnapshot: "spaces.v1.WorkService.ListWorkSnapshot",
  createBridge: "spaces.v1.WorkService.CreateBridge",
  getBridge: "spaces.v1.WorkService.GetBridge",
  listBridges: "spaces.v1.WorkService.ListBridges",
  updateBridge: "spaces.v1.WorkService.UpdateBridge",
  pauseBridge: "spaces.v1.WorkService.PauseBridge",
  resumeBridge: "spaces.v1.WorkService.ResumeBridge",
  deleteBridge: "spaces.v1.WorkService.DeleteBridge",
  listHarnesses: HARNESS_METHODS.list,
  probeHarness: HARNESS_METHODS.probe,
  beginHarnessAuthentication: HARNESS_METHODS.begin,
  cancelHarnessAuthentication: HARNESS_METHODS.cancel,
  subscribe: "spaces.v1.StreamControlService.Subscribe",
  unsubscribe: "spaces.v1.StreamControlService.Unsubscribe",
} as const;

export type ConnectionOrigin = "loopback" | "non-loopback";

export type HostConnectionState = "negotiating" | "ready" | "closed";

export interface TrustedClientRecord {
  readonly clientUid: string;
  readonly principalUid: string;
  readonly authenticationKey: PublicSigningKey;
  readonly approvalKey?: PublicSigningKey;
  readonly approvalKeyFingerprintSha256?: Uint8Array;
  readonly revoked: boolean;
}

export type HostTrustInvalidation =
  | {
    readonly case: "principal-key-removed";
    readonly principalUid: string;
    readonly fingerprintHex: string;
  }
  | {
    readonly case: "principal-disabled";
    readonly principalUid: string;
  }
  | {
    readonly case: "client-authentication-changed" | "client-revoked";
    readonly clientUid: string;
  };

export interface HostTrustStore {
  principalByAuthenticationFingerprint(
    fingerprintHex: string,
  ): TrustedPrincipalRecord | undefined;
  client(clientUid: string): TrustedClientRecord | undefined;
  verifyAutonomyApproval?(
    request: AutonomyApprovalVerificationRequest,
  ): VerifiedAutonomyApprovalReceipt;
  observeInvalidations?(
    listener: (invalidation: HostTrustInvalidation) => void,
  ): () => void;
}

export interface HostAuthorizationPolicy {
  grantCapability(principalUid: string, capability: Capability): boolean;
  authorize(request: GrantRequest): GrantResult;
}

export interface HostExecutionCancellationController {
  cancelTurn(
    turnUid: string,
    actorParticipantUid: string,
    signal: AbortSignal,
  ): Promise<void>;
  cancelDispatch(
    dispatchUid: string,
    turnUids: readonly string[],
    allTargetTurnUids: readonly string[] | undefined,
    actorParticipantUid: string,
    signal: AbortSignal,
  ): Promise<void>;
}

export class HostExecutionCancellationUnavailableError extends Error {
  constructor(message = "execution cancellation is temporarily unavailable") {
    super(message);
    this.name = "HostExecutionCancellationUnavailableError";
  }
}

export type HandshakeResult =
  | { readonly welcome: Welcome }
  | { readonly error: ProtocolError; readonly closeCode: 4001 | 4002 | 4003 };

export interface RoutedRequest {
  readonly response: Response;
  readonly events: readonly EventEnvelope[];
  readonly afterResponse?: () => void;
  readonly unsubscribedStreams?: readonly StreamRef[];
}

export interface AuthenticatedSession {
  readonly sessionUid: string;
  readonly principal: Principal;
  readonly participant: Participant;
  readonly capabilities: ReadonlyMap<string, Capability>;
  readonly revision: number;
  readonly authenticationFingerprintHex: string;
  readonly clientUid?: string;
}

export interface ActiveSubscription {
  readonly stream: StreamRef;
  nextSequence: bigint;
  active: boolean;
}

export interface HumanPresenceState {
  readonly participantUid: string;
  readonly clientUid: string;
  readonly focusedSpaceUid?: string;
  readonly focusedThreadUid?: string;
  readonly attention: HumanAttention;
  readonly reportedAt: Date;
  readonly lastReportAt: Date;
}

export type HostEventSink = (event: EventEnvelope) => boolean;

export class DurableHostRouter {
  readonly #configuration: HostRouterConfiguration;
  readonly #attention: HostAttentionCoordinator;

  constructor(
    configuration: HostRouterConfiguration,
    testOnlyIncompleteRuntime?: never,
  ) {
    validateServerHello(configuration.serverHello);
    validateArtifactPolicy(configuration);
    const askCapability = configuration.serverHello.capabilities.find((capability) =>
      capability.name === CORE_ASKS && capability.version === CORE_ASKS_VERSION
    );
    const offersGrants = configuration.serverHello.capabilities.some((capability) =>
      capability.name === CORE_GRANTS && capability.version === CORE_GRANTS_VERSION
    );
    if (
      askCapability !== undefined
    ) {
      const storage = configuration.repository.askStorageLimits();
      if (
        askCapability.limits.max_pending_asks_per_space !==
          BigInt(storage.maxPendingAsksPerSpace) ||
        askCapability.limits.max_pending_asks_host_wide !==
          BigInt(storage.maxPendingAsksHostWide) ||
        askCapability.limits.max_ask_page_size !==
          BigInt(storage.maxAskPageSize)
      ) {
        throw new TypeError(
          "core.asks/1 requires exact enforced Ask limits",
        );
      }
    }
    if (
      askCapability !== undefined &&
      testOnlyIncompleteRuntime !== INCOMPLETE_ASK_RUNTIME_TEST_TOKEN &&
      testOnlyIncompleteRuntime !== COMPLETE_ASK_RUNTIME_TOKEN
    ) {
      throw new TypeError("core.asks/1 requires recovered Host construction");
    }
    if (
      offersGrants &&
      configuration.repository.grantAuditEventMaxFrameBytes() !==
        configuration.serverHello.limits!.maxFrameBytes
    ) {
      throw new TypeError(
        "Grant-audit advertisement requires the repository to enforce the negotiated frame limit",
      );
    }
    if (offersGrants) {
      const grantCapability = configuration.serverHello.capabilities.find(
        (capability) =>
          capability.name === CORE_GRANTS &&
          capability.version === CORE_GRANTS_VERSION,
      )!;
      if (
        grantCapability.limits.max_grant_page_size !==
          BigInt(configuration.repository.maxGrantPageSize())
      ) {
        throw new TypeError(
          "core.grants/1 requires the exact enforced Grant page limit",
        );
      }
      let profile;
      try {
        profile = configuration.repository.grantSecurityProfile();
      } catch (error) {
        throw new TypeError(
          "core.grants/1 requires durable security profile authority",
          { cause: error },
        );
      }
      const profileResponse = create(GetSecurityProfileResponseSchema, {
        profile,
      });
      if (
        protoJsonSuccessResponseFrameByteLength(
          GetSecurityProfileResponseSchema,
          profileResponse,
        ) > configuration.serverHello.limits!.maxFrameBytes
      ) {
        throw new TypeError(
          "core.grants/1 security profile exceeds the negotiated frame limit",
        );
      }
      const principalReads = configuration.principalReadController;
      if (principalReads !== undefined) {
        if (!principalReads.coordinatesTrustStore(configuration.trustStore)) {
          throw new TypeError(
            "Principal reads require the exact configured trust store",
          );
        }
        try {
          principalReads.synchronizePrincipalReads();
          principalReads.bindPrincipalReadFrameAdmission(
            configuration.serverHello.limits!.maxFrameBytes,
            MAXIMUM_PRINCIPAL_PAGE_CURSOR_TOKEN,
          );
        } catch (error) {
          throw new TypeError(
            "Principal reads require synchronized frame-admitted authority",
            { cause: error },
          );
        }
      }
    }
    if (
      offersGrants &&
      testOnlyIncompleteRuntime !== INCOMPLETE_GRANT_RUNTIME_TEST_TOKEN
    ) {
      throw new TypeError("core.grants/1 public runtime is unavailable");
    }
    const offersBundles = configuration.serverHello.capabilities.some((capability) =>
      capability.name === CORE_BUNDLES && capability.version === CORE_BUNDLES_VERSION
    );
    const offersBoardEvents = configuration.serverHello.capabilities.some((capability) =>
      capability.streams.some((stream) => stream.kind === StreamKind.BOARD_EVENTS)
    );
    if (
      offersBoardEvents &&
      configuration.repository.boardEventMaxFrameBytes() !==
        configuration.serverHello.limits!.maxFrameBytes
    ) {
      throw new TypeError(
        "Board event advertisement requires the repository to enforce the negotiated frame limit",
      );
    }
    const workCapability = configuration.serverHello.capabilities.find(
      (capability) =>
        capability.name === PROFILE_WORK &&
        capability.version === PROFILE_WORK_VERSION,
    );
    if (workCapability !== undefined) {
      if (
        configuration.workService === undefined ||
        !configuration.workService.coordinatesRepository(
          configuration.repository,
        )
      ) {
        throw new TypeError(
          "profile.work/1 requires the durable Work runtime",
        );
      }
      const limits = configuration.repository.workStorageLimits();
      const expected = {
        max_page_size: limits.maxPageSize,
        max_work_items_per_space: limits.maxWorkItemsPerSpace,
        max_active_attempts_per_space: limits.maxActiveAttemptsPerSpace,
        max_schedules_per_space: limits.maxSchedulesPerSpace,
        max_command_timeout_ms: limits.maxCommandTimeoutMilliseconds,
        max_verification_commands: limits.maxVerificationCommands,
        max_command_result_bytes: limits.maxCommandResultBytes,
        max_missed_run_grace_ms: limits.maxMissedRunGraceMilliseconds,
      } as const;
      if (
        Object.keys(workCapability.limits).length !== Object.keys(expected).length ||
        Object.entries(expected).some(([name, value]) =>
          workCapability.limits[name] !== BigInt(value)
        ) ||
        workCapability.streams.length !== 1 ||
        workCapability.streams[0]?.kind !== StreamKind.BOARD_EVENTS ||
        workCapability.streams[0]?.deliveryClass !==
          StreamDeliveryClass.LOSSLESS ||
        workCapability.streams[0]?.retentionFloor?.mode !==
          StreamRetentionMode.COMPLETE_HISTORY
      ) {
        throw new TypeError(
          "profile.work/1 metadata does not match the durable Work runtime",
        );
      }
    }
    const voiceCapability = configuration.serverHello.capabilities.find(
      (capability) =>
        capability.name === PROFILE_VOICE &&
        capability.version === PROFILE_VOICE_VERSION,
    );
    if (voiceCapability !== undefined) {
      const limits = configuration.repository.voiceStorageLimits();
      const expected = {
        max_capture_duration_ms: limits.maxCaptureDurationMilliseconds,
        max_raw_audio_bytes: limits.maxRawAudioBytes,
        max_offline_audio_retention_ms:
          limits.maxOfflineAudioRetentionMilliseconds,
        max_final_transcript_bytes: limits.maxFinalTranscriptBytes,
        max_route_candidate_count: limits.maxRouteCandidateCount,
        max_spoken_text_scalar_count: limits.maxSpokenTextScalarCount,
        max_streamed_audio_bytes: limits.maxStreamedAudioBytes,
        max_streamed_audio_duration_ms:
          limits.maxStreamedAudioDurationMilliseconds,
      } as const;
      if (
        voiceCapability.streams.length !== 0 ||
        Object.keys(voiceCapability.limits).length !==
          Object.keys(expected).length ||
        Object.entries(expected).some(([name, value]) =>
          voiceCapability.limits[name] !== BigInt(value)
        )
      ) {
        throw new TypeError(
          "profile.voice/1 limits do not match the durable Voice runtime",
        );
      }
    }
    const offersBridges = configuration.serverHello.capabilities.some((capability) =>
      capability.name === PROFILE_BRIDGES && capability.version === PROFILE_BRIDGES_VERSION
    );
    if (offersBridges && configuration.bridgeService === undefined) {
      throw new TypeError("profile.bridges/1 requires the durable Bridge runtime");
    }
    assertHarnessServiceOffer(configuration.serverHello.capabilities, configuration.harnessService);
    assertHarnessPermissionOffer(configuration, testOnlyIncompleteRuntime === COMPLETE_ASK_RUNTIME_TOKEN);
    if (offersBridges) {
      const capability = configuration.serverHello.capabilities.find((candidate) =>
        candidate.name === PROFILE_BRIDGES && candidate.version === PROFILE_BRIDGES_VERSION
      )!;
      const limits = configuration.bridgeService!.limits();
      if (
        capability.limits.max_page_size !== BigInt(limits.maxPageSize) ||
        capability.limits.max_bridges_per_space !== BigInt(limits.maxBridgesPerSpace) ||
        capability.limits.max_bridge_filter_values !== BigInt(limits.maxFilterValues) ||
        capability.limits.max_bridge_payload_bytes !== BigInt(limits.maxPayloadBytes) ||
        capability.limits.max_command_timeout_ms !== BigInt(limits.maxCommandTimeoutMs) ||
        capability.limits.bridge_backoff_initial_ms !== BigInt(limits.backoffInitialMs) ||
        capability.limits.bridge_backoff_max_ms !== BigInt(limits.backoffMaxMs)
      ) throw new TypeError("profile.bridges/1 limits do not match the durable Bridge runtime");
    }
    const usageCapability = configuration.serverHello.capabilities.find((capability) =>
      capability.name === PROFILE_USAGE && capability.version === PROFILE_USAGE_VERSION
    );
    const budgetCapability = configuration.serverHello.capabilities.find((capability) =>
      capability.name === CORE_BUDGETS && capability.version === CORE_BUDGETS_VERSION
    );
    if (
      usageCapability !== undefined &&
      (
        usageCapability.streams.length !== 0 ||
        (usageCapability.limits.max_usage_page_size ?? 0n) <= 0n ||
        usageCapability.limits.max_usage_page_size! > 0xffff_ffffn ||
        usageCapability.limits.max_usage_report_bytes !==
          BigInt(MAXIMUM_WORKER_BODY_BYTES)
      )
    ) {
      throw new TypeError(
        "profile.usage/1 requires bounded page metadata and the enforced Worker report limit",
      );
    }
    if (budgetCapability !== undefined) {
      const limits = budgetCapability.limits;
      const storage = configuration.repository.budgetStorageLimits();
      const limitNames = Object.keys(limits).sort();
      if (
        usageCapability === undefined ||
        !configuration.repository.budgetAdmissionRuntimeAvailable() ||
        budgetCapability.streams.length !== 0 ||
        JSON.stringify(limitNames) !== JSON.stringify([
          "max_budget_page_size",
          "max_budgets_per_host",
          "max_budgets_per_space",
          "max_warning_threshold_count",
        ]) ||
        limits.max_budgets_per_host !== BigInt(storage.maxBudgetsPerHost) ||
        limits.max_budgets_per_space !== BigInt(storage.maxBudgetsPerSpace) ||
        limits.max_warning_threshold_count !==
          BigInt(storage.maxWarningThresholdCount) ||
        limits.max_budget_page_size !== BigInt(storage.maxBudgetPageSize)
      ) {
        throw new TypeError(
          "core.budgets/1 requires profile.usage/1, trusted admission policy, and exact enforced Budget limits",
        );
      }
    }
    if (
      budgetCapability !== undefined &&
      !validUid(configuration.budgetControllerParticipantUid ?? "", "prt")
    ) {
      throw new TypeError(
        "Budget admission requires a typed budget controller Participant uid",
      );
    }
    if (
      configuration.voiceRoutingControllerParticipantUid !== undefined &&
      !validUid(configuration.voiceRoutingControllerParticipantUid, "prt")
    ) {
      throw new TypeError(
        "Voice routing requires a typed Concierge controller Participant uid",
      );
    }
    if (
      configuration.voiceRoutingControllerParticipantUid !== undefined &&
      configuration.budgetControllerParticipantUid !== undefined &&
      configuration.voiceRoutingControllerParticipantUid ===
        configuration.budgetControllerParticipantUid
    ) {
      throw new TypeError(
        "Voice routing and Budget admission require independent controller Participants",
      );
    }
    if (
      budgetCapability !== undefined &&
      configuration.budgetUpdateController === undefined
    ) {
      throw new TypeError(
        "core.budgets/1 requires a consumed-live Budget update controller",
      );
    }
    if (offersBundles && configuration.bundleCoordinator === undefined) {
      throw new TypeError("core.bundles/1 requires a Host Bundle coordinator");
    }
    if (configuration.healthProvider === undefined) {
      throw new TypeError("core.health/1 requires a Host health provider");
    }
    if (configuredHealthSubsystems(configuration.healthProvider.configuredSubsystems) instanceof Error) {
      throw new TypeError("Host health provider registry is invalid");
    }
    if (configuration.cursorKey.byteLength < 32) {
      throw new TypeError("Host cursor key must contain at least 32 bytes");
    }
    this.#configuration = {
      ...configuration,
      serverHello: clone(ServerHelloSchema, configuration.serverHello),
      cursorKey: new Uint8Array(configuration.cursorKey),
    };
    this.#attention = new HostAttentionCoordinator(configuration.repository);
  }

  openConnection(origin: ConnectionOrigin, maximumFrameBytes?: number): DurableHostConnection {
    const prepared = prepareHostRouterConnection(
      this.#configuration,
      this.#configuration.challenge,
      maximumFrameBytes,
    );
    return new DurableHostConnection(
      prepared.configuration,
      this.#attention,
      origin,
      prepared.hello,
      prepared.configuration.clock?.() ?? new Date(),
    );
  }
}

export function createRecoveredHostRouter(
  configuration: HostRouterConfiguration,
): DurableHostRouter {
  const wireController = configuration.askMutationController;
  const workerCoordinator = configuration.askAnswerController;
  const principalCoordinator = configuration.grantAskAnswerController;
  const executionCancellation = configuration.executionCancellation;
  const bundleCoordinator = configuration.bundleCoordinator;
  if (
    !(wireController instanceof DurableWireAskController) ||
    !wireController.coordinatesRepository(configuration.repository) ||
    !(workerCoordinator instanceof HostWorkerExecutionCoordinator) ||
    !workerCoordinator.coordinatesRepository(configuration.repository) ||
    !workerCoordinator.supportsAgentTurnAsks() ||
    configuration.budgetUpdateController !== workerCoordinator ||
    configuration.grantExpiryController !== workerCoordinator ||
    configuration.grantRevocationController !== workerCoordinator ||
    configuration.autonomySessionRevocationController !== workerCoordinator ||
    !(principalCoordinator instanceof DurablePrincipalAuthorizationCoordinator) ||
    !principalCoordinator.coordinatesRepository(configuration.repository) ||
    !principalCoordinator.coordinatesTrustStore(configuration.trustStore) ||
    configuration.grantCreationController !== principalCoordinator ||
    configuration.principalReadController !== principalCoordinator ||
    (executionCancellation !== undefined &&
      (!(executionCancellation instanceof HostWorkerTurnCancellationController) ||
        executionCancellation.repository !== configuration.repository ||
        executionCancellation.coordinator !== workerCoordinator)) ||
    (bundleCoordinator !== undefined &&
      (!(bundleCoordinator instanceof HostBundleCoordinator) ||
        bundleCoordinator.configuration.repository !== configuration.repository))
  ) {
    throw new TypeError(
      "core.asks/1 requires repository-owned durable production owners",
    );
  }
  return new DurableHostRouter(
    configuration,
    COMPLETE_ASK_RUNTIME_TOKEN as never,
  );
}

export class DurableHostConnection {
  #ctxCache: hcxCtx | undefined;

  #ctxValue(): hcxCtx {
    if (this.#ctxCache === undefined) {
      const self = this;
      this.#ctxCache = {
        attention: this.#attention,
        configuration: this.#configuration,
        hello: this.#hello,
        openedAt: this.#openedAt,
        get session() { return self.#session; },
        set session(v) { self.#session = v; },
        get state() { return self.#state; },
        set state(v) { self.#state = v; },
        get terminationSink() { return self.#terminationSink; },
        set terminationSink(v) { self.#terminationSink = v; },
      };
    }
    return this.#ctxCache;
  }

  readonly #configuration: HostRouterConfiguration;
  readonly #attention: HostAttentionCoordinator;
  readonly #origin: ConnectionOrigin;
  readonly #hello: ServerHello;
  readonly #openedAt: Date;
  readonly #usedRequestUids = new Set<string>();
  readonly #subscriptions = new Map<string, ActiveSubscription>();
  readonly #stopCommitObservation: () => void;
  readonly #stopMemoryCommitObservation: () => void;
  readonly #stopBoardCommitObservation: () => void;
  readonly #stopGrantAuditCommitObservation: () => void;
  readonly #stopTrustObservation: () => void;
  readonly #stopAttentionObservation: () => void;
  #eventSink: HostEventSink | undefined;
  #terminationSink: ((code: 4004, reason: string) => void) | undefined;
  #pumpScheduled = false;
  #pumpTimer: ReturnType<typeof setTimeout> | undefined;
  #challengeConsumed = false;
  #state: HostConnectionState = "negotiating";
  #session: AuthenticatedSession | undefined;

  constructor(
    configuration: HostRouterConfiguration,
    attention: HostAttentionCoordinator,
    origin: ConnectionOrigin,
    hello: ServerHello,
    openedAt: Date,
  ) {
    this.#configuration = configuration;
    this.#attention = attention;
    this.#origin = origin;
    this.#hello = hello;
    this.#openedAt = openedAt;
    this.#stopCommitObservation = configuration.repository.observeCommits((commit) => {
      if (
        this.#state !== "ready" ||
        !this.#subscriptions.has(`${StreamKind.SPACE_LEDGER}:${commit.spaceUid}`)
      ) {
        return;
      }
      this.#scheduleSubscriptionPump();
    });
    this.#stopMemoryCommitObservation = configuration.repository.observeMemoryCommits(
      (commit) => {
        if (
          this.#state !== "ready" ||
          !this.#subscriptions.has(
            `${StreamKind.MEMORY_EVENTS}:${commit.spaceUid}`,
          )
        ) return;
        this.#scheduleSubscriptionPump();
      },
    );
    this.#stopBoardCommitObservation = configuration.repository.observeBoardCommits(
      (commit) => {
        if (
          this.#state !== "ready" ||
          !this.#subscriptions.has(
            `${StreamKind.BOARD_EVENTS}:${commit.spaceUid}`,
          )
        ) return;
        this.#scheduleSubscriptionPump();
      },
    );
    this.#stopGrantAuditCommitObservation =
      configuration.repository.observeGrantAuditCommits((commit) => {
        if (
          this.#state !== "ready" ||
          !this.#subscriptions.has(
            `${StreamKind.GRANT_AUDIT}:${commit.hostUid}`,
          )
        ) return;
        this.#scheduleSubscriptionPump();
      });
    this.#stopTrustObservation = configuration.trustStore.observeInvalidations?.(
      (invalidation) => this.#handleTrustInvalidation(invalidation),
    ) ?? (() => {});
    this.#stopAttentionObservation = attention.observe(() => {
      if (
        this.#state === "ready" &&
        this.#subscriptions.has(
          `${StreamKind.ATTENTION}:${this.#hello.hostUid}`,
        )
      ) this.#scheduleSubscriptionPump();
    });
  }

  get state(): HostConnectionState {
    return this.#state;
  }

  serverHello(): ServerHello {
    return hcxServerHello(this.#ctxValue());
  }

  attachEventSink(sink: HostEventSink): () => void {
    if (this.#eventSink !== undefined) {
      throw new TypeError("an event sink is already attached");
    }
    this.#eventSink = sink;
    this.#scheduleSubscriptionPump();
    return () => {
      if (this.#eventSink === sink) this.#eventSink = undefined;
    };
  }

  attachTerminationSink(sink: (code: 4004, reason: string) => void): () => void {
    return hcxAttachTerminationSink(this.#ctxValue(), sink);
  }

  streamCapability(kind: StreamKind): StreamCapability | undefined {
    return hcxStreamCapability(this.#ctxValue(), kind);
  }

  capabilityGranted(name: string, version: number): boolean {
    return hcxCapabilityGranted(this.#ctxValue(), name, version);
  }

  acceptBinaryTransferChunk(stream: StreamRef, sequence: bigint, contentType: string, payload: Uint8Array): ProtocolError | undefined {
    return hcxAcceptBinaryTransferChunk(this.#ctxValue(), stream, sequence, contentType, payload);
  }

  subscriptionNextSequence(stream: StreamRef): bigint | undefined {
    return this.#subscriptions.get(streamKey(stream))?.nextSequence;
  }

  rewindSubscription(stream: StreamRef, nextSequence: bigint): void {
    if (nextSequence < 1n) {
      throw new TypeError("subscription sequence must be positive");
    }
    const subscription = this.#subscriptions.get(streamKey(stream));
    if (subscription !== undefined) subscription.nextSequence = nextSequence;
  }

  pumpSubscriptions(): void {
    const sink = this.#eventSink;
    if (sink === undefined || this.#state !== "ready") return;
    this.#attention.presences(this.#configuration.clock?.() ?? new Date());
    let continuationNeeded = false;
    for (const [key, subscription] of this.#subscriptions) {
      if (!subscription.active) continue;
      if (subscription.stream.kind === StreamKind.ATTENTION) {
        const sequence = this.#attention.sequence();
        if (subscription.nextSequence <= sequence) {
          const event = this.#attentionEnvelope(sequence);
          if (sink(event)) subscription.nextSequence = sequence + 1n;
        }
        continue;
      }
      if (
        subscription.stream.kind !== StreamKind.SPACE_LEDGER &&
        subscription.stream.kind !== StreamKind.MEMORY_EVENTS &&
        subscription.stream.kind !== StreamKind.BOARD_EVENTS &&
        subscription.stream.kind !== StreamKind.TRANSFER &&
        subscription.stream.kind !== StreamKind.GRANT_AUDIT
      ) continue;
      let delivered = 0;
      while (delivered < SUBSCRIPTION_PUMP_BATCH) {
        const [event] = subscription.stream.kind === StreamKind.MEMORY_EVENTS
          ? this.#configuration.repository.replayAcceptedMemorySubscriptionPage(
            subscription.stream.scopeUid,
            subscription.nextSequence,
            1,
          )
          : subscription.stream.kind === StreamKind.BOARD_EVENTS
          ? this.#configuration.repository.replayAcceptedBoardSubscriptionPage(
            subscription.stream.scopeUid,
            subscription.nextSequence,
            1,
          )
          : subscription.stream.kind === StreamKind.TRANSFER
          ? this.#configuration.repository.replayTransferPage(
            subscription.stream.scopeUid,
            this.#session!.principal.principalUid,
            subscription.nextSequence,
            1,
            undefined,
            this.#configuration.clock?.() ?? new Date(),
          )
          : subscription.stream.kind === StreamKind.GRANT_AUDIT
          ? this.#configuration.repository.replayGrantAuditPage(
            subscription.stream.scopeUid,
            subscription.nextSequence,
            1,
          )
          : this.#configuration.repository.replayAcceptedSubscriptionPage(
            subscription.stream.scopeUid,
            subscription.nextSequence,
            1,
          );
        if (event === undefined || !sink(event)) break;
        subscription.nextSequence = event.seq + 1n;
        delivered += 1;
        if (event.event.case === "end") {
          this.#subscriptions.delete(key);
          break;
        }
      }
      if (delivered === SUBSCRIPTION_PUMP_BATCH) continuationNeeded = true;
    }
    if (continuationNeeded) this.#scheduleSubscriptionPump();
  }

  #attentionEnvelope(sequence: bigint): EventEnvelope {
    return hcxAttentionEnvelope(this.#ctxValue(), sequence);
  }

  close(): void {
    this.#challengeConsumed = true;
    const session = this.#session;
    this.#state = "closed";
    this.#session = undefined;
    this.#subscriptions.clear();
    if (this.#pumpTimer !== undefined) clearTimeout(this.#pumpTimer);
    this.#pumpTimer = undefined;
    this.#pumpScheduled = false;
    this.#stopCommitObservation();
    this.#stopMemoryCommitObservation();
    this.#stopBoardCommitObservation();
    this.#stopGrantAuditCommitObservation();
    this.#stopTrustObservation();
    this.#stopAttentionObservation();
    if (session?.clientUid !== undefined) {
      this.#attention.remove(session.participant.participantUid, session.clientUid);
    }
    this.#eventSink = undefined;
    this.#terminationSink = undefined;
  }

  acceptClientHello(clientHello: ClientHello): HandshakeResult {
    if (this.#state !== "negotiating" || this.#challengeConsumed) {
      return this.#rejectHandshake(
        protocolError(ErrorCode.UNAUTHENTICATED, "handshake challenge is no longer valid"),
        4003,
      );
    }

    // The first attempt consumes the challenge before every fallible validation path.
    this.#challengeConsumed = true;
    if (this.#handshakeExpired()) {
      return this.#rejectHandshake(
        protocolError(ErrorCode.UNAUTHENTICATED, "handshake deadline expired"),
        4001,
      );
    }
    if (
      clientHello.revision < this.#hello.minRevision ||
      clientHello.revision > this.#hello.maxRevision
    ) {
      return this.#rejectHandshake(
        protocolError(
          ErrorCode.UNSUPPORTED_VERSION,
          "requested protocol revision is outside the offered range",
        ),
        4002,
      );
    }
    if (!validClientInfo(clientHello)) {
      return this.#rejectHandshake(
        protocolError(ErrorCode.INVALID_ARGUMENT, "ClientInfo is invalid"),
        4003,
      );
    }
    if (hasDuplicateCapabilityRequests(clientHello)) {
      return this.#rejectHandshake(
        protocolError(ErrorCode.INVALID_ARGUMENT, "requested capabilities contain duplicates"),
        4003,
      );
    }

    const credential = clientHello.auth?.credential;
    if (credential?.case !== "keyProof") {
      return this.#rejectHandshake(
        protocolError(ErrorCode.UNAUTHENTICATED, "KeyProof is required"),
        4003,
      );
    }
    const proof = credential.value;
    const clientParts = [
      proof.clientUid !== undefined,
      proof.clientKey !== undefined,
      proof.clientSignature !== undefined,
    ].filter(Boolean).length;
    if (clientParts !== 0 && clientParts !== 3) {
      return this.#rejectHandshake(
        protocolError(ErrorCode.INVALID_ARGUMENT, "Client identity proof is partial"),
        4003,
      );
    }
    if (this.#origin === "non-loopback" && clientParts !== 3) {
      return this.#rejectHandshake(
        protocolError(ErrorCode.UNAUTHENTICATED, "Client identity proof is required"),
        4003,
      );
    }
    if (proof.principalKey === undefined) {
      return this.#rejectHandshake(
        protocolError(ErrorCode.UNAUTHENTICATED, "principal key is missing"),
        4003,
      );
    }

    const fingerprint = Buffer.from(
      publicSigningKeyFingerprint(proof.principalKey),
    ).toString("hex");
    const trusted = this.#configuration.trustStore
      .principalByAuthenticationFingerprint(fingerprint);
    if (
      trusted === undefined ||
      trusted.principal.disabledAt !== undefined ||
      !equals(
        PublicSigningKeySchema,
        trusted.authenticationKey,
        proof.principalKey,
      ) ||
      trusted.participant.principalUid !== trusted.principal.principalUid
    ) {
      return this.#rejectHandshake(
        protocolError(ErrorCode.UNAUTHENTICATED, "principal key is not trusted"),
        4003,
      );
    }

    const transcript = create(SessionAuthTranscriptSchema, {
      serverHello: this.#hello,
      clientHello,
    });
    if (!verifySessionAuthTranscript(transcript, this.#origin === "non-loopback")) {
      return this.#rejectHandshake(
        protocolError(ErrorCode.UNAUTHENTICATED, "session authentication failed"),
        4003,
      );
    }

    if (clientParts === 3) {
      const registered = this.#configuration.trustStore.client(proof.clientUid!);
      if (
        registered === undefined ||
        registered.revoked ||
        registered.principalUid !== trusted.principal.principalUid ||
        !equals(
          PublicSigningKeySchema,
          registered.authenticationKey,
          proof.clientKey!,
        )
      ) {
        return this.#rejectHandshake(
          protocolError(ErrorCode.UNAUTHENTICATED, "Client identity is not trusted"),
          4003,
        );
      }
    }

    const granted = clientHello.requestedCapabilities.flatMap((requested) => {
      const offered = this.#hello.capabilities.find((candidate) =>
        candidate.name === requested.name && candidate.version === requested.version
      );
      const nonGrantable = requested.name === CORE_HEALTH &&
        requested.version === CORE_HEALTH_VERSION;
      return offered !== undefined && (nonGrantable ||
        this.#configuration.authorization.grantCapability(
          trusted.principal.principalUid,
          offered,
        ))
        ? [clone(CapabilitySchema, offered)]
        : [];
    });
    const sessionUid = this.#configuration.uid("ses");
    requireUid(sessionUid, "ses");
    this.#session = {
      sessionUid,
      principal: clone(PrincipalSchema, trusted.principal),
      participant: clone(ParticipantSchema, trusted.participant),
      capabilities: new Map(granted.map((capability) => [
        capabilityKey(capability.name, capability.version),
        capability,
      ])),
      revision: clientHello.revision,
      authenticationFingerprintHex: fingerprint,
      ...(clientParts === 3 ? { clientUid: proof.clientUid! } : {}),
    };
    this.#state = "ready";
    return {
      welcome: create(WelcomeSchema, {
        sessionUid,
        revision: clientHello.revision,
        principal: clone(PrincipalSchema, trusted.principal),
        grantedCapabilities: granted,
        limits: this.#hello.limits,
      }),
    };
  }

  handleRequest(request: Request): RoutedRequest {
    const rejected = this.#admitRequest(request);
    if (rejected !== undefined) return rejected;
    return this.#routeAdmittedRequest(request);
  }

  dispatchRequest(
    request: Request,
    signal: AbortSignal,
  ): RoutedRequest | Promise<RoutedRequest> {
    if (([
      METHODS.probeHarness,
      METHODS.beginHarnessAuthentication,
      METHODS.cancelHarnessAuthentication,
    ] as readonly string[]).includes(request.method)) {
      const rejected = this.#admitRequest(request);
      if (rejected !== undefined) return rejected;
      return routeHarnessAsync(
        this.#configuration.harnessService!,
        this.#session!,
        request,
      );
    }
    if (
      request.method !== METHODS.getHealth &&
      request.method !== METHODS.cancelTurn &&
      request.method !== METHODS.cancelDispatch &&
      request.method !== METHODS.answerAsk
    ) {
      return this.handleRequest(request);
    }
    const rejected = this.#admitRequest(request);
    if (rejected !== undefined) return rejected;
    if (request.method === METHODS.getHealth) return hcxGetHealth(this.#ctxValue(), request);
    if (request.method === METHODS.answerAsk) {
      return this.#answerAsk(request, signal);
    }
    if (request.method === METHODS.cancelTurn) {
      return this.#cancelTurn(request, signal);
    }
    return this.#cancelDispatch(request, signal);
  }

  #admitRequest(request: Request): RoutedRequest | undefined {
    if (this.#state !== "ready" || this.#session === undefined) {
      return routedError(
        request.requestUid,
        protocolError(ErrorCode.UNAUTHENTICATED, "session is not ready"),
      );
    }
    if (!validUid(request.requestUid, "req")) {
      return routedError(
        request.requestUid,
        protocolError(ErrorCode.INVALID_ARGUMENT, "request_uid is invalid"),
      );
    }
    if (this.#usedRequestUids.has(request.requestUid)) {
      return routedError(
        request.requestUid,
        protocolError(ErrorCode.INVALID_ARGUMENT, "request_uid was already used"),
      );
    }
    this.#usedRequestUids.add(request.requestUid);

    const capabilityDenial = capabilityDenialForHostMethod(
      request.method,
      (name, version) => this.#hasCapability(name, version),
    );
    if (capabilityDenial !== undefined) {
      return routedError(request.requestUid,
        protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, capabilityDenial));
    }
    return undefined;
  }

  #routeAdmittedRequest(request: Request): RoutedRequest {
    try {
      const harness = routeHarnessSynchronous(this.#ctxValue(), request, this.#origin);
      if (harness !== undefined) return harness;
      switch (request.method) {
        case METHODS.cancelTurn:
        case METHODS.cancelDispatch:
          return routedError(
            request.requestUid,
            protocolError(
              ErrorCode.CAPABILITY_UNAVAILABLE,
              "cancellation requires asynchronous request dispatch",
            ),
          );
        case METHODS.createSpace:
          return this.#createSpace(request);
        case METHODS.getSpace:
          return this.#getSpace(request);
        case METHODS.listSpaces:
          return this.#listSpaces(request);
        case METHODS.updateSpace:
          return this.#updateSpace(request);
        case METHODS.deleteSpace:
          return this.#deleteSpace(request);
        case METHODS.listParticipants:
          return this.#listParticipants(request);
        case METHODS.openConversationSnapshot:
          return this.#openConversationSnapshot(request);
        case METHODS.getThread:
          return this.#getThread(request);
        case METHODS.createThread:
          return this.#createThread(request);
        case METHODS.listThreads:
          return this.#listThreads(request);
        case METHODS.updateThread:
          return this.#updateThread(request);
        case METHODS.createDispatch:
          return this.#createDispatch(request);
        case METHODS.beginPtt:
          return this.#beginPtt(request);
        case METHODS.commitPtt:
          return this.#commitPtt(request);
        case METHODS.cancelPtt:
          return this.#cancelPtt(request);
        case METHODS.getVoiceCall:
          return this.#getVoiceCall(request);
        case METHODS.regenerateTurn:
          return this.#regenerateTurn(request);
        case METHODS.getTurn:
          return this.#getTurn(request);
        case METHODS.getDispatch:
          return this.#getDispatch(request);
        case METHODS.listTurns:
          return this.#listTurns(request);
        case METHODS.listDispatches:
          return this.#listDispatches(request);
        case METHODS.listAnnotations:
          return this.#listAnnotations(request);
        case METHODS.setAnnotation:
          return this.#setAnnotation(request);
        case METHODS.setReadCursor:
          return this.#setReadCursor(request);
        case METHODS.listReadCursors:
          return this.#listReadCursors(request);
        case METHODS.reportPresence:
          return this.#reportPresence(request);
        case METHODS.writeMemoryEntry:
          return this.#writeMemoryEntry(request);
        case METHODS.getMemoryEntry:
          return this.#getMemoryEntry(request);
        case METHODS.queryMemory:
          return this.#queryMemory(request);
        case METHODS.archiveMemoryEntry:
          return this.#archiveMemoryEntry(request);
        case METHODS.createArtifact:
          return this.#createArtifact(request);
        case METHODS.getArtifact:
          return this.#getArtifact(request);
        case METHODS.listArtifacts:
          return this.#listArtifacts(request);
        case METHODS.archiveArtifact:
          return this.#archiveArtifact(request);
        case METHODS.beginArtifactUpload:
          return this.#beginArtifactUpload(request);
        case METHODS.beginArtifactDownload:
          return this.#beginArtifactDownload(request);
        case METHODS.getStoreStatus:
          return this.#getStoreStatus(request);
        case METHODS.getTransfer:
          return this.#getTransfer(request);
        case METHODS.sendChunk:
          return this.#sendChunk(request);
        case METHODS.commitTransfer:
          return this.#commitTransfer(request);
        case METHODS.abortTransfer:
          return this.#abortTransfer(request);
        case METHODS.exportSpace:
          return this.#exportSpace(request);
        case METHODS.importSpace:
          return this.#importSpace(request);
        case METHODS.getHealth:
          return this.#getHealth(request);
        case METHODS.createWorkItem:
          return this.#createWorkItem(request);
        case METHODS.getWorkItem:
          return this.#getWorkItem(request);
        case METHODS.listWorkItems:
          return this.#listWorkItems(request);
        case METHODS.updateWorkItem:
          return this.#updateWorkItem(request);
        case METHODS.startWorkItem:
          return this.#startWorkItem(request);
        case METHODS.pauseWorkItem:
          return this.#pauseWorkItem(request);
        case METHODS.resumeWorkItem:
          return this.#resumeWorkItem(request);
        case METHODS.cancelWorkItem:
          return this.#cancelWorkItem(request);
        case METHODS.getWorkAttempt:
          return this.#getWorkAttempt(request);
        case METHODS.listWorkAttempts:
          return this.#listWorkAttempts(request);
        case METHODS.listWorkSnapshot:
          return this.#listWorkSnapshot(request);
        case METHODS.createBridge:
          return this.#createBridge(request);
        case METHODS.getBridge:
          return this.#getBridge(request);
        case METHODS.listBridges:
          return this.#listBridges(request);
        case METHODS.updateBridge:
          return this.#updateBridge(request);
        case METHODS.pauseBridge:
          return this.#pauseBridge(request);
        case METHODS.resumeBridge:
          return this.#resumeBridge(request);
        case METHODS.deleteBridge:
          return this.#deleteBridge(request);
        case METHODS.getBudget:
          return this.#getBudget(request);
        case METHODS.listBudgets:
          return this.#listBudgets(request);
        case METHODS.createBudget:
          return this.#createBudget(request);
        case METHODS.updateBudget:
          return this.#updateBudget(request);
        case METHODS.archiveBudget:
          return this.#archiveBudget(request);
        case METHODS.preflightBudget:
          return this.#preflightBudget(request);
        case METHODS.raiseAsk:
          return this.#raiseAsk(request);
        case METHODS.answerAsk:
          return this.#answerAsk(request);
        case METHODS.cancelAsk:
          return this.#cancelAsk(request);
        case METHODS.getAsk:
          return this.#getAsk(request);
        case METHODS.listAsks:
          return this.#listAsks(request);
        case METHODS.getGrant:
        case METHODS.createGrant:
        case METHODS.revokeGrant:
        case METHODS.evaluateGrant:
          return routeGrantPointRequest(this.#ctxValue(), request);
        case METHODS.listGrants:
          return hcxListGrants(this.#ctxValue(), request);
        case METHODS.listGrantAudit:
          return hcxListGrantAudit(this.#ctxValue(), request);
        case METHODS.getSecurityProfile:
          return this.#getSecurityProfile(request);
        case METHODS.getAutonomySession:
          return this.#getAutonomySession(request);
        case METHODS.listAutonomySessions:
          return this.#listAutonomySessions(request);
        case METHODS.revokeAutonomySession:
          return this.#revokeAutonomySession(request);
        case METHODS.getPrincipal:
          return this.#getPrincipal(request);
        case METHODS.listPrincipals:
          return this.#listPrincipals(request);
        case METHODS.getUsageAttribution:
          return this.#getUsageAttribution(request);
        case METHODS.listUsageAttributions:
          return this.#listUsageAttributions(request);
        case METHODS.getUsageTotals:
          return this.#getUsageTotals(request);
        case METHODS.subscribe:
          return this.#subscribe(request);
        case METHODS.unsubscribe:
          return this.#unsubscribe(request);
        default:
          return routedError(
            request.requestUid,
            protocolError(
              ErrorCode.CAPABILITY_UNAVAILABLE,
              "method is not implemented by this Host slice",
            ),
          );
      }
    } catch (error) {
      if (
        error instanceof DurableLedgerInvariantError &&
        error.message.includes("idempotency key was already used")
      ) {
        return routedError(
          request.requestUid,
          protocolError(ErrorCode.INVALID_ARGUMENT, "idempotency key conflicts"),
        );
      }
      if (
        error instanceof DurableLedgerInvariantError &&
        error.message.includes("CreateDispatch requires an active Space")
      ) {
        return routedError(
          request.requestUid,
          protocolError(ErrorCode.FAILED_PRECONDITION, "Space is not active"),
        );
      }
      return routedError(
        request.requestUid,
        protocolError(ErrorCode.INTERNAL, "durable Host operation failed"),
      );
    }
  }

  async #cancelTurn(request: Request, signal: AbortSignal): Promise<RoutedRequest> {
    return await hcxCancelTurn(this.#ctxValue(), request, signal);
  }

  async #cancelDispatch(request: Request, signal: AbortSignal): Promise<RoutedRequest> {
    return await hcxCancelDispatch(this.#ctxValue(), request, signal);
  }

  #createWorkItem(request: Request): RoutedRequest {
    const input = unpackRequest(request, CreateWorkItemRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    const draft = input.workItem;
    if (
      draft === undefined ||
      !validUid(draft.spaceUid, "spc") ||
      !validUid(draft.threadUid, "thr") ||
      input.idempotencyKey.length === 0
    ) return invalidPayload(request.requestUid, "WorkItem draft is invalid");
    const contentError = this.#validateContentParts(draft.promptParts);
    if (contentError !== undefined) return routedError(request.requestUid, contentError);
    const denied = this.#authorize(
      GrantLevelValue.WRITE,
      { spaceUid: draft.spaceUid },
      PROFILE_WORK,
    );
    if (denied !== undefined) return routedError(request.requestUid, denied);
    try {
      return routedPayload(
        request.requestUid,
        CreateWorkItemResponseSchema,
        this.#requiredWorkService().createWorkItem(input, this.#workActor()),
      );
    } catch (error) { return workFailure(request.requestUid, error); }
  }

  #getWorkItem(request: Request): RoutedRequest {
    return hcxGetWorkItem(this.#ctxValue(), request);
  }

  #listWorkItems(request: Request): RoutedRequest {
    const input = unpackRequest(request, ListWorkItemsRequestSchema);
    if (input instanceof Error || !validUid(input.spaceUid, "spc")) {
      return invalidPayload(request.requestUid, "WorkItem list scope is invalid");
    }
    const denied = this.#authorize(
      GrantLevelValue.READ,
      { spaceUid: input.spaceUid },
      PROFILE_WORK,
    );
    if (denied !== undefined) return routedError(request.requestUid, denied);
    try {
      return routedPayload(
        request.requestUid,
        ListWorkItemsResponseSchema,
        this.#requiredWorkService().listWorkItems(this.#workReadSession(), input),
      );
    } catch (error) { return workFailure(request.requestUid, error); }
  }

  #updateWorkItem(request: Request): RoutedRequest {
    const input = unpackRequest(request, UpdateWorkItemRequestSchema);
    if (input instanceof Error || !validUid(input.workItemUid, "wrk")) {
      return invalidPayload(request.requestUid, "WorkItem update is invalid");
    }
    const item = this.#configuration.repository.findWorkItem(input.workItemUid);
    if (item === undefined) return notFound(request.requestUid, "WorkItem");
    const denied = this.#authorize(
      GrantLevelValue.WRITE,
      { spaceUid: item.spaceUid },
      PROFILE_WORK,
    );
    if (denied !== undefined) return routedError(request.requestUid, denied);
    try {
      return routedPayload(
        request.requestUid,
        UpdateWorkItemResponseSchema,
        this.#requiredWorkService().updateWorkItem(input, this.#workActor()),
      );
    } catch (error) { return workFailure(request.requestUid, error); }
  }

  #startWorkItem(request: Request): RoutedRequest {
    const input = unpackRequest(request, StartWorkItemRequestSchema);
    if (input instanceof Error || !validUid(input.workItemUid, "wrk")) {
      return invalidPayload(request.requestUid, "WorkItem start is invalid");
    }
    const item = this.#configuration.repository.findWorkItem(input.workItemUid);
    if (item === undefined) return notFound(request.requestUid, "WorkItem");
    const denied = this.#authorize(
      GrantLevelValue.WRITE,
      { spaceUid: item.spaceUid },
      PROFILE_WORK,
    );
    if (denied !== undefined) return routedError(request.requestUid, denied);
    // Repository admission independently evaluates both caller and fixed
    // execution identity, including PROMPT -> spec-06 Ask.
    try {
      return routedPayload(
        request.requestUid,
        StartWorkItemResponseSchema,
        this.#requiredWorkService().startWorkItem(input, this.#workActor()),
      );
    } catch (error) { return workFailure(request.requestUid, error); }
  }

  #pauseWorkItem(request: Request): RoutedRequest {
    return this.#controlWorkItem(
      request,
      PauseWorkItemRequestSchema,
      PauseWorkItemResponseSchema,
      (service, input) => service.pauseWorkItem(input, this.#workActor()),
    );
  }

  #resumeWorkItem(request: Request): RoutedRequest {
    return this.#controlWorkItem(
      request,
      ResumeWorkItemRequestSchema,
      ResumeWorkItemResponseSchema,
      (service, input) => service.resumeWorkItem(input, this.#workActor()),
    );
  }

  #cancelWorkItem(request: Request): RoutedRequest {
    return this.#controlWorkItem(
      request,
      CancelWorkItemRequestSchema,
      CancelWorkItemResponseSchema,
      (service, input) => service.cancelWorkItem(input, this.#workActor()),
    );
  }

  #controlWorkItem<RequestDesc extends DescMessage, ResponseDesc extends DescMessage>(request: Request, requestSchema: RequestDesc, responseSchema: ResponseDesc, apply: (
      service: WorkRpcService,
      input: MessageShape<RequestDesc>,
    ) => MessageShape<ResponseDesc>): RoutedRequest {
    return hcxControlWorkItem(this.#ctxValue(), request, requestSchema, responseSchema, apply);
  }

  #getWorkAttempt(request: Request): RoutedRequest {
    return hcxGetWorkAttempt(this.#ctxValue(), request);
  }

  #listWorkAttempts(request: Request): RoutedRequest {
    const input = unpackRequest(request, ListWorkAttemptsRequestSchema);
    if (input instanceof Error || !validUid(input.spaceUid, "spc")) {
      return invalidPayload(request.requestUid, "WorkAttempt list scope is invalid");
    }
    const denied = this.#authorize(
      GrantLevelValue.READ,
      { spaceUid: input.spaceUid },
      PROFILE_WORK,
    );
    if (denied !== undefined) return routedError(request.requestUid, denied);
    try {
      return routedPayload(
        request.requestUid,
        ListWorkAttemptsResponseSchema,
        this.#requiredWorkService().listWorkAttempts(this.#workReadSession(), input),
      );
    } catch (error) { return workFailure(request.requestUid, error); }
  }

  #listWorkSnapshot(request: Request): RoutedRequest {
    const input = unpackRequest(request, ListWorkSnapshotRequestSchema);
    if (input instanceof Error || !validUid(input.spaceUid, "spc")) {
      return invalidPayload(request.requestUid, "Work snapshot scope is invalid");
    }
    const denied = this.#authorize(
      GrantLevelValue.READ,
      { spaceUid: input.spaceUid },
      PROFILE_WORK,
    );
    if (denied !== undefined) return routedError(request.requestUid, denied);
    try {
      return routedPayload(
        request.requestUid,
        ListWorkSnapshotResponseSchema,
        this.#requiredWorkService().listWorkSnapshot(this.#workReadSession(), input),
      );
    } catch (error) { return workFailure(request.requestUid, error); }
  }

  #requiredWorkService(): WorkRpcService {
    return hcxRequiredWorkService(this.#ctxValue());
  }

  #workActor() {
    return {
      principalUid: this.#session!.principal.principalUid,
      participantUid: this.#session!.participant.participantUid,
      ...(this.#session!.clientUid === undefined
        ? {}
        : { clientUid: this.#session!.clientUid }),
    };
  }

  #workReadSession() {
    return {
      principalUid: this.#session!.principal.principalUid,
      revision: this.#session!.revision,
    };
  }

  #createBridge(request: Request): RoutedRequest {
    const input = unpackRequest(request, CreateBridgeRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    try {
      return routedPayload(request.requestUid, CreateBridgeResponseSchema,
        this.#requiredBridgeService().createBridge(this.#bridgeActor(), input));
    } catch (error) { return bridgeFailure(request.requestUid, error); }
  }

  #getBridge(request: Request): RoutedRequest {
    const input = unpackRequest(request, GetBridgeRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    try {
      return routedPayload(request.requestUid, GetBridgeResponseSchema,
        this.#requiredBridgeService().getBridge(this.#bridgeActor(), input));
    } catch (error) { return bridgeFailure(request.requestUid, error); }
  }

  #listBridges(request: Request): RoutedRequest {
    const input = unpackRequest(request, ListBridgesRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    try {
      return routedPayload(request.requestUid, ListBridgesResponseSchema,
        this.#requiredBridgeService().listBridges(this.#bridgeActor(), input));
    } catch (error) { return bridgeFailure(request.requestUid, error); }
  }

  #updateBridge(request: Request): RoutedRequest {
    const input = unpackRequest(request, UpdateBridgeRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    try {
      return routedPayload(request.requestUid, UpdateBridgeResponseSchema,
        this.#requiredBridgeService().updateBridge(this.#bridgeActor(), input));
    } catch (error) { return bridgeFailure(request.requestUid, error); }
  }

  #pauseBridge(request: Request): RoutedRequest {
    const input = unpackRequest(request, PauseBridgeRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    try {
      return routedPayload(request.requestUid, PauseBridgeResponseSchema,
        this.#requiredBridgeService().pauseBridge(this.#bridgeActor(), input));
    } catch (error) { return bridgeFailure(request.requestUid, error); }
  }

  #resumeBridge(request: Request): RoutedRequest {
    const input = unpackRequest(request, ResumeBridgeRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    try {
      return routedPayload(request.requestUid, ResumeBridgeResponseSchema,
        this.#requiredBridgeService().resumeBridge(this.#bridgeActor(), input));
    } catch (error) { return bridgeFailure(request.requestUid, error); }
  }

  #deleteBridge(request: Request): RoutedRequest {
    const input = unpackRequest(request, DeleteBridgeRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    try {
      return routedPayload(request.requestUid, DeleteBridgeResponseSchema,
        this.#requiredBridgeService().deleteBridge(this.#bridgeActor(), input));
    } catch (error) { return bridgeFailure(request.requestUid, error); }
  }

  #requiredBridgeService(): BridgeRpcService {
    return hcxRequiredBridgeService(this.#ctxValue());
  }

  #bridgeActor() {
    return {
      principalUid: this.#session!.principal.principalUid,
      participantUid: this.#session!.participant.participantUid,
      ...(this.#session!.clientUid === undefined ? {} : { clientUid: this.#session!.clientUid }),
    };
  }

  #createSpace(request: Request): RoutedRequest {
    return hcxCreateSpace(this.#ctxValue(), request);
  }

  #getHealth(request: Request): RoutedRequest {
    const routed = hcxGetHealth(this.#ctxValue(), request);
    if (typeof (routed as PromiseLike<RoutedRequest>).then === "function") {
      void (routed as Promise<RoutedRequest>).catch(() => {});
      return routedError(
        request.requestUid,
        protocolError(ErrorCode.INTERNAL, "Host health snapshot is unavailable"),
      );
    }
    return routed as RoutedRequest;
  }

  #getBudget(request: Request): RoutedRequest {
    return hcxGetBudget(this.#ctxValue(), request);
  }

  #listBudgets(request: Request): RoutedRequest {
    const input = unpackRequest(request, ListBudgetsRequestSchema);
    if (input instanceof Error) {
      return invalidPayload(request.requestUid, input.message);
    }
    if (
      input.spaceUid !== undefined &&
      !validUid(input.spaceUid, "spc")
    ) {
      return invalidPayload(request.requestUid, "space_uid is invalid");
    }
    const states = input.states.length === 0
      ? [BudgetState.ACTIVE]
      : [...input.states];
    if (
      states.some((state) =>
        state !== BudgetState.ACTIVE && state !== BudgetState.ARCHIVED
      ) ||
      new Set(states).size !== states.length
    ) {
      return invalidPayload(
        request.requestUid,
        "states must be valid duplicate-free BudgetState values",
      );
    }
    states.sort((left, right) => left - right);
    const pageSize = this.#budgetPageSize(input.limit);
    if (typeof pageSize !== "number") {
      return routedError(request.requestUid, pageSize);
    }
    const grantScope = input.spaceUid === undefined
      ? { hostWide: true as const }
      : { spaceUid: input.spaceUid };
    const denied = this.#authorize(
      GrantLevelValue.READ,
      grantScope,
      CORE_BUDGETS,
    );
    if (denied !== undefined) return routedError(request.requestUid, denied);
    if (
      input.spaceUid !== undefined &&
      this.#configuration.repository.findSpace(input.spaceUid) === undefined
    ) {
      return notFound(request.requestUid, "Space");
    }
    const filter = JSON.stringify([input.spaceUid ?? null, states]);
    let snapshotSequence: bigint | undefined;
    let asOf: MessageShape<typeof TimestampSchema> | undefined;
    let after:
      | {
        createdSeconds: bigint;
        createdNanos: number;
        budgetUid: string;
      }
      | undefined;
    if (input.cursor !== undefined) {
      const cursor = decodeBudgetCursor(
        this.#configuration.cursorKey,
        input.cursor,
      );
      if (
        cursor instanceof Error ||
        cursor.p !== this.#session!.principal.principalUid ||
        cursor.r !== this.#session!.revision ||
        cursor.f !== filter
      ) {
        return invalidPayload(
          request.requestUid,
          "cursor is invalid for this request",
        );
      }
      snapshotSequence = BigInt(cursor.q);
      asOf = create(TimestampSchema, {
        seconds: BigInt(cursor.t),
        nanos: cursor.n,
      });
      after = {
        createdSeconds: BigInt(cursor.c),
        createdNanos: cursor.o,
        budgetUid: cursor.l,
      };
    }
    let page;
    try {
      page = this.#configuration.repository.listBudgetPage({
        states,
        limit: pageSize,
        ...(input.spaceUid === undefined
          ? {}
          : { spaceUid: input.spaceUid }),
        ...(snapshotSequence === undefined
          ? {}
          : { snapshotSequence, asOf: asOf!, after: after! }),
      });
    } catch (error) {
      return budgetFailure(request.requestUid, error);
    }
    const nextCursor = page.next === undefined
      ? undefined
      : encodeBudgetCursor(this.#configuration.cursorKey, {
        v: 1,
        k: "budgets",
        p: this.#session!.principal.principalUid,
        r: this.#session!.revision,
        f: filter,
        q: page.snapshotSequence.toString(),
        t: page.asOf.seconds.toString(),
        n: page.asOf.nanos,
        c: page.next.createdSeconds.toString(),
        o: page.next.createdNanos,
        l: page.next.budgetUid,
      });
    return routedPayload(
      request.requestUid,
      ListBudgetsResponseSchema,
      create(ListBudgetsResponseSchema, {
        budgets: [...page.budgets],
        nextCursor,
      }),
    );
  }

  #createBudget(request: Request): RoutedRequest {
    return hcxCreateBudget(this.#ctxValue(), request);
  }

  #updateBudget(request: Request): RoutedRequest {
    return hcxUpdateBudget(this.#ctxValue(), request);
  }

  #archiveBudget(request: Request): RoutedRequest {
    return hcxArchiveBudget(this.#ctxValue(), request);
  }

  #preflightBudget(request: Request): RoutedRequest {
    return hcxPreflightBudget(this.#ctxValue(), request);
  }

  #raiseAsk(request: Request): RoutedRequest {
    return hcxRaiseAsk(this.#ctxValue(), request);
  }

  #answerAsk(request: Request): RoutedRequest;
  #answerAsk(
    request: Request,
    signal: AbortSignal,
  ): RoutedRequest | Promise<RoutedRequest>;
  #answerAsk(
    request: Request,
    signal?: AbortSignal,
  ): RoutedRequest | Promise<RoutedRequest> {
    const input = unpackRequest(request, AnswerAskRequestSchema);
    if (input instanceof Error) {
      return invalidPayload(request.requestUid, input.message);
    }
    if (
      !validUid(input.askUid, "ask") ||
      input.idempotencyKey.length === 0
    ) {
      return invalidPayload(
        request.requestUid,
        "ask_uid or idempotency_key is invalid",
      );
    }
    const spaceUid =
      this.#configuration.repository.findAskAuthorizationSpaceUid(
        input.askUid,
      );
    if (spaceUid === undefined) return notFound(request.requestUid, "Ask");
    const denied = this.#authorize(
      GrantLevelValue.WRITE,
      { spaceUid },
      CORE_ASKS,
    );
    if (denied !== undefined) return routedError(request.requestUid, denied);
    const ask = this.#configuration.repository.findAsk(input.askUid);
    if (ask === undefined) return notFound(request.requestUid, "Ask");
    if (this.#configuration.repository.voiceRouteAskOwner(ask.askUid)) {
      return this.#answerVoiceRouteAsk(request, input, ask, signal);
    }
    const grantApproval = ask?.detail.case === "approval" &&
        ask.detail.value.approval.case === "grant"
      ? ask.detail.value.approval.value
      : undefined;
    if (grantApproval !== undefined) {
      const controller = this.#configuration.grantAskAnswerController;
      if (controller === undefined) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.CAPABILITY_UNAVAILABLE,
            "Grant AnswerAsk runtime is unavailable",
          ),
        );
      }
      const expiryController = this.#configuration.grantExpiryController;
      if (
        (
          input.selectedOptionKey === "allow_time_window" ||
          input.selectedOptionKey === "allow_always" ||
          input.selectedOptionKey === "deny_always"
        ) &&
        expiryController === undefined
      ) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.CAPABILITY_UNAVAILABLE,
            "Grant expiry runtime is unavailable",
          ),
        );
      }
      try {
        const result = controller.answerGrantAsk(
          input,
          this.#askMutationActor(),
          () => this.#configuration.uid("grt"),
        );
        const response = result.response;
        const grantExpiry = result.grantExpiry;
        if (grantExpiry !== undefined) {
          if (expiryController === undefined) {
            throw new HostWorkerExecutionError(
              "WORKER_GRANT_EXPIRY_RUNTIME_UNAVAILABLE",
            );
          }
          expiryController.adoptGrantExpiry(grantExpiry);
        }
        const resolvedAsk = response.ask;
        if (
          resolvedAsk === undefined ||
          resolvedAsk.askUid !== ask.askUid ||
          resolvedAsk.spaceUid !== ask.spaceUid ||
          resolvedAsk.state === AskState.UNSPECIFIED ||
          resolvedAsk.state === AskState.PENDING ||
          resolvedAsk.resolution === undefined
        ) {
          return routedError(
            request.requestUid,
            protocolError(
              ErrorCode.INTERNAL,
              "Grant AnswerAsk runtime returned inconsistent final truth",
            ),
          );
        }
        const routed = routedPayload(
          request.requestUid,
          AnswerAskResponseSchema,
          response,
        );
        if (grantExpiry === undefined) return routed;
        if (expiryController === undefined) {
          throw new HostWorkerExecutionError(
            "WORKER_GRANT_EXPIRY_RUNTIME_UNAVAILABLE",
          );
        }
        return {
          ...routed,
          afterResponse: () => {
            void expiryController.deliverGrantExpiry(grantExpiry).catch(() => {
              // Durable expiry journals own retry and restart recovery.
            });
          },
        };
      } catch (error) {
        return grantAskFailure(request.requestUid, error);
      }
    }
    const autonomyApproval = ask?.detail.case === "approval" &&
        ask.detail.value.approval.case === "autonomy"
      ? ask.detail.value.approval.value
      : undefined;
    const budgetOwned =
      ask.kind === AskKind.BUDGET && ask.detail.case === "budget";
    const ordinary =
      (
        ask.kind === AskKind.QUESTION ||
        ask.kind === AskKind.CONFIRMATION ||
        ask.kind === AskKind.INPUT
      ) &&
      (
        ask.detail.case === undefined ||
        ask.detail.case === "extension"
      );
    if (
      autonomyApproval === undefined &&
      !budgetOwned &&
      !ordinary
    ) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.CAPABILITY_UNAVAILABLE,
          "AnswerAsk runtime owner is unavailable",
        ),
      );
    }
    if (ordinary) {
      const wireOwned =
        this.#configuration.repository.wireAskOwner(ask.askUid) !== undefined;
      const controller = wireOwned
        ? this.#configuration.askMutationController
        : this.#configuration.askAnswerController;
      if (controller === undefined) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.CAPABILITY_UNAVAILABLE,
            wireOwned
              ? "wire AnswerAsk runtime is unavailable"
              : "Agent-Turn AnswerAsk runtime is unavailable",
          ),
        );
      }
      if (signal === undefined) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.CAPABILITY_UNAVAILABLE,
            "AnswerAsk requires asynchronous request dispatch",
          ),
        );
      }
      if (signal.aborted) {
        return routedError(
          request.requestUid,
          protocolError(ErrorCode.CANCELLED, "AnswerAsk request was cancelled"),
        );
      }
      const actor = this.#askMutationActor();
      const participant =
        this.#configuration.repository.participantInSpace(
          ask.spaceUid,
          actor.participantUid,
        );
      if (
        participant?.kind !== ParticipantKind.HUMAN ||
        participant.deactivatedAt !== undefined ||
        participant.principalUid !== actor.principalUid ||
        ask.askingParticipantUid === actor.participantUid
      ) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.FAILED_PRECONDITION,
            "AnswerAsk requires a different admitted human participant",
          ),
        );
      }
      try {
        return Promise.resolve(
          controller.answerAsk(input, actor, signal),
        ).then(
          (response) => {
            const resolvedAsk = response.ask;
            if (
              resolvedAsk === undefined ||
              resolvedAsk.askUid !== ask.askUid ||
              resolvedAsk.spaceUid !== ask.spaceUid ||
              resolvedAsk.state === AskState.UNSPECIFIED ||
              resolvedAsk.state === AskState.PENDING ||
              resolvedAsk.resolution === undefined
            ) {
              return routedError(
                request.requestUid,
                protocolError(
                  ErrorCode.INTERNAL,
                  "AnswerAsk runtime returned inconsistent final truth",
                ),
              );
            }
            return routedPayload(
              request.requestUid,
              AnswerAskResponseSchema,
              response,
            );
          },
          (error) =>
            signal.aborted ||
              (error instanceof Error && error.name === "AbortError")
              ? routedError(
                request.requestUid,
                protocolError(
                  ErrorCode.CANCELLED,
                  "AnswerAsk request was cancelled",
                ),
              )
              : askMutationFailure(request.requestUid, error),
        );
      } catch (error) {
        return signal.aborted ||
            (error instanceof Error && error.name === "AbortError")
          ? routedError(
            request.requestUid,
            protocolError(
              ErrorCode.CANCELLED,
              "AnswerAsk request was cancelled",
            ),
          )
          : askMutationFailure(request.requestUid, error);
      }
    }
    const now = this.#configuration.clock?.() ?? new Date();
    const ownedAutonomyApproval = autonomyApproval;
    try {
      const result = budgetOwned
        ? this.#configuration.repository.answerBudgetAskIdempotent(
          input,
          this.#session!.principal.principalUid,
          this.#session!.participant.participantUid,
          this.#session!.clientUid,
          now,
        )
        : this.#configuration.repository.answerAutonomyAskIdempotent(
          input,
          this.#session!.principal.principalUid,
          this.#session!.participant.participantUid,
          this.#session!.clientUid,
          input.selectedOptionKey === "deny"
            ? undefined
            : () => {
              const assertion = input.detail.case === "autonomy"
                ? input.detail.value.userPresenceAssertion
                : undefined;
              const variant = ownedAutonomyApproval!.variants.find((candidate) =>
                candidate.optionKey === input.selectedOptionKey
              );
              const verify = this.#configuration.trustStore
                .verifyAutonomyApproval;
              if (
                assertion === undefined ||
                variant === undefined ||
                verify === undefined ||
                this.#session!.clientUid === undefined
              ) {
                throw new DurableLedgerInvariantError(
                  "paired-client autonomy approval verification is unavailable",
                );
              }
              try {
                return verify.call(this.#configuration.trustStore, {
                  approval: ownedAutonomyApproval!,
                  selectedVariant: variant,
                  selectedOptionKey: input.selectedOptionKey!,
                  assertion,
                  hostUid: this.#configuration.serverHello.hostUid,
                  clientUid: this.#session!.clientUid,
                  principalUid: this.#session!.principal.principalUid,
                  askUid: input.askUid,
                  now,
                });
              } catch {
                throw new DurableLedgerInvariantError(
                  "autonomy approval verification failed",
                );
              }
            },
          now,
        );
      return routedPayload(
        request.requestUid,
        AnswerAskResponseSchema,
        result.response,
      );
    } catch (error) {
      return askFailure(request.requestUid, error);
    }
  }

  #answerVoiceRouteAsk(
    request: Request,
    input: AnswerAskRequest,
    ask: MessageShape<typeof AskSchema>,
    signal?: AbortSignal,
  ): RoutedRequest {
    if (
      signal === undefined ||
      input.selectedOptionKey === undefined ||
      input.selectedOptionKey.length === 0 ||
      input.text !== undefined ||
      input.detail.case !== undefined
    ) {
      return routedError(
        request.requestUid,
        protocolError(
          signal === undefined
            ? ErrorCode.CAPABILITY_UNAVAILABLE
            : ErrorCode.INVALID_ARGUMENT,
          signal === undefined
            ? "Voice route AnswerAsk requires asynchronous request dispatch"
            : "Voice route AnswerAsk requires exactly one selected option",
        ),
      );
    }
    if (signal.aborted) {
      return routedError(
        request.requestUid,
        protocolError(ErrorCode.CANCELLED, "AnswerAsk request was cancelled"),
      );
    }
    try {
      const replay = this.#configuration.repository.replayVoiceRouteAnswer(
        input,
        this.#session!.principal.principalUid,
      );
      if (replay !== undefined) {
        return routedPayload(
          request.requestUid,
          AnswerAskResponseSchema,
          replay,
        );
      }
    } catch (error) {
      return askMutationFailure(request.requestUid, error);
    }
    const actor = this.#askMutationActor();
    const answerer = this.#configuration.repository.participantInSpace(
      ask.spaceUid,
      actor.participantUid,
    );
    if (
      answerer?.kind !== ParticipantKind.HUMAN ||
      answerer.deactivatedAt !== undefined ||
      answerer.principalUid !== actor.principalUid ||
      answerer.participantUid === ask.askingParticipantUid
    ) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.FAILED_PRECONDITION,
          "Voice route AnswerAsk requires a different active human participant",
        ),
      );
    }
    let context;
    try {
      context = this.#configuration.repository.voiceRouteAnswerContext(
        ask.askUid,
        input.selectedOptionKey,
      );
    } catch (error) {
      return askMutationFailure(request.requestUid, error);
    }
    if (context === undefined || context.candidate.route === undefined) {
      return invalidPayload(
        request.requestUid,
        "selected_option_key is not a Voice route candidate",
      );
    }
    const route = context.candidate.route;
    const shapeError = this.#voiceRouteShapeError(route);
    if (shapeError !== undefined) {
      return routedError(request.requestUid, this.#voiceRouteFailure(shapeError));
    }
    if (route.kind !== VoiceRouteKind.CONCIERGE) {
      const stateError = this.#voiceRouteStateError(
        route,
        context.call.participantUid,
      );
      if (stateError !== undefined) {
        return routedError(request.requestUid, this.#voiceRouteFailure(stateError));
      }
    }
    const voiceDenied = this.#authorizeActor(
      GrantLevelValue.WRITE,
      { spaceUid: route.spaceUid },
      PROFILE_VOICE,
      context.call.principalUid,
      context.call.participantUid,
    );
    if (voiceDenied !== undefined) {
      return routedError(request.requestUid, voiceDenied);
    }
    const conversationDenied = this.#authorizeActor(
      GrantLevelValue.WRITE,
      { spaceUid: route.spaceUid },
      CORE_CONVERSATION,
      context.call.principalUid,
      context.call.participantUid,
    );
    if (conversationDenied !== undefined) {
      return routedError(request.requestUid, conversationDenied);
    }
    if (route.kind === VoiceRouteKind.CONCIERGE) {
      const stateError = this.#voiceRouteStateError(
        route,
        context.call.participantUid,
      );
      if (stateError !== undefined) {
        return routedError(request.requestUid, this.#voiceRouteFailure(stateError));
      }
    }
    const budgetAdmissionEnabled =
      this.#configuration.serverHello.capabilities.some((capability) =>
        capability.name === CORE_BUDGETS &&
        capability.version === CORE_BUDGETS_VERSION
      );
    const budgetControllerParticipantUid =
      this.#configuration.budgetControllerParticipantUid;
    if (budgetAdmissionEnabled) {
      const controller = budgetControllerParticipantUid === undefined
        ? undefined
        : this.#configuration.repository.participantInSpace(
          route.spaceUid,
          budgetControllerParticipantUid,
        );
      if (
        controller === undefined ||
        controller.kind !== ParticipantKind.HOSTED_AGENT ||
        controller.deactivatedAt !== undefined ||
        route.targetParticipantUids.includes(controller.participantUid)
      ) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.FAILED_PRECONDITION,
            "Budget admission requires an independent active hosted controller admitted to the Space",
          ),
        );
      }
    }
    const reply = route.replyToTurnUid === undefined
      ? undefined
      : this.#configuration.repository.findTurnView(route.replyToTurnUid)?.turn;
    const targets = route.targetParticipantUids.map((participantUid) =>
      this.#configuration.repository.participantInSpace(
        route.spaceUid,
        participantUid,
      )!
    );
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const dispatchUid = context.call.dispatchUid ?? this.#configuration.uid("dsp");
      const inputTurnUid = context.call.inputTurnUid ?? this.#configuration.uid("trn");
      const targetTurnUids = targets.map(() => this.#configuration.uid("trn"));
      const now = this.#configuration.clock?.() ?? new Date();
      const createdAt = timestamp(now);
      const rootTurnUid = reply?.rootTurnUid ?? inputTurnUid;
      const inputTurn = create(TurnSchema, {
        turnUid: inputTurnUid,
        spaceUid: route.spaceUid,
        threadUid: route.threadUid,
        participantUid: context.call.participantUid,
        dispatchUid,
        rootTurnUid,
        replyToTurnUid: reply?.turnUid,
        status: TurnStatus.COMPLETED,
        parts: [create(ContentPartSchema, {
          part: {
            case: "text",
            value: create(TextPartSchema, {
              text: context.commitRequest.finalTranscript,
            }),
          },
        })],
        createdAt,
        completedAt: clone(TimestampSchema, createdAt),
      });
      const targetTurns = targets.map((participant, index) =>
        create(TurnSchema, {
          turnUid: targetTurnUids[index]!,
          spaceUid: route.spaceUid,
          threadUid: route.threadUid,
          participantUid: participant.participantUid,
          dispatchUid,
          rootTurnUid,
          replyToTurnUid: inputTurnUid,
          status: TurnStatus.QUEUED,
          createdAt: clone(TimestampSchema, createdAt),
        })
      );
      const dispatch = create(DispatchSchema, {
        dispatchUid,
        spaceUid: route.spaceUid,
        threadUid: route.threadUid,
        inputTurnUid,
        status: targetTurns.length === 0
          ? DispatchStatus.COMPLETED
          : DispatchStatus.RUNNING,
        targets: targetTurns.map((turn) => create(DispatchTargetSchema, {
          participantUid: turn.participantUid,
          turnUid: turn.turnUid,
          turnStatus: turn.status,
        })),
        createdAt: clone(TimestampSchema, createdAt),
        completedAt: targetTurns.length === 0
          ? clone(TimestampSchema, createdAt)
          : undefined,
      });
      const committedCall = create(VoiceCallSchema, {
        ...context.call,
        state: VoiceCallState.COMMITTED,
        route: clone(VoiceRouteSchema, route),
        dispatchUid,
        inputTurnUid,
        updatedAt: clone(TimestampSchema, createdAt),
      });
      const append = {
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "dispatchCreated" as const,
            value: create(DispatchCreatedSchema, {
              dispatch,
              inputTurn,
              targetTurns,
            }),
          },
        }),
        participantUid: context.call.participantUid,
        emittedAt: now,
      };
      try {
        const result = this.#configuration.repository
          .answerVoiceRouteAskIdempotent(
            append,
            create(CreateDispatchResponseSchema, { dispatch }),
            committedCall,
            input,
            actor,
            budgetAdmissionEnabled
              ? {
                askUid: this.#configuration.uid("ask"),
                controllerParticipantUid: budgetControllerParticipantUid!,
              }
              : undefined,
          );
        return routedPayload(
          request.requestUid,
          AnswerAskResponseSchema,
          result.response,
        );
      } catch (error) {
        if (
          error instanceof DurableLedgerInvariantError &&
          error.message.includes("UNIQUE constraint failed") &&
          attempt < 3
        ) {
          continue;
        }
        return askMutationFailure(request.requestUid, error);
      }
    }
    return routedError(
      request.requestUid,
      protocolError(
        ErrorCode.INTERNAL,
        "Voice route AnswerAsk uid collision retry was exhausted",
      ),
    );
  }

  #cancelAsk(request: Request): RoutedRequest {
    return hcxCancelAsk(this.#ctxValue(), request);
  }

  #askMutationActor(): HostAskMutationActor {
    return hcxAskMutationActor(this.#ctxValue());
  }

  #getAsk(request: Request): RoutedRequest {
    return hcxGetAsk(this.#ctxValue(), request);
  }

  #listAsks(request: Request): RoutedRequest {
    const input = unpackRequest(request, ListAsksRequestSchema);
    if (input instanceof Error) {
      return invalidPayload(request.requestUid, input.message);
    }
    const requestedSpaceUids = [...input.spaceUids].sort();
    const states = [...input.states].sort((left, right) => left - right);
    if (
      requestedSpaceUids.some((spaceUid) => !validUid(spaceUid, "spc")) ||
      new Set(requestedSpaceUids).size !== requestedSpaceUids.length ||
      states.some((state) =>
        ![
          AskState.PENDING,
          AskState.ANSWERED,
          AskState.EXPIRED,
          AskState.CANCELLED,
        ].includes(state)
      ) ||
      new Set(states).size !== states.length ||
      (
        input.snapshotCursor !== undefined &&
        requestedSpaceUids.length !== 1
      )
    ) {
      return invalidPayload(
        request.requestUid,
        "Ask spaces, states, or snapshot binding are invalid",
      );
    }
    const effectiveStates = states.length === 0 ? [AskState.PENDING] : states;
    const capability = this.#session!.capabilities.get(
      capabilityKey(CORE_ASKS, CORE_ASKS_VERSION),
    )!;
    const maximum = capability.limits.max_ask_page_size;
    if (maximum === undefined || maximum <= 0n) {
      return routedError(
        request.requestUid,
        protocolError(ErrorCode.INTERNAL, "Host Ask page limit is unavailable"),
      );
    }
    if (BigInt(input.limit) > maximum) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.RESOURCE_EXHAUSTED,
          "limit exceeds max_ask_page_size",
        ),
      );
    }
    const pageSize = input.limit === 0
      ? Number(maximum < 50n ? maximum : 50n)
      : input.limit;
    const filter = JSON.stringify([
      requestedSpaceUids,
      effectiveStates,
    ]);
    let asOfBySpace: ReadonlyMap<string, bigint>;
    let after = "";
    let snapshotBinding = input.snapshotCursor ?? "";
    if (input.cursor !== "") {
      const encryptedCursor = decodeAskCursor(
        this.#configuration.cursorKey,
        input.cursor,
      );
      const cursor = encryptedCursor instanceof Error
        ? decodeCursor(this.#configuration.cursorKey, input.cursor)
        : encryptedCursor;
      if (
        cursor instanceof Error ||
        cursor.k !== "asks" ||
        cursor.p !== this.#session!.principal.principalUid ||
        cursor.r !== this.#session!.revision ||
        cursor.f !== filter ||
        (
          input.snapshotCursor !== undefined &&
          cursor.x !== input.snapshotCursor
        )
      ) {
        return invalidPayload(
          request.requestUid,
          "cursor is invalid for this request",
        );
      }
      const parsed = parseAskSequenceMap(cursor.q);
      if (parsed instanceof Error) {
        return invalidPayload(
          request.requestUid,
          "cursor is invalid for this request",
        );
      }
      asOfBySpace = parsed;
      after = cursor.l;
      snapshotBinding = cursor.x;
    } else if (input.snapshotCursor !== undefined) {
      const snapshot = decodeCursor(
        this.#configuration.cursorKey,
        input.snapshotCursor,
      );
      const spaceUid = requestedSpaceUids[0]!;
      if (
        snapshot instanceof Error ||
        snapshot.k !== "snapshot" ||
        snapshot.p !== this.#session!.principal.principalUid ||
        snapshot.s !== spaceUid ||
        snapshot.r !== this.#session!.revision
      ) {
        return invalidPayload(
          request.requestUid,
          "snapshot_cursor is invalid for this request",
        );
      }
      const space = this.#configuration.repository.findSpace(spaceUid);
      if (
        space === undefined ||
        this.#authorize(
            GrantLevelValue.READ,
            { spaceUid },
            CORE_ASKS,
          ) !== undefined
      ) {
        return notFound(request.requestUid, "Space");
      }
      asOfBySpace = new Map([[spaceUid, BigInt(snapshot.q)]]);
    } else {
      const requested = requestedSpaceUids.length === 0
        ? undefined
        : new Set(requestedSpaceUids);
      asOfBySpace = new Map(
        this.#configuration.repository.listSpaces()
          .filter((space) =>
            requested === undefined || requested.has(space.spaceUid)
          )
          .filter((space) =>
            this.#authorize(
              GrantLevelValue.READ,
              { spaceUid: space.spaceUid },
              CORE_ASKS,
            ) === undefined
          )
          .map((space) => [
            space.spaceUid,
            this.#configuration.repository.lastSequence(space.spaceUid),
          ]),
      );
    }

    const entries: Array<{
      readonly ask: MessageShape<typeof AskSchema>;
      readonly key: string;
    }> = [];
    const afterParts = after === ""
      ? undefined
      : after.split("\u0000") as [string, string, string];
    try {
      const orderedBoundaries = [...asOfBySpace].sort(
        ([left], [right]) => left < right ? -1 : left > right ? 1 : 0,
      );
      for (const [spaceUid, asOfSequence] of orderedBoundaries) {
        const space = this.#configuration.repository.findSpace(spaceUid);
        if (
          space === undefined ||
          this.#authorize(
              GrantLevelValue.READ,
              { spaceUid },
              CORE_ASKS,
            ) !== undefined
        ) {
          return routedError(
            request.requestUid,
            protocolError(
              ErrorCode.FAILED_PRECONDITION,
              "cursor authorization is no longer available",
            ),
          );
        }
        if (afterParts !== undefined && spaceUid < afterParts[0]) continue;
        const sameContinuationSpace =
          afterParts !== undefined && spaceUid === afterParts[0];
        const remaining = pageSize + 1 - entries.length;
        const historical = this.#configuration.repository.listAsksAt({
          spaceUid,
          asOfSequence,
          states: effectiveStates,
          ...(sameContinuationSpace
            ? {
              afterRaisedSequence: BigInt(afterParts[1]),
              afterAskUid: afterParts[2],
            }
            : {}),
          limit: remaining,
        });
        for (const ask of historical) {
          const key = askOrderKey(
            spaceUid,
            ask.raisedSeq,
            ask.askUid,
          );
          entries.push({ ask, key });
        }
        if (entries.length > pageSize) break;
      }
    } catch (error) {
      if (
        error instanceof DurableLedgerInvariantError &&
        error.message.includes("snapshot sequence")
      ) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.FAILED_PRECONDITION,
            "snapshot history is no longer available",
          ),
        );
      }
      throw error;
    }
    const page = entries.slice(0, pageSize);
    const boundaries = Object.fromEntries(asOfBySpace);
    const maximumFrameBytes =
      this.#configuration.serverHello.limits!.maxFrameBytes;
    const responseFor = (count: number) => {
      const hasMore = entries.length > count;
      const selected = page.slice(0, count);
      const nextCursor = hasMore
        ? encodeAskCursor(this.#configuration.cursorKey, {
          v: 1,
          k: "asks",
          p: this.#session!.principal.principalUid,
          r: this.#session!.revision,
          f: filter,
          q: askSequenceMapBytes(asOfBySpace),
          x: snapshotBinding,
          l: selected.at(-1)!.key,
        })
        : "";
      const payload = create(ListAsksResponseSchema, {
        asks: selected.map(({ ask }) => ask),
        nextCursor,
        asOfSeqBySpaceUid: boundaries,
      });
      return {
        payload,
        fits: protoJsonSuccessResponseFrameByteLength(
          ListAsksResponseSchema,
          payload,
        ) <= maximumFrameBytes,
      };
    };
    const full = responseFor(page.length);
    if (full.fits) {
      return routedPayload(
        request.requestUid,
        ListAsksResponseSchema,
        full.payload,
      );
    }
    let low = 1;
    let high = entries.length > page.length
      ? page.length
      : page.length - 1;
    let fitting:
      | MessageShape<typeof ListAsksResponseSchema>
      | undefined;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = responseFor(middle);
      if (candidate.fits) {
        fitting = candidate.payload;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    if (fitting !== undefined) {
      return routedPayload(
        request.requestUid,
        ListAsksResponseSchema,
        fitting,
      );
    }
    return routedError(
      request.requestUid,
      protocolError(
        ErrorCode.RESOURCE_EXHAUSTED,
        "Ask page cannot fit max_frame_bytes",
      ),
    );
  }

  #getSecurityProfile(request: Request): RoutedRequest {
    return hcxGetSecurityProfile(this.#ctxValue(), request);
  }

  #getAutonomySession(request: Request): RoutedRequest {
    return hcxGetAutonomySession(this.#ctxValue(), request);
  }

  #listAutonomySessions(request: Request): RoutedRequest {
    return hcxListAutonomySessions(this.#ctxValue(), request);
  }

  #revokeAutonomySession(request: Request): RoutedRequest {
    return hcxRevokeAutonomySession(this.#ctxValue(), request);
  }

  #getPrincipal(request: Request): RoutedRequest {
    return hcxGetPrincipal(this.#ctxValue(), request);
  }

  #listPrincipals(request: Request): RoutedRequest {
    return hcxListPrincipals(this.#ctxValue(), request);
  }
  #getUsageAttribution(request: Request): RoutedRequest {
    return hcxGetUsageAttribution(this.#ctxValue(), request);
  }

  #listUsageAttributions(request: Request): RoutedRequest {
    const input = unpackRequest(request, ListUsageAttributionsRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    const invalid = validateUsageQuery(
      input.scope,
      input.occurredFromAt,
      input.occurredBeforeAt,
    );
    if (invalid !== undefined) return invalidPayload(request.requestUid, invalid);
    const pageSize = this.#usagePageSize(input.limit);
    if (typeof pageSize !== "number") {
      return routedError(request.requestUid, pageSize);
    }
    const allowed = this.#usageAllowedSpaceUids(input.scope!);
    if (!(allowed instanceof Set)) {
      return routedError(request.requestUid, allowed);
    }
    const filter = usageQueryBinding(
      input.scope!,
      input.occurredFromAt,
      input.occurredBeforeAt,
      input.includeSuperseded,
    );
    const authorizationBinding = usageAuthorizationBinding(
      this.#configuration.cursorKey,
      allowed,
    );
    let snapshotSequence: bigint | undefined;
    let after:
      | {
        occurredSeconds: bigint;
        occurredNanos: number;
        turnUid: string;
        revisionCount: number;
      }
      | undefined;
    if (input.cursor !== undefined) {
      const cursor = decodeCursor(this.#configuration.cursorKey, input.cursor);
      if (
        cursor instanceof Error || cursor.k !== "usage" ||
        cursor.p !== this.#session!.principal.principalUid ||
        cursor.r !== this.#session!.revision ||
        cursor.f !== filter || cursor.a !== authorizationBinding
      ) {
        return invalidPayload(request.requestUid, "cursor is invalid for this request");
      }
      snapshotSequence = BigInt(cursor.q);
      after = {
        occurredSeconds: BigInt(cursor.t),
        occurredNanos: cursor.n,
        turnUid: cursor.l,
        revisionCount: cursor.o,
      };
    }
    const page = this.#configuration.repository.listUsageAttributions({
      scope: input.scope!,
      ...(input.occurredFromAt === undefined
        ? {}
        : { occurredFromAt: input.occurredFromAt }),
      ...(input.occurredBeforeAt === undefined
        ? {}
        : { occurredBeforeAt: input.occurredBeforeAt }),
      includeSuperseded: input.includeSuperseded,
      allowedSpaceUids: allowed,
      limit: pageSize,
      ...(snapshotSequence === undefined ? {} : { snapshotSequence }),
      ...(after === undefined ? {} : { after }),
    });
    const nextCursor = page.next === undefined
      ? undefined
      : encodeCursor(this.#configuration.cursorKey, {
        v: 1,
        k: "usage",
        p: this.#session!.principal.principalUid,
        r: this.#session!.revision,
        q: page.snapshotSequence.toString(),
        f: filter,
        a: authorizationBinding,
        t: page.next.occurredSeconds.toString(),
        n: page.next.occurredNanos,
        l: page.next.turnUid,
        o: page.next.revisionCount,
      });
    return routedPayload(
      request.requestUid,
      ListUsageAttributionsResponseSchema,
      create(ListUsageAttributionsResponseSchema, {
        attributions: [...page.attributions],
        nextCursor,
      }),
    );
  }

  #getUsageTotals(request: Request): RoutedRequest {
    return hcxGetUsageTotals(this.#ctxValue(), request);
  }

  #usageAllowedSpaceUids(scope: UsageQueryScope): Set<string> | ProtocolError {
    return hcxUsageAllowedSpaceUids(this.#ctxValue(), scope);
  }

  #getSpace(request: Request): RoutedRequest {
    return hcxGetSpace(this.#ctxValue(), request);
  }

  #listSpaces(request: Request): RoutedRequest {
    const input = unpackRequest(request, ListSpacesRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    const statuses = [...input.statuses];
    if (
      statuses.some((status) =>
        status !== SpaceStatus.ACTIVE && status !== SpaceStatus.ARCHIVED
      ) || new Set(statuses).size !== statuses.length
    ) {
      return invalidPayload(
        request.requestUid,
        "statuses must be valid, duplicate-free SpaceStatus values",
      );
    }
    statuses.sort((left, right) => left - right);
    const effectiveStatuses = statuses.length === 0
      ? [SpaceStatus.ACTIVE]
      : statuses;
    const pageSize = this.#pageSize(input.limit);
    if (typeof pageSize !== "number") {
      return routedError(request.requestUid, pageSize);
    }
    const filter = effectiveStatuses.join(",");
    let after = "";
    if (input.cursor !== undefined) {
      const cursor = decodeCursor(this.#configuration.cursorKey, input.cursor);
      if (
        cursor instanceof Error || cursor.k !== "spaces" ||
        cursor.p !== this.#session!.principal.principalUid ||
        cursor.r !== this.#session!.revision || cursor.f !== filter
      ) {
        return invalidPayload(request.requestUid, "cursor is invalid for this request");
      }
      after = cursor.l;
    }
    const visible = this.#configuration.repository.listSpaces()
      .filter((space) =>
        space.spaceUid > after && effectiveStatuses.includes(space.status)
      )
      .filter((space) =>
        this.#authorize(GrantLevelValue.READ, { spaceUid: space.spaceUid }) ===
          undefined
      );
    const spaces = visible.slice(0, pageSize);
    const nextCursor = visible.length > spaces.length
      ? encodeCursor(this.#configuration.cursorKey, {
        v: 1,
        k: "spaces",
        p: this.#session!.principal.principalUid,
        r: this.#session!.revision,
        f: filter,
        l: spaces.at(-1)!.spaceUid,
      })
      : undefined;
    return routedPayload(
      request.requestUid,
      ListSpacesResponseSchema,
      create(ListSpacesResponseSchema, { spaces, nextCursor }),
    );
  }

  #updateSpace(request: Request): RoutedRequest {
    return hcxUpdateSpace(this.#ctxValue(), request);
  }

  #deleteSpace(request: Request): RoutedRequest {
    return hcxDeleteSpace(this.#ctxValue(), request);
  }

  #listParticipants(request: Request): RoutedRequest {
    const input = unpackRequest(request, ListParticipantsRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.spaceUid, "spc")) {
      return invalidPayload(request.requestUid, "space_uid is invalid");
    }
    const kinds = [...input.kinds];
    if (
      kinds.some((kind) =>
        ![
          ParticipantKind.HUMAN,
          ParticipantKind.HOSTED_AGENT,
          ParticipantKind.EXTERNAL_AGENT,
        ].includes(kind)
      ) || new Set(kinds).size !== kinds.length
    ) {
      return invalidPayload(
        request.requestUid,
        "kinds must be valid, duplicate-free ParticipantKind values",
      );
    }
    kinds.sort((left, right) => left - right);
    const pageSize = this.#pageSize(input.limit);
    if (typeof pageSize !== "number") {
      return routedError(request.requestUid, pageSize);
    }
    const space = this.#configuration.repository.findSpace(input.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    const denied = this.#authorize(GrantLevelValue.READ, { spaceUid: space.spaceUid });
    if (denied !== undefined) return routedError(request.requestUid, denied);
    const filter = `${kinds.join(",")}|${input.includeDeactivated ? 1 : 0}`;
    let after = "";
    if (input.cursor !== undefined) {
      const cursor = decodeCursor(this.#configuration.cursorKey, input.cursor);
      if (
        cursor instanceof Error || cursor.k !== "participants" ||
        cursor.p !== this.#session!.principal.principalUid ||
        cursor.s !== space.spaceUid || cursor.r !== this.#session!.revision ||
        cursor.f !== filter
      ) {
        return invalidPayload(request.requestUid, "cursor is invalid for this request");
      }
      after = cursor.l;
    }
    const matching = this.#configuration.repository.listParticipants(space.spaceUid)
      .filter((participant) =>
        participant.participantUid > after &&
        (kinds.length === 0 || kinds.includes(participant.kind)) &&
        (input.includeDeactivated || participant.deactivatedAt === undefined)
      );
    const participants = matching.slice(0, pageSize);
    const nextCursor = matching.length > participants.length
      ? encodeCursor(this.#configuration.cursorKey, {
        v: 1,
        k: "participants",
        p: this.#session!.principal.principalUid,
        s: space.spaceUid,
        r: this.#session!.revision,
        f: filter,
        l: participants.at(-1)!.participantUid,
      })
      : undefined;
    return routedPayload(
      request.requestUid,
      ListParticipantsResponseSchema,
      create(ListParticipantsResponseSchema, { participants, nextCursor }),
    );
  }

  #getThread(request: Request): RoutedRequest {
    return hcxGetThread(this.#ctxValue(), request);
  }

  #createThread(request: Request): RoutedRequest {
    return hcxCreateThread(this.#ctxValue(), request);
  }

  #updateThread(request: Request): RoutedRequest {
    return hcxUpdateThread(this.#ctxValue(), request);
  }

  #openConversationSnapshot(request: Request): RoutedRequest {
    return hcxOpenConversationSnapshot(this.#ctxValue(), request);
  }

  #listThreads(request: Request): RoutedRequest {
    const input = unpackRequest(request, ListThreadsRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.spaceUid, "spc")) {
      return invalidPayload(request.requestUid, "space_uid is invalid");
    }
    const statuses = [...input.statuses];
    if (
      statuses.some((status) =>
        ![ThreadStatus.ACTIVE, ThreadStatus.RESOLVED, ThreadStatus.ARCHIVED]
          .includes(status)
      ) || new Set(statuses).size !== statuses.length
    ) {
      return invalidPayload(
        request.requestUid,
        "statuses must be valid, duplicate-free ThreadStatus values",
      );
    }
    statuses.sort((left, right) => left - right);
    const filter = statuses.join(",");
    const capability = this.#session!.capabilities.get(
      capabilityKey(CORE_CONVERSATION, CORE_CONVERSATION_VERSION),
    )!;
    const maxPageSize = capability.limits.max_page_size;
    if (maxPageSize === undefined || maxPageSize <= 0n) {
      return routedError(
        request.requestUid,
        protocolError(ErrorCode.INTERNAL, "Host page limit is unavailable"),
      );
    }
    if (BigInt(input.limit) > maxPageSize) {
      return routedError(
        request.requestUid,
        protocolError(ErrorCode.RESOURCE_EXHAUSTED, "limit exceeds max_page_size"),
      );
    }
    const pageSize = input.limit === 0
      ? Number(maxPageSize < 50n ? maxPageSize : 50n)
      : input.limit;

    const space = this.#configuration.repository.findSpace(input.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    const denied = this.#authorize(GrantLevelValue.READ, { spaceUid: space.spaceUid });
    if (denied !== undefined) return routedError(request.requestUid, denied);

    let asOfSeq: bigint;
    let after = "";
    let snapshotBinding = input.snapshotCursor ?? "";
    if (input.cursor !== undefined) {
      const cursor = decodeCursor(this.#configuration.cursorKey, input.cursor);
      if (
        cursor instanceof Error || cursor.k !== "threads" ||
        cursor.p !== this.#session!.principal.principalUid ||
        cursor.s !== space.spaceUid || cursor.r !== this.#session!.revision ||
        cursor.f !== filter ||
        (input.snapshotCursor !== undefined && cursor.x !== input.snapshotCursor)
      ) {
        return invalidPayload(request.requestUid, "cursor is invalid for this request");
      }
      snapshotBinding = cursor.x;
      asOfSeq = BigInt(cursor.q);
      after = cursor.l;
    } else if (input.snapshotCursor !== undefined) {
      const cursor = decodeCursor(this.#configuration.cursorKey, input.snapshotCursor);
      if (
        cursor instanceof Error || cursor.k !== "snapshot" ||
        cursor.p !== this.#session!.principal.principalUid ||
        cursor.s !== space.spaceUid || cursor.r !== this.#session!.revision
      ) {
        return invalidPayload(
          request.requestUid,
          "snapshot_cursor is invalid for this request",
        );
      }
      asOfSeq = BigInt(cursor.q);
    } else {
      asOfSeq = this.#configuration.repository.lastSequence(space.spaceUid);
    }

    let historical: readonly MessageShape<typeof ThreadSchema>[];
    try {
      historical = this.#configuration.repository.threadsAt(space.spaceUid, asOfSeq);
    } catch (error) {
      if (
        error instanceof DurableLedgerInvariantError &&
        error.message.includes("snapshot sequence")
      ) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.FAILED_PRECONDITION,
            "snapshot history is no longer available",
          ),
        );
      }
      throw error;
    }
    const matching = historical.filter((thread) =>
      thread.threadUid > after &&
      (statuses.length === 0 || statuses.includes(thread.status))
    );
    const threads = matching.slice(0, pageSize);
    const hasMore = matching.length > threads.length;
    const nextCursor = hasMore
      ? encodeCursor(this.#configuration.cursorKey, {
        v: 1,
        k: "threads",
        p: this.#session!.principal.principalUid,
        s: space.spaceUid,
        r: this.#session!.revision,
        q: asOfSeq.toString(),
        x: snapshotBinding,
        f: filter,
        l: threads.at(-1)!.threadUid,
      })
      : undefined;
    return routedPayload(
      request.requestUid,
      ListThreadsResponseSchema,
      create(ListThreadsResponseSchema, { threads, nextCursor, asOfSeq }),
    );
  }

  #beginPtt(request: Request): RoutedRequest {
    const input = unpackRequest(request, BeginPttRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    const provenance = input.provenance;
    if (
      provenance === undefined ||
      !validUid(provenance.originatingClientUid, "cli") ||
      provenance.watchClientUid !== undefined ||
      provenance.sourceSurface === VoiceSourceSurface.UNSPECIFIED ||
      provenance.transcriptionEngineRef.length === 0 ||
      input.captureIdempotencyKey.length === 0 ||
      input.captureIdempotencyKey.includes("\0") ||
      (input.routingAnchorSpaceUid === undefined) !==
        (input.routingAnchorThreadUid === undefined) ||
      (input.routingAnchorSpaceUid !== undefined &&
        !validUid(input.routingAnchorSpaceUid, "spc")) ||
      (input.routingAnchorThreadUid !== undefined &&
        !validUid(input.routingAnchorThreadUid, "thr"))
    ) {
      return invalidPayload(request.requestUid, "BeginPtt request is invalid");
    }
    if (input.explicitRoute !== undefined) {
      const shapeError = this.#voiceRouteShapeError(input.explicitRoute);
      if (shapeError !== undefined) {
        return routedError(
          request.requestUid,
          this.#voiceRouteFailure(shapeError),
        );
      }
      if (input.explicitRoute.kind !== VoiceRouteKind.CONCIERGE) {
        const stateError = this.#voiceRouteStateError(input.explicitRoute);
        if (stateError !== undefined) {
          return routedError(request.requestUid, this.#voiceRouteFailure(stateError));
        }
      }
    }
    const denied = this.#authorize(
      GrantLevelValue.WRITE,
      input.explicitRoute === undefined
        ? { hostWide: true }
        : { spaceUid: input.explicitRoute.spaceUid },
      PROFILE_VOICE,
    );
    if (denied !== undefined) return routedError(request.requestUid, denied);
    if (
      input.explicitRoute?.kind === VoiceRouteKind.CONCIERGE
    ) {
      const stateError = this.#voiceRouteStateError(input.explicitRoute);
      if (stateError !== undefined) {
        return routedError(request.requestUid, this.#voiceRouteFailure(stateError));
      }
    }

    const idempotency = {
      principalUid: this.#session!.principal.principalUid,
      method: METHODS.beginPtt,
      key: voiceCaptureIdempotencyKey(
        provenance.originatingClientUid,
        input.captureIdempotencyKey,
      ),
      requestBytes: canonicalBeginPttRequestBytes(input),
    };
    const replay = this.#configuration.repository.beginPttIdempotencyResult(
      idempotency,
    );
    if (replay !== undefined) {
      return routedPayload(request.requestUid, BeginPttResponseSchema, replay);
    }
    const current = this.#configuration.repository.findVoiceCallByCaptureIdentity(
      this.#session!.principal.principalUid,
      provenance.originatingClientUid,
      input.captureIdempotencyKey,
    );
    if (
      current !== undefined &&
      (
        current.participantUid !== this.#session!.participant.participantUid ||
        current.provenance === undefined ||
        !equals(VoiceCaptureProvenanceSchema, current.provenance, provenance) ||
        (current.route !== undefined && input.explicitRoute !== undefined &&
          !equals(VoiceRouteSchema, current.route, input.explicitRoute)) ||
        (current.routingAnchorSpaceUid !== undefined &&
          input.routingAnchorSpaceUid !== undefined &&
          current.routingAnchorSpaceUid !== input.routingAnchorSpaceUid) ||
        (current.routingAnchorThreadUid !== undefined &&
          input.routingAnchorThreadUid !== undefined &&
          current.routingAnchorThreadUid !== input.routingAnchorThreadUid)
      )
    ) {
      return invalidPayload(request.requestUid, "voice capture identity conflicts");
    }
    const now = this.#configuration.clock?.() ?? new Date();
    const at = timestamp(now);
    const call = create(VoiceCallSchema, {
      callUid: current?.callUid ?? this.#configuration.uid("call"),
      principalUid: this.#session!.principal.principalUid,
      participantUid: this.#session!.participant.participantUid,
      state: VoiceCallState.CAPTURING,
      provenance: clone(VoiceCaptureProvenanceSchema, provenance),
      route: input.explicitRoute === undefined
        ? undefined
        : clone(VoiceRouteSchema, input.explicitRoute),
      captureIdempotencyKey: input.captureIdempotencyKey,
      createdAt: current?.createdAt === undefined
        ? clone(TimestampSchema, at)
        : clone(TimestampSchema, current.createdAt),
      updatedAt: clone(TimestampSchema, at),
      routingAnchorSpaceUid: input.routingAnchorSpaceUid,
      routingAnchorThreadUid: input.routingAnchorThreadUid,
    });
    const response = create(BeginPttResponseSchema, {
      call,
      limits: this.#voiceLimits(),
    });
    try {
      const result = this.#configuration.repository.beginPttIdempotent(
        call,
        response,
        idempotency,
      );
      return routedPayload(
        request.requestUid,
        BeginPttResponseSchema,
        result.response,
      );
    } catch (error) {
      if (error instanceof DurableLedgerInvariantError) {
        return routedError(
          request.requestUid,
          protocolError(ErrorCode.INVALID_ARGUMENT, error.message),
        );
      }
      throw error;
    }
  }

  #commitPtt(request: Request): RoutedRequest {
    const input = unpackRequest(request, CommitPttRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    const provenance = input.provenance;
    const limits = this.#configuration.repository.voiceStorageLimits();
    const candidateKeys = input.clientRouteCandidates.map((candidate) =>
      candidate.optionKey
    );
    if (
      provenance === undefined ||
      !validUid(provenance.originatingClientUid, "cli") ||
      provenance.watchClientUid !== undefined ||
      provenance.sourceSurface === VoiceSourceSurface.UNSPECIFIED ||
      provenance.transcriptionEngineRef.length === 0 ||
      input.captureIdempotencyKey.length === 0 ||
      input.captureIdempotencyKey.includes("\0") ||
      candidateKeys.some((key) => key.length === 0) ||
      new Set(candidateKeys).size !== candidateKeys.length ||
      (input.callUid !== undefined && !validUid(input.callUid, "call")) ||
      (input.routingAnchorSpaceUid === undefined) !==
        (input.routingAnchorThreadUid === undefined) ||
      (input.routingAnchorSpaceUid !== undefined &&
        !validUid(input.routingAnchorSpaceUid, "spc")) ||
      (input.routingAnchorThreadUid !== undefined &&
        !validUid(input.routingAnchorThreadUid, "thr"))
    ) {
      return invalidPayload(request.requestUid, "CommitPtt request is invalid");
    }
    if (voiceTranscriptIsEmpty(input.finalTranscript)) {
      return routedError(
        request.requestUid,
        this.#withVoiceFailure(
          protocolError(ErrorCode.INVALID_ARGUMENT, "final transcript is empty"),
          VoiceFailureReason.EMPTY_TRANSCRIPT,
        ),
      );
    }
    if (
      new TextEncoder().encode(input.finalTranscript).byteLength >
        limits.maxFinalTranscriptBytes
    ) {
      return routedError(
        request.requestUid,
        this.#withVoiceFailure(
          protocolError(ErrorCode.INVALID_ARGUMENT, "final transcript exceeds capture limit"),
          VoiceFailureReason.CAPTURE_LIMIT_EXCEEDED,
        ),
      );
    }
    if (input.clientRouteCandidates.length > limits.maxRouteCandidateCount) {
      return routedError(
        request.requestUid,
        this.#withVoiceFailure(
          protocolError(ErrorCode.INVALID_ARGUMENT, "route candidate count exceeds capture limit"),
          VoiceFailureReason.CAPTURE_LIMIT_EXCEEDED,
        ),
      );
    }
    const idempotency = {
      principalUid: this.#session!.principal.principalUid,
      method: METHODS.commitPtt,
      key: voiceCaptureIdempotencyKey(
        provenance.originatingClientUid,
        input.captureIdempotencyKey,
      ),
      requestBytes: canonicalCommitPttRequestBytes(input),
    };
    const current = this.#configuration.repository.findVoiceCallByCaptureIdentity(
      this.#session!.principal.principalUid,
      provenance.originatingClientUid,
      input.captureIdempotencyKey,
    );
    if (
      current !== undefined &&
      (
        current.participantUid !== this.#session!.participant.participantUid ||
        current.provenance === undefined ||
        !equals(VoiceCaptureProvenanceSchema, current.provenance, provenance) ||
        (input.callUid !== undefined && input.callUid !== current.callUid)
      )
    ) {
      return invalidPayload(request.requestUid, "voice capture identity conflicts");
    }
    if (current === undefined && input.callUid !== undefined) {
      return invalidPayload(
        request.requestUid,
        "call_uid does not identify this voice capture",
      );
    }
    let replay: MessageShape<typeof CommitPttResponseSchema> | undefined;
    try {
      replay = this.#configuration.repository.commitPttIdempotencyResult(
        idempotency,
      );
    } catch (error) {
      if (error instanceof DurableLedgerInvariantError) {
        if (
          error.message === "idempotency key was already used with a different request" &&
          current?.state === VoiceCallState.AWAITING_ROUTE &&
          current.routingAnchorSpaceUid !== undefined
        ) {
          const voiceDenied = this.#authorize(
            GrantLevelValue.WRITE,
            { hostWide: true },
            PROFILE_VOICE,
          );
          if (voiceDenied !== undefined) {
            return routedError(request.requestUid, voiceDenied);
          }
          const askDenied = this.#authorize(
            GrantLevelValue.WRITE,
            { spaceUid: current.routingAnchorSpaceUid },
            CORE_ASKS,
          );
          if (askDenied !== undefined) {
            return routedError(request.requestUid, askDenied);
          }
          return routedError(
            request.requestUid,
            this.#withVoiceFailure(
              protocolError(ErrorCode.INVALID_ARGUMENT, "idempotency key conflicts"),
              VoiceFailureReason.ROUTE_CONFIRMATION_REQUIRED,
            ),
          );
        }
        if (
          error.message === "idempotency key was already used with a different request" &&
          current !== undefined &&
          (
            current.state === VoiceCallState.COMMITTED ||
            current.state === VoiceCallState.COMPLETED
          ) &&
          current.route !== undefined
        ) {
          const voiceDenied = this.#authorize(
            GrantLevelValue.WRITE,
            { spaceUid: current.route.spaceUid },
            PROFILE_VOICE,
          );
          if (voiceDenied !== undefined) {
            return routedError(request.requestUid, voiceDenied);
          }
          const conversationDenied = this.#authorize(
            GrantLevelValue.WRITE,
            { spaceUid: current.route.spaceUid },
          );
          if (conversationDenied !== undefined) {
            return routedError(request.requestUid, conversationDenied);
          }
          return routedError(
            request.requestUid,
            this.#withVoiceFailure(
              protocolError(ErrorCode.INVALID_ARGUMENT, "idempotency key conflicts"),
              VoiceFailureReason.CALL_ALREADY_COMMITTED,
            ),
          );
        }
        return routedError(
          request.requestUid,
          protocolError(ErrorCode.INVALID_ARGUMENT, "idempotency key conflicts"),
        );
      }
      throw error;
    }
    if (replay !== undefined) {
      const replayRoute = replay.call?.route;
      if (replayRoute === undefined) {
        if (
          replay.call?.state === VoiceCallState.AWAITING_ROUTE &&
          replay.routingAsk !== undefined &&
          replay.call.routingAnchorSpaceUid !== undefined
        ) {
          const voiceDenied = this.#authorize(
            GrantLevelValue.WRITE,
            { hostWide: true },
            PROFILE_VOICE,
          );
          if (voiceDenied !== undefined) {
            return routedError(request.requestUid, voiceDenied);
          }
          const askDenied = this.#authorize(
            GrantLevelValue.WRITE,
            { spaceUid: replay.call.routingAnchorSpaceUid },
            CORE_ASKS,
          );
          if (askDenied !== undefined) {
            return routedError(request.requestUid, askDenied);
          }
          return routedPayload(
            request.requestUid,
            CommitPttResponseSchema,
            replay,
          );
        }
        return routedError(
          request.requestUid,
          protocolError(ErrorCode.INTERNAL, "stored VoiceCall route is missing"),
        );
      }
      const voiceDenied = this.#authorize(
        GrantLevelValue.WRITE,
        { spaceUid: replayRoute.spaceUid },
        PROFILE_VOICE,
      );
      if (voiceDenied !== undefined) {
        return routedError(request.requestUid, voiceDenied);
      }
      const conversationDenied = this.#authorize(
        GrantLevelValue.WRITE,
        { spaceUid: replayRoute.spaceUid },
      );
      if (conversationDenied !== undefined) {
        return routedError(request.requestUid, conversationDenied);
      }
      return routedPayload(
        request.requestUid,
        CommitPttResponseSchema,
        replay,
      );
    }
    if (current?.state === VoiceCallState.CANCELLED) {
      return routedError(
        request.requestUid,
        protocolError(ErrorCode.FAILED_PRECONDITION, "VoiceCall is cancelled"),
      );
    }
    if (
      current !== undefined &&
      (
        (current.route !== undefined && input.explicitRoute !== undefined &&
          !equals(VoiceRouteSchema, current.route, input.explicitRoute)) ||
        (current.routingAnchorSpaceUid !== undefined &&
          current.routingAnchorSpaceUid !== input.routingAnchorSpaceUid) ||
        (current.routingAnchorThreadUid !== undefined &&
          current.routingAnchorThreadUid !== input.routingAnchorThreadUid)
      )
    ) {
      return invalidPayload(
        request.requestUid,
        "voice capture route or anchor conflicts",
      );
    }
    if (input.routingAnchorSpaceUid !== undefined) {
      const anchorDenied = this.#authorize(
        GrantLevelValue.READ,
        { spaceUid: input.routingAnchorSpaceUid },
      );
      if (anchorDenied !== undefined) {
        return routedError(request.requestUid, anchorDenied);
      }
      const anchorError = this.#voiceAnchorError(
        input.routingAnchorSpaceUid,
        input.routingAnchorThreadUid!,
      );
      if (anchorError !== undefined) {
        return routedError(
          request.requestUid,
          this.#withVoiceFailure(
            anchorError,
            VoiceFailureReason.ROUTE_ANCHOR_REQUIRED,
          ),
        );
      }
    }
    let route = input.explicitRoute ?? current?.route;
    if (route === undefined && input.clientRouteCandidates.length === 1) {
      const candidate = input.clientRouteCandidates[0]!;
      try {
        const canonical = canonicalVoiceRouteConfirmation(
          current?.callUid ?? this.#configuration.uid("call"),
          [candidate],
        );
        route = clone(
          VoiceRouteSchema,
          canonical.candidates[0]!.route!,
        );
      } catch {
        return invalidPayload(
          request.requestUid,
          "voice route candidate identity is invalid",
        );
      }
    }
    if (route === undefined) {
      if (
        input.clientRouteCandidates.length < 2 ||
        input.routingAnchorSpaceUid === undefined ||
        input.routingAnchorThreadUid === undefined
      ) {
        return routedError(
          request.requestUid,
          this.#withVoiceFailure(
            protocolError(
              ErrorCode.INVALID_ARGUMENT,
              "voice routing requires an explicit route or anchored candidates",
            ),
            VoiceFailureReason.ROUTE_ANCHOR_REQUIRED,
          ),
        );
      }
      if (
        !this.#hasCapability(CORE_ASKS, CORE_ASKS_VERSION) ||
        this.#configuration.voiceRoutingControllerParticipantUid === undefined
      ) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.CAPABILITY_UNAVAILABLE,
            "voice route confirmation runtime is unavailable",
          ),
        );
      }
      if (input.clientRouteCandidates.some((candidate) =>
        [...candidate.label].length === 0 ||
        [...candidate.label].length > 48 ||
        [...candidate.reason].length > 200
      )) {
        return invalidPayload(
          request.requestUid,
          "voice route candidate display text is invalid",
        );
      }
      for (const candidate of input.clientRouteCandidates) {
        if (candidate.route === undefined) {
          return invalidPayload(
            request.requestUid,
            "voice route candidate is missing its route",
          );
        }
        const candidateShapeError = this.#voiceRouteShapeError(candidate.route);
        if (candidateShapeError !== undefined) {
          return routedError(
            request.requestUid,
            this.#voiceRouteFailure(candidateShapeError),
          );
        }
        if (candidate.route.kind !== VoiceRouteKind.CONCIERGE) {
          const candidateStateError = this.#voiceRouteStateError(candidate.route);
          if (candidateStateError !== undefined) {
            return routedError(
              request.requestUid,
              this.#voiceRouteFailure(candidateStateError),
            );
          }
        }
        const candidateVoiceDenied = this.#authorize(
          GrantLevelValue.WRITE,
          { spaceUid: candidate.route.spaceUid },
          PROFILE_VOICE,
        );
        if (candidateVoiceDenied !== undefined) {
          return routedError(request.requestUid, candidateVoiceDenied);
        }
        const candidateConversationDenied = this.#authorize(
          GrantLevelValue.WRITE,
          { spaceUid: candidate.route.spaceUid },
        );
        if (candidateConversationDenied !== undefined) {
          return routedError(request.requestUid, candidateConversationDenied);
        }
        if (candidate.route.kind === VoiceRouteKind.CONCIERGE) {
          const candidateStateError = this.#voiceRouteStateError(candidate.route);
          if (candidateStateError !== undefined) {
            return routedError(
              request.requestUid,
              this.#voiceRouteFailure(candidateStateError),
            );
          }
        }
      }
      const preRouteVoiceDenied = this.#authorize(
        GrantLevelValue.WRITE,
        { hostWide: true },
        PROFILE_VOICE,
      );
      if (preRouteVoiceDenied !== undefined) {
        return routedError(request.requestUid, preRouteVoiceDenied);
      }
      const askDenied = this.#authorize(
        GrantLevelValue.WRITE,
        { spaceUid: input.routingAnchorSpaceUid },
        CORE_ASKS,
      );
      if (askDenied !== undefined) {
        return routedError(request.requestUid, askDenied);
      }
      const concierge = this.#configuration.repository.participantInSpace(
        input.routingAnchorSpaceUid,
        this.#configuration.voiceRoutingControllerParticipantUid,
      );
      if (
        concierge === undefined ||
        concierge.kind !== ParticipantKind.HOSTED_AGENT ||
        concierge.deactivatedAt !== undefined ||
        concierge.participantUid === this.#session!.participant.participantUid
      ) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.FAILED_PRECONDITION,
            "voice routing requires an independent active Concierge controller in the anchor Space",
          ),
        );
      }
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const now = this.#configuration.clock?.() ?? new Date();
        const at = timestamp(now);
        const callUid = current?.callUid ?? this.#configuration.uid("call");
        let confirmation;
        try {
          confirmation = canonicalVoiceRouteConfirmation(
            callUid,
            input.clientRouteCandidates,
          );
        } catch {
          return invalidPayload(
            request.requestUid,
            "voice route candidate identity is invalid",
          );
        }
        const call = create(VoiceCallSchema, {
          callUid,
          principalUid: this.#session!.principal.principalUid,
          participantUid: this.#session!.participant.participantUid,
          state: VoiceCallState.AWAITING_ROUTE,
          provenance: clone(VoiceCaptureProvenanceSchema, provenance),
          routingAskUid: this.#configuration.uid("ask"),
          captureIdempotencyKey: input.captureIdempotencyKey,
          createdAt: current?.createdAt === undefined
            ? clone(TimestampSchema, at)
            : clone(TimestampSchema, current.createdAt),
          updatedAt: clone(TimestampSchema, at),
          routingAnchorSpaceUid: input.routingAnchorSpaceUid,
          routingAnchorThreadUid: input.routingAnchorThreadUid,
        });
        try {
          const result = this.#configuration.repository
            .commitPttAwaitingRouteIdempotent(
              call,
              confirmation,
              concierge.participantUid,
              idempotency,
            );
          if (!result.replayed && result.response.routingAsk !== undefined) {
            this.#configuration.askMutationController?.adoptAskDeadline?.(
              result.response.routingAsk,
            );
          }
          return routedPayload(
            request.requestUid,
            CommitPttResponseSchema,
            result.response,
          );
        } catch (error) {
          if (
            error instanceof DurableLedgerInvariantError &&
            /UNIQUE constraint failed: (?:voice_calls\.call_uid|asks\.ask_uid)/
              .test(error.message) &&
            attempt < 3
          ) {
            continue;
          }
          if (error instanceof DurableLedgerInvariantError) {
            return routedError(
              request.requestUid,
              protocolError(ErrorCode.INVALID_ARGUMENT, error.message),
            );
          }
          throw error;
        }
      }
      throw new DurableLedgerInvariantError(
        "Host voice route uid collision retry was exhausted",
      );
    }
    const routeShapeError = this.#voiceRouteShapeError(route);
    if (routeShapeError !== undefined) {
      return routedError(
        request.requestUid,
        this.#voiceRouteFailure(routeShapeError),
      );
    }
    if (route.kind !== VoiceRouteKind.CONCIERGE) {
      const routeStateError = this.#voiceRouteStateError(route);
      if (routeStateError !== undefined) {
        return routedError(request.requestUid, this.#voiceRouteFailure(routeStateError));
      }
    }
    const voiceDenied = this.#authorize(
      GrantLevelValue.WRITE,
      { spaceUid: route.spaceUid },
      PROFILE_VOICE,
    );
    if (voiceDenied !== undefined) {
      return routedError(request.requestUid, voiceDenied);
    }
    const conversationDenied = this.#authorize(
      GrantLevelValue.WRITE,
      { spaceUid: route.spaceUid },
    );
    if (conversationDenied !== undefined) {
      return routedError(request.requestUid, conversationDenied);
    }
    if (route.kind === VoiceRouteKind.CONCIERGE) {
      const routeStateError = this.#voiceRouteStateError(route);
      if (routeStateError !== undefined) {
        return routedError(request.requestUid, this.#voiceRouteFailure(routeStateError));
      }
    }
    const budgetAdmissionEnabled =
      this.#configuration.serverHello.capabilities.some((capability) =>
        capability.name === CORE_BUDGETS &&
        capability.version === CORE_BUDGETS_VERSION
      );
    if (budgetAdmissionEnabled) {
      const controller = this.#configuration.repository.participantInSpace(
        route.spaceUid,
        this.#configuration.budgetControllerParticipantUid!,
      );
      if (
        controller === undefined ||
        controller.kind !== ParticipantKind.HOSTED_AGENT ||
        controller.deactivatedAt !== undefined ||
        route.targetParticipantUids.includes(controller.participantUid)
      ) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.FAILED_PRECONDITION,
            "Budget admission requires an independent active hosted controller admitted to the Space",
          ),
        );
      }
    }

    const reply = route.replyToTurnUid === undefined
      ? undefined
      : this.#configuration.repository.findTurnView(route.replyToTurnUid)?.turn;
    const targets = route.targetParticipantUids.map((participantUid) =>
      this.#configuration.repository.participantInSpace(
        route.spaceUid,
        participantUid,
      )!
    );
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const dispatchUid = this.#configuration.uid("dsp");
      const inputTurnUid = this.#configuration.uid("trn");
      const targetTurnUids = targets.map(() => this.#configuration.uid("trn"));
      const now = this.#configuration.clock?.() ?? new Date();
      const createdAt = timestamp(now);
      const rootTurnUid = reply?.rootTurnUid ?? inputTurnUid;
      const inputTurn = create(TurnSchema, {
        turnUid: inputTurnUid,
        spaceUid: route.spaceUid,
        threadUid: route.threadUid,
        participantUid: this.#session!.participant.participantUid,
        dispatchUid,
        rootTurnUid,
        replyToTurnUid: reply?.turnUid,
        status: TurnStatus.COMPLETED,
        parts: [create(ContentPartSchema, {
          part: {
            case: "text",
            value: create(TextPartSchema, { text: input.finalTranscript }),
          },
        })],
        createdAt,
        completedAt: clone(TimestampSchema, createdAt),
      });
      const targetTurns = targets.map((participant, index) =>
        create(TurnSchema, {
          turnUid: targetTurnUids[index]!,
          spaceUid: route.spaceUid,
          threadUid: route.threadUid,
          participantUid: participant.participantUid,
          dispatchUid,
          rootTurnUid,
          replyToTurnUid: inputTurnUid,
          status: TurnStatus.QUEUED,
          createdAt: clone(TimestampSchema, createdAt),
        })
      );
      const dispatch = create(DispatchSchema, {
        dispatchUid,
        spaceUid: route.spaceUid,
        threadUid: route.threadUid,
        inputTurnUid,
        status: targetTurns.length === 0
          ? DispatchStatus.COMPLETED
          : DispatchStatus.RUNNING,
        targets: targetTurns.map((turn) => create(DispatchTargetSchema, {
          participantUid: turn.participantUid,
          turnUid: turn.turnUid,
          turnStatus: turn.status,
        })),
        createdAt: clone(TimestampSchema, createdAt),
        completedAt: targetTurns.length === 0
          ? clone(TimestampSchema, createdAt)
          : undefined,
      });
      const call = create(VoiceCallSchema, {
        callUid: current?.callUid ?? this.#configuration.uid("call"),
        principalUid: this.#session!.principal.principalUid,
        participantUid: this.#session!.participant.participantUid,
        state: VoiceCallState.COMMITTED,
        provenance: clone(VoiceCaptureProvenanceSchema, provenance),
        route: clone(VoiceRouteSchema, route),
        dispatchUid,
        inputTurnUid,
        captureIdempotencyKey: input.captureIdempotencyKey,
        createdAt: current?.createdAt === undefined
          ? clone(TimestampSchema, createdAt)
          : clone(TimestampSchema, current.createdAt),
        updatedAt: clone(TimestampSchema, createdAt),
        routingAnchorSpaceUid: input.routingAnchorSpaceUid,
        routingAnchorThreadUid: input.routingAnchorThreadUid,
      });
      const response = create(CommitPttResponseSchema, { call });
      const append = {
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "dispatchCreated" as const,
            value: create(DispatchCreatedSchema, {
              dispatch,
              inputTurn,
              targetTurns,
            }),
          },
        }),
        participantUid: this.#session!.participant.participantUid,
        emittedAt: now,
      };
      try {
        const dispatchResponse = create(CreateDispatchResponseSchema, { dispatch });
        const result = budgetAdmissionEnabled
          ? this.#configuration.repository.commitBudgetAdmittedPttIdempotent(
            route.spaceUid,
            append,
            dispatchResponse,
            call,
            response,
            idempotency,
            {
              askUid: this.#configuration.uid("ask"),
              controllerParticipantUid:
                this.#configuration.budgetControllerParticipantUid!,
            },
          )
          : this.#configuration.repository.budgetAdmissionRuntimeAvailable()
          ? this.#configuration.repository.commitUsageAdmittedPttIdempotent(
            route.spaceUid,
            append,
            dispatchResponse,
            call,
            response,
            idempotency,
          )
          : this.#configuration.repository.commitPttIdempotent(
            route.spaceUid,
            append,
            dispatchResponse,
            call,
            response,
            idempotency,
          );
        return routedPayload(
          request.requestUid,
          CommitPttResponseSchema,
          result.response,
        );
      } catch (error) {
        if (
          error instanceof DurableLedgerInvariantError &&
          /UNIQUE constraint failed: (?:voice_calls\.call_uid|dispatches\.dispatch_uid|turns\.turn_uid|asks\.ask_uid)/
            .test(error.message) &&
          attempt < 3
        ) {
          continue;
        }
        if (error instanceof DurableLedgerInvariantError) {
          const stateConflict = error.message.includes("transition");
          return routedError(
            request.requestUid,
            protocolError(
              stateConflict
                ? ErrorCode.FAILED_PRECONDITION
                : ErrorCode.INVALID_ARGUMENT,
              error.message,
            ),
          );
        }
        throw error;
      }
    }
    throw new DurableLedgerInvariantError("Host uid collision retry was exhausted");
  }

  #cancelPtt(request: Request): RoutedRequest {
    return hcxCancelPtt(this.#ctxValue(), request);
  }

  #getVoiceCall(request: Request): RoutedRequest {
    return hcxGetVoiceCall(this.#ctxValue(), request);
  }

  #voiceLimits() {
    const limits = this.#configuration.repository.voiceStorageLimits();
    return create(VoiceLimitsSchema, {
      maxCaptureDurationMs: BigInt(limits.maxCaptureDurationMilliseconds),
      maxRawAudioBytes: BigInt(limits.maxRawAudioBytes),
      maxOfflineAudioRetentionMs:
        BigInt(limits.maxOfflineAudioRetentionMilliseconds),
      maxFinalTranscriptBytes: BigInt(limits.maxFinalTranscriptBytes),
      maxRouteCandidateCount: limits.maxRouteCandidateCount,
      maxSpokenTextScalarCount: limits.maxSpokenTextScalarCount,
      maxStreamedAudioBytes: BigInt(limits.maxStreamedAudioBytes),
      maxStreamedAudioDurationMs:
        BigInt(limits.maxStreamedAudioDurationMilliseconds),
    });
  }

  #voiceAnchorError(spaceUid: string, threadUid: string): ProtocolError | undefined {
    return hcxVoiceAnchorError(this.#ctxValue(), spaceUid, threadUid);
  }

  #withVoiceFailure(error: ProtocolError, reason: VoiceFailureReason): ProtocolError {
    return hcxWithVoiceFailure(this.#ctxValue(), error, reason);
  }

  #voiceRouteFailure(error: ProtocolError): ProtocolError {
    return hcxVoiceRouteFailure(this.#ctxValue(), error);
  }

  #voiceRouteShapeError(route: MessageShape<typeof VoiceRouteSchema>): ProtocolError | undefined {
    return hcxVoiceRouteShapeError(this.#ctxValue(), route);
  }

  #voiceRouteStateError(
    route: MessageShape<typeof VoiceRouteSchema>,
    actingParticipantUid = this.#session!.participant.participantUid,
  ): ProtocolError | undefined {
    if (
      route.kind === VoiceRouteKind.CONCIERGE &&
      this.#configuration.voiceRoutingControllerParticipantUid === undefined
    ) {
      return protocolError(
        ErrorCode.CAPABILITY_UNAVAILABLE,
        "Concierge voice routing is unavailable on this Host",
      );
    }
    if (
      route.kind === VoiceRouteKind.CONCIERGE &&
      route.targetParticipantUids[0] !==
        this.#configuration.voiceRoutingControllerParticipantUid
    ) {
      return protocolError(ErrorCode.INVALID_ARGUMENT, "voice route is invalid");
    }
    const space = this.#configuration.repository.findSpace(route.spaceUid);
    if (space === undefined) {
      return protocolError(ErrorCode.NOT_FOUND, "Space not found");
    }
    if (space.status !== SpaceStatus.ACTIVE) {
      return protocolError(ErrorCode.FAILED_PRECONDITION, "Space is not active");
    }
    const thread = this.#configuration.repository.findThread(route.threadUid);
    if (thread === undefined) {
      return protocolError(ErrorCode.NOT_FOUND, "Thread not found");
    }
    if (thread.spaceUid !== route.spaceUid || thread.status !== ThreadStatus.ACTIVE) {
      return protocolError(
        ErrorCode.INVALID_ARGUMENT,
        "voice route Thread is invalid for the Space",
      );
    }
    if (
      this.#configuration.repository.participantInSpace(
        route.spaceUid,
        actingParticipantUid,
      ) === undefined
    ) {
      return protocolError(
        ErrorCode.FAILED_PRECONDITION,
        "acting Participant is not admitted to the Space",
      );
    }
    if (route.kind === VoiceRouteKind.CONCIERGE) {
      const controller = this.#configuration.repository.participantInSpace(
        route.spaceUid,
        route.targetParticipantUids[0]!,
      );
      if (
        controller === undefined ||
        controller.kind !== ParticipantKind.HOSTED_AGENT ||
        !validUid(controller.principalUid ?? "", "pri") ||
        controller.deactivatedAt !== undefined ||
        controller.participantUid === actingParticipantUid
      ) {
        return protocolError(
          ErrorCode.FAILED_PRECONDITION,
          "voice routing requires an independent active Concierge controller in the route Space",
        );
      }
    }
    if (route.kind === VoiceRouteKind.DISPATCH) {
      for (const participantUid of route.targetParticipantUids) {
        const participant = this.#configuration.repository.participantInSpace(
          route.spaceUid,
          participantUid,
        );
        if (
          participant === undefined ||
          participant.kind !== ParticipantKind.HOSTED_AGENT ||
          !validUid(participant.principalUid ?? "", "pri") ||
          participant.deactivatedAt !== undefined
        ) {
          return protocolError(
            ErrorCode.FAILED_PRECONDITION,
            "voice route target is not an active hosted agent",
          );
        }
      }
    }
    if (route.replyToTurnUid !== undefined) {
      const reply = this.#configuration.repository.findTurnView(
        route.replyToTurnUid,
      )?.turn;
      if (
        reply === undefined ||
        reply.spaceUid !== route.spaceUid ||
        reply.threadUid !== route.threadUid
      ) {
        return protocolError(
          ErrorCode.INVALID_ARGUMENT,
          "voice route reply Turn is invalid",
        );
      }
    }
    return undefined;
  }

  #createDispatch(request: Request): RoutedRequest {
    return hcxCreateDispatch(this.#ctxValue(), request);
  }

  #regenerateTurn(request: Request): RoutedRequest {
    return hcxRegenerateTurn(this.#ctxValue(), request);
  }

  #getTurn(request: Request): RoutedRequest {
    return hcxGetTurn(this.#ctxValue(), request);
  }

  #getDispatch(request: Request): RoutedRequest {
    return hcxGetDispatch(this.#ctxValue(), request);
  }

  #listTurns(request: Request): RoutedRequest {
    const input = unpackRequest(request, ListTurnsRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.spaceUid, "spc")) {
      return invalidPayload(request.requestUid, "space_uid is invalid");
    }
    if (
      input.order !== ListTurnsRequest_ListOrder.ASC &&
      input.order !== ListTurnsRequest_ListOrder.DESC
    ) {
      return invalidPayload(request.requestUid, "order must be ASC or DESC");
    }
    const statuses = [...input.statuses];
    if (
      statuses.some((status) =>
        ![
          TurnStatus.QUEUED,
          TurnStatus.RUNNING,
          TurnStatus.COMPLETED,
          TurnStatus.FAILED,
          TurnStatus.CANCELLED,
          TurnStatus.REJECTED,
        ].includes(status)
      ) || new Set(statuses).size !== statuses.length
    ) {
      return invalidPayload(
        request.requestUid,
        "statuses must be valid, duplicate-free TurnStatus values",
      );
    }
    statuses.sort((left, right) => left - right);
    const optionalUids: Array<[string | undefined, string, string]> = [
      [input.participantUid, "prt", "participant_uid"],
      [input.dispatchUid, "dsp", "dispatch_uid"],
      [input.rootTurnUid, "trn", "root_turn_uid"],
      [input.threadUid, "thr", "thread_uid"],
    ];
    for (const [value, prefix, label] of optionalUids) {
      if (value !== undefined && !validUid(value, prefix)) {
        return invalidPayload(request.requestUid, `${label} is invalid`);
      }
    }
    if (
      input.annotatedWith !== undefined &&
      input.annotatedWith !== AnnotationKind.PIN &&
      input.annotatedWith !== AnnotationKind.REACTION
    ) {
      return invalidPayload(request.requestUid, "annotated_with is invalid");
    }
    const pageSize = this.#pageSize(input.limit);
    if (typeof pageSize !== "number") {
      return routedError(request.requestUid, pageSize);
    }
    const space = this.#configuration.repository.findSpace(input.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    const denied = this.#authorize(GrantLevelValue.READ, { spaceUid: space.spaceUid });
    if (denied !== undefined) return routedError(request.requestUid, denied);
    const filter = JSON.stringify([
      input.order,
      input.participantUid ?? "",
      input.dispatchUid ?? "",
      input.rootTurnUid ?? "",
      statuses,
      input.annotatedWith ?? 0,
      input.threadUid ?? "",
    ]);
    let asOfSeq: bigint;
    let snapshotBinding = input.snapshotCursor ?? "";
    let pageCursor: TurnPageCursor | undefined;
    if (input.cursor !== undefined) {
      const cursor = decodeCursor(this.#configuration.cursorKey, input.cursor);
      if (
        cursor instanceof Error || cursor.k !== "turns" ||
        cursor.p !== this.#session!.principal.principalUid ||
        cursor.s !== space.spaceUid || cursor.r !== this.#session!.revision ||
        cursor.f !== filter ||
        (input.snapshotCursor !== undefined && cursor.x !== input.snapshotCursor)
      ) {
        return invalidPayload(request.requestUid, "cursor is invalid for this request");
      }
      pageCursor = cursor;
      snapshotBinding = cursor.x;
      asOfSeq = BigInt(cursor.q);
    } else if (input.snapshotCursor !== undefined) {
      const cursor = decodeCursor(this.#configuration.cursorKey, input.snapshotCursor);
      if (
        cursor instanceof Error || cursor.k !== "snapshot" ||
        cursor.p !== this.#session!.principal.principalUid ||
        cursor.s !== space.spaceUid || cursor.r !== this.#session!.revision
      ) {
        return invalidPayload(
          request.requestUid,
          "snapshot_cursor is invalid for this request",
        );
      }
      asOfSeq = BigInt(cursor.q);
    } else {
      asOfSeq = this.#configuration.repository.lastSequence(space.spaceUid);
    }
    let projection;
    try {
      projection = this.#configuration.repository.conversationAt(
        space.spaceUid,
        asOfSeq,
      );
    } catch (error) {
      if (
        error instanceof DurableLedgerInvariantError &&
        error.message.includes("snapshot sequence")
      ) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.FAILED_PRECONDITION,
            "snapshot history is no longer available",
          ),
        );
      }
      throw error;
    }
    let matching = projection.turns.filter(({ view }) => {
      const turn = view.turn!;
      return (input.participantUid === undefined ||
          turn.participantUid === input.participantUid) &&
        (input.dispatchUid === undefined || turn.dispatchUid === input.dispatchUid) &&
        (input.rootTurnUid === undefined || turn.rootTurnUid === input.rootTurnUid) &&
        (input.threadUid === undefined || turn.threadUid === input.threadUid) &&
        (statuses.length === 0 || statuses.includes(turn.status)) &&
        (input.annotatedWith === undefined ||
          view.annotations.some((annotation) =>
            annotation.kind === input.annotatedWith
          ));
    });
    if (input.order === ListTurnsRequest_ListOrder.DESC) matching = matching.reverse();
    if (pageCursor !== undefined) {
      const index = matching.findIndex((entry) =>
        entry.createdSequence.toString() === pageCursor!.n &&
        entry.createdOrdinal === pageCursor!.o &&
        entry.view.turn?.turnUid === pageCursor!.l
      );
      if (index < 0) {
        return routedError(
          request.requestUid,
          protocolError(ErrorCode.FAILED_PRECONDITION, "cursor history is unavailable"),
        );
      }
      matching = matching.slice(index + 1);
    }
    const entries = matching.slice(0, pageSize);
    const turns = entries.map((entry) => entry.view);
    const last = entries.at(-1);
    const nextCursor = matching.length > entries.length && last !== undefined
      ? encodeCursor(this.#configuration.cursorKey, {
        v: 1,
        k: "turns",
        p: this.#session!.principal.principalUid,
        s: space.spaceUid,
        r: this.#session!.revision,
        q: asOfSeq.toString(),
        x: snapshotBinding,
        f: filter,
        n: last.createdSequence.toString(),
        o: last.createdOrdinal,
        l: last.view.turn!.turnUid,
      })
      : undefined;
    return routedPayload(
      request.requestUid,
      ListTurnsResponseSchema,
      create(ListTurnsResponseSchema, { turns, nextCursor, asOfSeq }),
    );
  }

  #listDispatches(request: Request): RoutedRequest {
    const input = unpackRequest(request, ListDispatchesRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.spaceUid, "spc")) {
      return invalidPayload(request.requestUid, "space_uid is invalid");
    }
    if (input.threadUid !== undefined && !validUid(input.threadUid, "thr")) {
      return invalidPayload(request.requestUid, "thread_uid is invalid");
    }
    const statuses = [...input.statuses];
    if (
      statuses.some((status) =>
        ![
          DispatchStatus.RUNNING,
          DispatchStatus.BLOCKED,
          DispatchStatus.COMPLETED,
          DispatchStatus.PARTIAL,
          DispatchStatus.FAILED,
        ].includes(status)
      ) || new Set(statuses).size !== statuses.length
    ) {
      return invalidPayload(
        request.requestUid,
        "statuses must be valid, duplicate-free DispatchStatus values",
      );
    }
    statuses.sort((left, right) => left - right);
    const pageSize = this.#pageSize(input.limit);
    if (typeof pageSize !== "number") {
      return routedError(request.requestUid, pageSize);
    }
    const space = this.#configuration.repository.findSpace(input.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    const denied = this.#authorize(GrantLevelValue.READ, { spaceUid: space.spaceUid });
    if (denied !== undefined) return routedError(request.requestUid, denied);
    const filter = JSON.stringify([statuses, input.threadUid ?? ""]);
    let asOfSeq: bigint;
    let snapshotBinding = input.snapshotCursor ?? "";
    let pageCursor: DispatchPageCursor | undefined;
    if (input.cursor !== undefined) {
      const cursor = decodeCursor(this.#configuration.cursorKey, input.cursor);
      if (
        cursor instanceof Error || cursor.k !== "dispatches" ||
        cursor.p !== this.#session!.principal.principalUid ||
        cursor.s !== space.spaceUid || cursor.r !== this.#session!.revision ||
        cursor.f !== filter ||
        (input.snapshotCursor !== undefined && cursor.x !== input.snapshotCursor)
      ) {
        return invalidPayload(request.requestUid, "cursor is invalid for this request");
      }
      pageCursor = cursor;
      snapshotBinding = cursor.x;
      asOfSeq = BigInt(cursor.q);
    } else if (input.snapshotCursor !== undefined) {
      const cursor = decodeCursor(this.#configuration.cursorKey, input.snapshotCursor);
      if (
        cursor instanceof Error || cursor.k !== "snapshot" ||
        cursor.p !== this.#session!.principal.principalUid ||
        cursor.s !== space.spaceUid || cursor.r !== this.#session!.revision
      ) {
        return invalidPayload(
          request.requestUid,
          "snapshot_cursor is invalid for this request",
        );
      }
      asOfSeq = BigInt(cursor.q);
    } else {
      asOfSeq = this.#configuration.repository.lastSequence(space.spaceUid);
    }
    let projection;
    try {
      projection = this.#configuration.repository.conversationAt(
        space.spaceUid,
        asOfSeq,
      );
    } catch (error) {
      if (
        error instanceof DurableLedgerInvariantError &&
        error.message.includes("snapshot sequence")
      ) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.FAILED_PRECONDITION,
            "snapshot history is no longer available",
          ),
        );
      }
      throw error;
    }
    let matching = projection.dispatches.filter(({ dispatch }) =>
      (input.threadUid === undefined || dispatch.threadUid === input.threadUid) &&
      (statuses.length === 0 || statuses.includes(dispatch.status))
    );
    if (pageCursor !== undefined) {
      const index = matching.findIndex((entry) =>
        entry.createdSequence.toString() === pageCursor!.n &&
        entry.dispatch.dispatchUid === pageCursor!.l
      );
      if (index < 0) {
        return routedError(
          request.requestUid,
          protocolError(ErrorCode.FAILED_PRECONDITION, "cursor history is unavailable"),
        );
      }
      matching = matching.slice(index + 1);
    }
    const entries = matching.slice(0, pageSize);
    const dispatches = entries.map((entry) => entry.dispatch);
    const last = entries.at(-1);
    const nextCursor = matching.length > entries.length && last !== undefined
      ? encodeCursor(this.#configuration.cursorKey, {
        v: 1,
        k: "dispatches",
        p: this.#session!.principal.principalUid,
        s: space.spaceUid,
        r: this.#session!.revision,
        q: asOfSeq.toString(),
        x: snapshotBinding,
        f: filter,
        n: last.createdSequence.toString(),
        l: last.dispatch.dispatchUid,
      })
      : undefined;
    return routedPayload(
      request.requestUid,
      ListDispatchesResponseSchema,
      create(ListDispatchesResponseSchema, { dispatches, nextCursor, asOfSeq }),
    );
  }

  #listAnnotations(request: Request): RoutedRequest {
    const input = unpackRequest(request, ListAnnotationsRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.spaceUid, "spc")) {
      return invalidPayload(request.requestUid, "space_uid is invalid");
    }
    if (
      input.kind !== undefined && input.kind !== AnnotationKind.PIN &&
      input.kind !== AnnotationKind.REACTION
    ) {
      return invalidPayload(request.requestUid, "kind is invalid");
    }
    if (
      input.participantUid !== undefined &&
      !validUid(input.participantUid, "prt")
    ) {
      return invalidPayload(request.requestUid, "participant_uid is invalid");
    }
    if (input.turnUid !== undefined && !validUid(input.turnUid, "trn")) {
      return invalidPayload(request.requestUid, "turn_uid is invalid");
    }
    const pageSize = this.#pageSize(input.limit);
    if (typeof pageSize !== "number") {
      return routedError(request.requestUid, pageSize);
    }
    const space = this.#configuration.repository.findSpace(input.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    const denied = this.#authorize(GrantLevelValue.READ, { spaceUid: space.spaceUid });
    if (denied !== undefined) return routedError(request.requestUid, denied);
    const filter = JSON.stringify([
      input.kind ?? 0,
      input.participantUid ?? "",
      input.turnUid ?? "",
    ]);
    let asOfSeq: bigint;
    let snapshotBinding = input.snapshotCursor ?? "";
    let pageCursor: AnnotationPageCursor | undefined;
    if (input.cursor !== undefined) {
      const cursor = decodeCursor(this.#configuration.cursorKey, input.cursor);
      if (
        cursor instanceof Error || cursor.k !== "annotations" ||
        cursor.p !== this.#session!.principal.principalUid ||
        cursor.s !== space.spaceUid || cursor.r !== this.#session!.revision ||
        cursor.f !== filter ||
        (input.snapshotCursor !== undefined && cursor.x !== input.snapshotCursor)
      ) {
        return invalidPayload(request.requestUid, "cursor is invalid for this request");
      }
      pageCursor = cursor;
      snapshotBinding = cursor.x;
      asOfSeq = BigInt(cursor.q);
    } else if (input.snapshotCursor !== undefined) {
      const cursor = decodeCursor(this.#configuration.cursorKey, input.snapshotCursor);
      if (
        cursor instanceof Error || cursor.k !== "snapshot" ||
        cursor.p !== this.#session!.principal.principalUid ||
        cursor.s !== space.spaceUid || cursor.r !== this.#session!.revision
      ) {
        return invalidPayload(
          request.requestUid,
          "snapshot_cursor is invalid for this request",
        );
      }
      asOfSeq = BigInt(cursor.q);
    } else {
      asOfSeq = this.#configuration.repository.lastSequence(space.spaceUid);
    }
    let projection;
    try {
      projection = this.#configuration.repository.conversationAt(
        space.spaceUid,
        asOfSeq,
      );
    } catch (error) {
      if (
        error instanceof DurableLedgerInvariantError &&
        error.message.includes("snapshot sequence")
      ) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.FAILED_PRECONDITION,
            "snapshot history is no longer available",
          ),
        );
      }
      throw error;
    }
    let matching = projection.annotations.filter((annotation) =>
      (input.kind === undefined || annotation.kind === input.kind) &&
      (input.participantUid === undefined ||
        annotation.participantUid === input.participantUid) &&
      (input.turnUid === undefined || annotation.turnUid === input.turnUid)
    );
    if (pageCursor !== undefined) {
      const index = matching.findIndex((annotation) =>
        annotationCursorKey(annotation) === pageCursor!.l
      );
      if (index < 0) {
        return routedError(
          request.requestUid,
          protocolError(ErrorCode.FAILED_PRECONDITION, "cursor history is unavailable"),
        );
      }
      matching = matching.slice(index + 1);
    }
    const annotations = matching.slice(0, pageSize);
    const last = annotations.at(-1);
    const nextCursor = matching.length > annotations.length && last !== undefined
      ? encodeCursor(this.#configuration.cursorKey, {
        v: 1,
        k: "annotations",
        p: this.#session!.principal.principalUid,
        s: space.spaceUid,
        r: this.#session!.revision,
        q: asOfSeq.toString(),
        x: snapshotBinding,
        f: filter,
        l: annotationCursorKey(last),
      })
      : undefined;
    return routedPayload(
      request.requestUid,
      ListAnnotationsResponseSchema,
      create(ListAnnotationsResponseSchema, { annotations, nextCursor, asOfSeq }),
    );
  }

  #setAnnotation(request: Request): RoutedRequest {
    return hcxSetAnnotation(this.#ctxValue(), request);
  }

  #setReadCursor(request: Request): RoutedRequest {
    return hcxSetReadCursor(this.#ctxValue(), request);
  }

  #listReadCursors(request: Request): RoutedRequest {
    const input = unpackRequest(request, ListReadCursorsRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (
      !validUid(input.spaceUid, "spc") ||
      (input.threadUid !== undefined && !validUid(input.threadUid, "thr"))
    ) {
      return invalidPayload(request.requestUid, "space_uid or thread_uid is invalid");
    }
    const pageSize = this.#pageSize(input.limit);
    if (typeof pageSize !== "number") {
      return routedError(request.requestUid, pageSize);
    }
    const space = this.#configuration.repository.findSpace(input.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    const denied = this.#authorize(GrantLevelValue.READ, { spaceUid: space.spaceUid });
    if (denied !== undefined) return routedError(request.requestUid, denied);
    if (input.threadUid !== undefined) {
      const thread = this.#configuration.repository.findThread(input.threadUid);
      if (thread === undefined) return notFound(request.requestUid, "Thread");
      if (thread.spaceUid !== space.spaceUid) {
        return invalidPayload(request.requestUid, "thread_uid belongs to another Space");
      }
    }
    const filter = input.threadUid ?? "";
    let lastKey = "";
    if (input.cursor !== undefined) {
      const decoded = decodeCursor(this.#configuration.cursorKey, input.cursor);
      if (
        decoded instanceof Error ||
        decoded.k !== "read-cursors" ||
        decoded.p !== this.#session!.principal.principalUid ||
        decoded.s !== space.spaceUid ||
        decoded.r !== this.#session!.revision ||
        decoded.f !== filter
      ) return invalidPayload(request.requestUid, "cursor is invalid for this query");
      lastKey = decoded.l;
    }
    const all = this.#configuration.repository.listReadCursors(
      space.spaceUid,
      input.threadUid,
    );
    const remaining = all.filter((cursor) => readCursorKey(cursor) > lastKey);
    const cursors = remaining.slice(0, pageSize).map((cursor) =>
      clone(ReadCursorSchema, cursor)
    );
    const last = cursors.at(-1);
    const nextCursor = remaining.length > cursors.length && last !== undefined
      ? encodeCursor(this.#configuration.cursorKey, {
        v: 1,
        k: "read-cursors",
        p: this.#session!.principal.principalUid,
        s: space.spaceUid,
        r: this.#session!.revision,
        f: filter,
        l: readCursorKey(last),
      })
      : undefined;
    return routedPayload(
      request.requestUid,
      ListReadCursorsResponseSchema,
      create(ListReadCursorsResponseSchema, { cursors, nextCursor }),
    );
  }

  #reportPresence(request: Request): RoutedRequest {
    return hcxReportPresence(this.#ctxValue(), request);
  }

  #artifactPolicy() {
    return this.#configuration.artifactPolicy ?? {
      maxArtifactBytes: 67_108_864n,
      chunkSizeBytes: 65_536n,
      transferLifetimeMilliseconds: 900_000,
    };
  }

  #createArtifact(request: Request): RoutedRequest {
    return hcxCreateArtifact(this.#ctxValue(), request);
  }

  #getArtifact(request: Request): RoutedRequest {
    return hcxGetArtifact(this.#ctxValue(), request);
  }

  #listArtifacts(request: Request): RoutedRequest {
    const input = unpackRequest(request, ListArtifactsRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (
      !validUid(input.spaceUid, "spc") ||
      input.kinds.some((kind) => kind < ArtifactKind.FILE || kind > ArtifactKind.ARCHIVE)
    ) return invalidPayload(request.requestUid, "Artifact list fields are invalid");
    const pageSize = this.#pageSize(input.limit, CORE_ARTIFACTS);
    if (typeof pageSize !== "number") return routedError(request.requestUid, pageSize);
    const space = this.#configuration.repository.findSpace(input.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    const denied = this.#authorize(GrantLevelValue.READ, { spaceUid: space.spaceUid }, CORE_ARTIFACTS);
    if (denied !== undefined) return routedError(request.requestUid, denied);
    const filter = JSON.stringify([[...new Set(input.kinds)].sort((a, b) => a - b), input.includeArchived]);
    let asOfSequence: bigint | undefined;
    let lastTimestamp: MessageShape<typeof TimestampSchema> | undefined;
    let lastUid: string | undefined;
    if (input.cursor !== undefined) {
      const decoded = decodeCursor(this.#configuration.cursorKey, input.cursor);
      if (
        decoded instanceof Error || decoded.k !== "artifacts" ||
        decoded.p !== this.#session!.principal.principalUid || decoded.s !== space.spaceUid ||
        decoded.r !== this.#session!.revision || decoded.f !== filter
      ) return invalidPayload(request.requestUid, "cursor is invalid for this Artifact list");
      asOfSequence = BigInt(decoded.q);
      lastTimestamp = create(TimestampSchema, { seconds: BigInt(decoded.t), nanos: decoded.n });
      lastUid = decoded.l;
    }
    try {
      const projection = this.#configuration.repository.listArtifacts(space.spaceUid, {
        kinds: [...new Set(input.kinds)], includeArchived: input.includeArchived,
      }, asOfSequence);
      const remaining = lastTimestamp === undefined || lastUid === undefined
        ? projection.artifacts
        : projection.artifacts.filter((artifact) =>
          compareArtifactOrderToCursor(artifact, lastTimestamp!, lastUid!) > 0);
      const artifacts = remaining.slice(0, pageSize).map((artifact) => clone(ArtifactSchema, artifact));
      const last = artifacts.at(-1);
      const nextCursor = remaining.length > artifacts.length && last?.createdAt !== undefined
        ? encodeCursor(this.#configuration.cursorKey, {
          v: 1, k: "artifacts", p: this.#session!.principal.principalUid,
          s: space.spaceUid, r: this.#session!.revision, q: projection.asOfSequence.toString(),
          f: filter, t: last.createdAt.seconds.toString(), n: last.createdAt.nanos,
          l: last.artifactUid,
        }) : undefined;
      return routedPayload(request.requestUid, ListArtifactsResponseSchema,
        create(ListArtifactsResponseSchema, { artifacts, nextCursor, asOfSeq: projection.asOfSequence }));
    } catch (error) { return artifactFailure(request.requestUid, error); }
  }

  #archiveArtifact(request: Request): RoutedRequest {
    return hcxArchiveArtifact(this.#ctxValue(), request);
  }

  #getStoreStatus(request: Request): RoutedRequest {
    const input = unpackRequest(request, GetStoreStatusRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.spaceUid, "spc")) return invalidPayload(request.requestUid, "space_uid is invalid");
    const space = this.#configuration.repository.findSpace(input.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    const denied = this.#authorize(GrantLevelValue.READ, { spaceUid: space.spaceUid }, CORE_ARTIFACTS);
    if (denied !== undefined) return routedError(request.requestUid, denied);
    const policy = this.#artifactPolicy();
    try {
      return routedPayload(request.requestUid, GetStoreStatusResponseSchema,
        create(GetStoreStatusResponseSchema, { status: create(StoreStatusSchema, {
          spaceUid: space.spaceUid,
          usedBytes: this.#configuration.repository.artifactStoreUsage(space.spaceUid),
          ...(policy.quotaBytes === undefined ? {} : { quotaBytes: policy.quotaBytes }),
          maxArtifactBytes: policy.maxArtifactBytes, chunkSizeBytes: policy.chunkSizeBytes,
        }) }));
    } catch (error) { return artifactFailure(request.requestUid, error); }
  }

  #beginArtifactUpload(request: Request): RoutedRequest {
    const input = unpackRequest(request, BeginArtifactUploadRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!this.#hasCapability(CORE_TRANSFER, CORE_TRANSFER_VERSION)) {
      return routedError(request.requestUid, protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, "core.transfer/1 was not granted"));
    }
    if (
      !validUid(input.artifactUid, "art") || input.mediaType.length === 0 ||
      input.sizeBytes < 0n || input.contentSha256.byteLength !== 32 ||
      input.idempotencyKey.length === 0 ||
      (input.turnUid !== undefined && !validUid(input.turnUid, "trn")) ||
      (input.dispatchUid !== undefined && !validUid(input.dispatchUid, "dsp")) ||
      (input.dispatchUid !== undefined && input.turnUid === undefined)
    ) return invalidPayload(request.requestUid, "Artifact upload fields are invalid");
    let record;
    try { record = this.#configuration.repository.getArtifact(input.artifactUid); }
    catch (error) { return artifactFailure(request.requestUid, error); }
    const denied = this.#authorize(GrantLevelValue.WRITE, { spaceUid: record.artifact.spaceUid }, CORE_ARTIFACTS);
    if (denied !== undefined) return routedError(request.requestUid, denied);
    const policy = this.#artifactPolicy();
    const now = this.#configuration.clock?.() ?? new Date();
    const chunkCount = input.sizeBytes === 0n ? 0n : (input.sizeBytes + policy.chunkSizeBytes - 1n) / policy.chunkSizeBytes;
    const transfer = create(TransferSchema, {
      transferUid: this.#configuration.uid("trf"), direction: TransferDirection.UPLOAD,
      state: TransferState.OPEN, sizeBytes: input.sizeBytes,
      contentSha256: new Uint8Array(input.contentSha256), chunkSizeBytes: policy.chunkSizeBytes,
      chunkCount, committedChunkCount: 0n,
      expiresAt: timestamp(new Date(now.getTime() + policy.transferLifetimeMilliseconds)),
    });
    try {
      const result = this.#configuration.repository.beginArtifactUploadIdempotent({
        transfer, artifactUid: input.artifactUid,
        principalUid: this.#session!.principal.principalUid, mediaType: input.mediaType,
        ...(input.turnUid === undefined ? {} : { turnUid: input.turnUid }),
        ...(input.dispatchUid === undefined ? {} : { dispatchUid: input.dispatchUid }),
        limits: { maxArtifactBytes: policy.maxArtifactBytes, ...(policy.quotaBytes === undefined ? {} : { quotaBytes: policy.quotaBytes }) },
      }, {
        principalUid: this.#session!.principal.principalUid, method: METHODS.beginArtifactUpload,
        key: input.idempotencyKey,
        requestBytes: toBinary(BeginArtifactUploadRequestSchema, input, { writeUnknownFields: false }),
      });
      return routedPayload(request.requestUid, BeginArtifactUploadResponseSchema,
        create(BeginArtifactUploadResponseSchema, { transfer: result.transfer }));
    } catch (error) { return artifactFailure(request.requestUid, error); }
  }

  #beginArtifactDownload(request: Request): RoutedRequest {
    const input = unpackRequest(request, BeginArtifactDownloadRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!this.#hasCapability(CORE_TRANSFER, CORE_TRANSFER_VERSION)) {
      return routedError(request.requestUid, protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, "core.transfer/1 was not granted"));
    }
    if (!validUid(input.artifactUid, "art") || input.idempotencyKey.length === 0 || input.version === 0) {
      return invalidPayload(request.requestUid, "Artifact download fields are invalid");
    }
    let record;
    try { record = this.#configuration.repository.getArtifact(input.artifactUid); }
    catch (error) { return artifactFailure(request.requestUid, error); }
    const denied = this.#authorize(GrantLevelValue.READ, { spaceUid: record.artifact.spaceUid }, CORE_ARTIFACTS);
    if (denied !== undefined) return routedError(request.requestUid, denied);
    const versionNumber = input.version ?? record.artifact.latestVersion;
    if (versionNumber === 0) return routedError(request.requestUid, protocolError(ErrorCode.FAILED_PRECONDITION, "Artifact has no committed versions"));
    const version = record.versions.find((candidate) => candidate.version === versionNumber);
    if (version === undefined) return notFound(request.requestUid, "ArtifactVersion");
    const policy = this.#artifactPolicy();
    const now = this.#configuration.clock?.() ?? new Date();
    const transfer = create(TransferSchema, {
      transferUid: this.#configuration.uid("trf"), direction: TransferDirection.DOWNLOAD,
      state: TransferState.COMPLETE, sizeBytes: version.sizeBytes,
      contentSha256: new Uint8Array(version.contentSha256), chunkSizeBytes: policy.chunkSizeBytes,
      chunkCount: version.sizeBytes === 0n ? 0n : (version.sizeBytes + policy.chunkSizeBytes - 1n) / policy.chunkSizeBytes,
      committedChunkCount: 0n,
      expiresAt: timestamp(new Date(now.getTime() + policy.transferLifetimeMilliseconds)),
    });
    try {
      const result = this.#configuration.repository.beginArtifactDownloadIdempotent({
        transfer, artifactUid: input.artifactUid, version: versionNumber,
        principalUid: this.#session!.principal.principalUid,
      }, {
        principalUid: this.#session!.principal.principalUid, method: METHODS.beginArtifactDownload,
        key: input.idempotencyKey,
        requestBytes: toBinary(BeginArtifactDownloadRequestSchema, input, { writeUnknownFields: false }),
      });
      return routedPayload(request.requestUid, BeginArtifactDownloadResponseSchema,
        create(BeginArtifactDownloadResponseSchema, { transfer: result.transfer }));
    } catch (error) { return artifactFailure(request.requestUid, error); }
  }

  #getTransfer(request: Request): RoutedRequest {
    return hcxGetTransfer(this.#ctxValue(), request);
  }

  #sendChunk(request: Request): RoutedRequest {
    return hcxSendChunk(this.#ctxValue(), request);
  }

  #commitTransfer(request: Request): RoutedRequest {
    const input = unpackRequest(request, CommitTransferRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.transferUid, "trf") || input.idempotencyKey.length === 0) {
      return invalidPayload(request.requestUid, "transfer_uid and idempotency_key must be valid");
    }
    try {
      const domain = this.#configuration.repository.transferDomain(
        input.transferUid,
        this.#session!.principal.principalUid,
        this.#configuration.clock?.() ?? new Date(),
      );
      if (domain === "bundle_import") {
        const coordinator = this.#configuration.bundleCoordinator;
        if (coordinator === undefined) {
          return routedError(request.requestUid, protocolError(
            ErrorCode.CAPABILITY_UNAVAILABLE,
            "core.bundles/1 coordinator is unavailable",
          ));
        }
        const result = coordinator.commitTransfer(
          input.transferUid,
          input.idempotencyKey,
          toBinary(CommitTransferRequestSchema, input, { writeUnknownFields: false }),
          this.#bundleContext(),
        );
        return routedPayload(request.requestUid, CommitTransferResponseSchema,
          create(CommitTransferResponseSchema, { transfer: result.transfer }));
      }
      const policy = this.#artifactPolicy();
      const result = this.#configuration.repository.commitArtifactUploadIdempotent(
        input.transferUid, this.#session!.principal.principalUid,
        this.#session!.participant.participantUid,
        this.#configuration.clock?.() ?? new Date(),
        { maxArtifactBytes: policy.maxArtifactBytes, ...(policy.quotaBytes === undefined ? {} : { quotaBytes: policy.quotaBytes }) },
        {
          principalUid: this.#session!.principal.principalUid, method: METHODS.commitTransfer,
          key: input.idempotencyKey,
          requestBytes: toBinary(CommitTransferRequestSchema, input, { writeUnknownFields: false }),
        });
      return routedPayload(request.requestUid, CommitTransferResponseSchema,
        create(CommitTransferResponseSchema, {
          transfer: result.transfer,
          ...(result.createdVersion === undefined ? {} : { createdVersion: result.createdVersion }),
        }));
    } catch (error) {
      return error instanceof BundleCoordinatorError
        ? bundleFailure(request.requestUid, error)
        : transferFailure(request.requestUid, error);
    }
  }

  #exportSpace(request: Request): RoutedRequest {
    const input = unpackRequest(request, ExportSpaceRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.spaceUid, "spc") || input.idempotencyKey.length === 0) {
      return invalidPayload(request.requestUid, "space_uid and idempotency_key must be valid");
    }
    const space = this.#configuration.repository.findSpace(input.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    const denied = this.#authorize(
      GrantLevelValue.READ,
      { spaceUid: input.spaceUid },
      CORE_BUNDLES,
    );
    if (denied !== undefined) return routedError(request.requestUid, denied);
    try {
      const result = this.#configuration.bundleCoordinator!.exportSpace(input, this.#bundleContext());
      return routedPayload(request.requestUid, ExportSpaceResponseSchema,
        create(ExportSpaceResponseSchema, { transfer: result.transfer }));
    } catch (error) {
      return bundleFailure(request.requestUid, error);
    }
  }

  #importSpace(request: Request): RoutedRequest {
    const input = unpackRequest(request, ImportSpaceRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (input.idempotencyKey.length === 0) {
      return invalidPayload(request.requestUid, "idempotency_key must be valid");
    }
    const denied = this.#authorize(
      GrantLevelValue.WRITE,
      { hostWide: true },
      CORE_BUNDLES,
    );
    if (denied !== undefined) return routedError(request.requestUid, denied);
    try {
      const result = this.#configuration.bundleCoordinator!.importSpace(input, this.#bundleContext());
      return routedPayload(request.requestUid, ImportSpaceResponseSchema,
        create(ImportSpaceResponseSchema, { transfer: result.transfer }));
    } catch (error) {
      return bundleFailure(request.requestUid, error);
    }
  }

  #bundleContext() {
    return {
      principalUid: this.#session!.principal.principalUid,
      sessionUid: this.#session!.sessionUid,
      origin: this.#origin,
      now: this.#configuration.clock?.() ?? new Date(),
    } as const;
  }

  #abortTransfer(request: Request): RoutedRequest {
    return hcxAbortTransfer(this.#ctxValue(), request);
  }

  #writeMemoryEntry(request: Request): RoutedRequest {
    return hcxWriteMemoryEntry(this.#ctxValue(), request);
  }

  #getMemoryEntry(request: Request): RoutedRequest {
    return hcxGetMemoryEntry(this.#ctxValue(), request);
  }

  #queryMemory(request: Request): RoutedRequest {
    const input = unpackRequest(request, QueryMemoryRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (
      !validUid(input.spaceUid, "spc") ||
      input.kinds.some((kind) => ![
        MemoryEntryKind.NOTE,
        MemoryEntryKind.INSTRUCTION,
        MemoryEntryKind.FACT,
        MemoryEntryKind.SUMMARY,
        MemoryEntryKind.REFERENCE,
      ].includes(kind)) ||
      input.tags.some((tag) => !validUnicodeScalars(tag)) ||
      input.keys.some((key) => !validUnicodeScalars(key)) ||
      (input.createdAfterAt !== undefined && !validTimestamp(input.createdAfterAt)) ||
      (input.createdBeforeAt !== undefined && !validTimestamp(input.createdBeforeAt))
    ) return invalidPayload(request.requestUid, "Memory query fields are invalid");
    const pageSize = this.#pageSize(input.limit, CORE_MEMORY);
    if (typeof pageSize !== "number") return routedError(request.requestUid, pageSize);
    const space = this.#configuration.repository.findSpace(input.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    const denied = this.#authorize(
      GrantLevelValue.READ,
      { spaceUid: space.spaceUid },
      CORE_MEMORY,
    );
    if (denied !== undefined) return routedError(request.requestUid, denied);
    const filter = memoryQueryFilter(input);
    let asOfSequence: bigint | undefined;
    let lastTimestamp: MessageShape<typeof TimestampSchema> | undefined;
    let lastUid: string | undefined;
    if (input.cursor !== undefined) {
      const decoded = decodeCursor(this.#configuration.cursorKey, input.cursor);
      if (
        decoded instanceof Error || decoded.k !== "memory" ||
        decoded.p !== this.#session!.principal.principalUid ||
        decoded.s !== space.spaceUid || decoded.r !== this.#session!.revision ||
        decoded.f !== filter
      ) return invalidPayload(request.requestUid, "cursor is invalid for this query");
      asOfSequence = BigInt(decoded.q);
      lastTimestamp = create(TimestampSchema, {
        seconds: BigInt(decoded.t),
        nanos: decoded.n,
      });
      lastUid = decoded.l;
    }
    try {
      const projection = this.#configuration.repository.queryMemory(
        space.spaceUid,
        {
          kinds: [...new Set(input.kinds)],
          tags: uniqueUtf8(input.tags),
          keys: uniqueUtf8(input.keys),
          includeSuperseded: input.includeSuperseded,
          includeArchived: input.includeArchived,
          ...(input.createdAfterAt === undefined
            ? {}
            : { createdAfterAt: input.createdAfterAt }),
          ...(input.createdBeforeAt === undefined
            ? {}
            : { createdBeforeAt: input.createdBeforeAt }),
        },
        asOfSequence,
      );
      const remaining = lastTimestamp === undefined || lastUid === undefined
        ? projection.entries
        : projection.entries.filter((entry) =>
          compareMemoryOrderToCursor(entry, lastTimestamp!, lastUid!) > 0
        );
      const entries = remaining.slice(0, pageSize).map((entry) =>
        clone(MemoryEntrySchema, entry)
      );
      const last = entries.at(-1);
      const nextCursor = remaining.length > entries.length && last?.createdAt !== undefined
        ? encodeCursor(this.#configuration.cursorKey, {
          v: 1,
          k: "memory",
          p: this.#session!.principal.principalUid,
          s: space.spaceUid,
          r: this.#session!.revision,
          q: projection.asOfSequence.toString(),
          f: filter,
          t: last.createdAt.seconds.toString(),
          n: last.createdAt.nanos,
          l: last.memoryEntryUid,
        })
        : undefined;
      return routedPayload(
        request.requestUid,
        QueryMemoryResponseSchema,
        create(QueryMemoryResponseSchema, {
          entries,
          nextCursor,
          asOfSeq: projection.asOfSequence,
        }),
      );
    } catch (error) {
      return memoryFailure(request.requestUid, error);
    }
  }

  #archiveMemoryEntry(request: Request): RoutedRequest {
    return hcxArchiveMemoryEntry(this.#ctxValue(), request);
  }

  #subscribe(request: Request): RoutedRequest {
    const input = unpackRequest(request, SubscribeRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (input.streams.length === 0) {
      return invalidPayload(request.requestUid, "streams must not be empty");
    }
    const keys = new Set<string>();
    for (const selector of input.streams) {
      if (
        selector.stream === undefined || !validStreamRef(selector.stream) ||
        (selector.start.case === "resumeFromSeq" && selector.start.value === 0n) ||
        ((selector.start.case === "fromNow" ||
          selector.start.case === "fromEarliest") && !selector.start.value)
      ) {
        return invalidPayload(request.requestUid, "stream selector is malformed");
      }
      const key = streamKey(selector.stream);
      if (keys.has(key)) {
        return invalidPayload(request.requestUid, "stream selectors contain duplicates");
      }
      keys.add(key);
    }
    const newCount = input.streams.filter((selector) =>
      selector.stream !== undefined &&
      this.#hasStreamCapability(selector.stream.kind) &&
      !this.#subscriptions.has(streamKey(selector.stream))
    ).length;
    if (
      this.#subscriptions.size + newCount >
        this.#hello.limits!.maxSubscriptions
    ) {
      const streams = input.streams.map((selector) => {
        const stream = clone(StreamRefSchema, selector.stream!);
        const key = streamKey(stream);
        const error = this.#subscriptions.has(key)
          ? protocolError(ErrorCode.ALREADY_EXISTS, "stream is already subscribed")
          : !this.#hasStreamCapability(stream.kind)
          ? protocolError(
            ErrorCode.CAPABILITY_UNAVAILABLE,
            "stream kind is not available in this Host slice",
          )
          : protocolError(
            ErrorCode.RESOURCE_EXHAUSTED,
            "subscription capacity is exhausted",
            true,
          );
        return create(SubscribeAck_StreamAckSchema, { stream, error });
      });
      return routedPayload(
        request.requestUid,
        SubscribeResponseSchema,
        create(SubscribeResponseSchema, { streams }),
      );
    }

    const activationKeys: string[] = [];
    const committedDeliveries: Array<() => void> = [];
    let acknowledgements: ReturnType<typeof create<typeof SubscribeAck_StreamAckSchema>>[];
    try {
      acknowledgements = input.streams.map((selector) => {
      const stream = clone(StreamRefSchema, selector.stream!);
      const key = streamKey(stream);
      if (this.#subscriptions.has(key)) {
        return create(SubscribeAck_StreamAckSchema, {
          stream,
          error: protocolError(
            ErrorCode.ALREADY_EXISTS,
            "stream is already subscribed",
          ),
        });
      }
      if (!this.#hasStreamCapability(stream.kind)) {
        return create(SubscribeAck_StreamAckSchema, {
          stream,
          error: protocolError(
            ErrorCode.CAPABILITY_UNAVAILABLE,
            "stream kind is not available in this Host slice",
          ),
        });
      }
      if (stream.kind === StreamKind.ATTENTION) {
        if (stream.scopeUid !== this.#hello.hostUid) {
          return create(SubscribeAck_StreamAckSchema, {
            stream,
            error: protocolError(ErrorCode.NOT_FOUND, "stream is unavailable"),
          });
        }
        const denied = this.#authorize(
          GrantLevelValue.READ,
          { hostWide: true },
          CORE_ATTENTION,
        );
        if (denied !== undefined) {
          return create(SubscribeAck_StreamAckSchema, { stream, error: denied });
        }
        const sequence = this.#attention.sequence();
        this.#subscriptions.set(key, {
          stream,
          nextSequence: sequence,
          active: false,
        });
        activationKeys.push(key);
        return create(SubscribeAck_StreamAckSchema, {
          stream,
          accepted: true,
          lastSeq: sequence,
          retentionFloorSeq: sequence,
        });
      }
      if (stream.kind === StreamKind.MEMORY_EVENTS) {
        const space = this.#configuration.repository.findSpace(stream.scopeUid);
        if (space === undefined) {
          return create(SubscribeAck_StreamAckSchema, {
            stream,
            error: protocolError(ErrorCode.NOT_FOUND, "stream is unavailable"),
          });
        }
        const denied = this.#authorize(
          GrantLevelValue.READ,
          { spaceUid: space.spaceUid },
          CORE_MEMORY,
        );
        if (denied !== undefined) {
          return create(SubscribeAck_StreamAckSchema, { stream, error: denied });
        }
        const boundary = this.#configuration.repository.memoryStreamBoundary(
          space.spaceUid,
        );
        let nextSequence = boundary.lastSequence + 1n;
        if (selector.start.case === "resumeFromSeq") {
          nextSequence = selector.start.value;
        } else if (selector.start.case === "fromEarliest") {
          nextSequence = boundary.retentionFloorSequence === 0n
            ? 1n
            : boundary.retentionFloorSequence;
        }
        this.#subscriptions.set(key, {
          stream,
          nextSequence,
          active: false,
        });
        activationKeys.push(key);
        return create(SubscribeAck_StreamAckSchema, {
          stream,
          accepted: true,
          lastSeq: boundary.lastSequence,
          retentionFloorSeq: boundary.retentionFloorSequence,
        });
      }
      if (stream.kind === StreamKind.GRANT_AUDIT) {
        if (stream.scopeUid !== this.#hello.hostUid) {
          return create(SubscribeAck_StreamAckSchema, {
            stream,
            error: protocolError(ErrorCode.NOT_FOUND, "stream is unavailable"),
          });
        }
        let prepared: ReturnType<typeof prepareGrantAuditSubscription>;
        try {
          prepared = prepareGrantAuditSubscription(this.#ctxValue(), {
            principalUid: this.#session!.principal.principalUid,
            participantUid: this.#session!.participant.participantUid,
            ...(this.#session!.clientUid === undefined
              ? {}
              : { clientUid: this.#session!.clientUid }),
          });
        } catch (error) {
          const routed = principalReadFailure(request.requestUid, error);
          const failure = routed.response.result.case === "error"
            ? routed.response.result.value
            : protocolError(ErrorCode.INTERNAL, "Grant-audit subscription failed");
          return create(SubscribeAck_StreamAckSchema, { stream, error: failure });
        }
        if (prepared.afterResponse !== undefined) {
          committedDeliveries.push(prepared.afterResponse);
        }
        if (prepared.case === "failed") {
          return create(SubscribeAck_StreamAckSchema, {
            stream,
            error: prepared.error,
          });
        }
        if (prepared.case === "denied") {
          return create(SubscribeAck_StreamAckSchema, {
            stream,
            error: create(ErrorSchema, {
              code: ErrorCode.PERMISSION_DENIED,
              message: "grant denied",
              retryable: false,
              details: [anyPack(GrantDenialSchema, prepared.denial)],
            }),
          });
        }
        const boundary = prepared.boundary;
        let nextSequence = boundary.lastSequence + 1n;
        if (selector.start.case === "resumeFromSeq") {
          nextSequence = selector.start.value;
        } else if (selector.start.case === "fromEarliest") {
          nextSequence = boundary.retentionFloorSequence === 0n
            ? 1n
            : boundary.retentionFloorSequence;
        }
        this.#subscriptions.set(key, {
          stream,
          nextSequence,
          active: false,
        });
        activationKeys.push(key);
        return create(SubscribeAck_StreamAckSchema, {
          stream,
          accepted: true,
          lastSeq: boundary.lastSequence,
          retentionFloorSeq: boundary.retentionFloorSequence,
        });
      }
      if (stream.kind === StreamKind.BOARD_EVENTS) {
        const space = this.#configuration.repository.findSpace(stream.scopeUid);
        if (space === undefined) {
          return create(SubscribeAck_StreamAckSchema, {
            stream,
            error: protocolError(ErrorCode.NOT_FOUND, "stream is unavailable"),
          });
        }
        const denied = this.#authorize(
          GrantLevelValue.READ,
          { spaceUid: space.spaceUid },
          PROFILE_WORK,
        );
        if (denied !== undefined) {
          return create(SubscribeAck_StreamAckSchema, { stream, error: denied });
        }
        const boundary = this.#configuration.repository.boardStreamBoundary(
          space.spaceUid,
        );
        let nextSequence = boundary.lastSequence + 1n;
        if (selector.start.case === "resumeFromSeq") {
          nextSequence = selector.start.value;
        } else if (selector.start.case === "fromEarliest") {
          nextSequence = boundary.retentionFloorSequence === 0n
            ? 1n
            : boundary.retentionFloorSequence;
        }
        this.#subscriptions.set(key, {
          stream,
          nextSequence,
          active: false,
        });
        activationKeys.push(key);
        return create(SubscribeAck_StreamAckSchema, {
          stream,
          accepted: true,
          lastSeq: boundary.lastSequence,
          retentionFloorSeq: boundary.retentionFloorSequence,
        });
      }
      if (stream.kind === StreamKind.TRANSFER) {
        if (!this.#hasCapability(CORE_TRANSFER, CORE_TRANSFER_VERSION)) {
          return create(SubscribeAck_StreamAckSchema, {
            stream,
            error: protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, "core.transfer/1 was not granted"),
          });
        }
        try {
          const boundary = this.#configuration.repository.transferStreamBoundary(
            stream.scopeUid, this.#session!.principal.principalUid,
            this.#configuration.clock?.() ?? new Date());
          let nextSequence = boundary.lastSequence + 1n;
          if (selector.start.case === "resumeFromSeq") nextSequence = selector.start.value;
          else if (selector.start.case === "fromEarliest") nextSequence = boundary.retentionFloorSequence;
          this.#subscriptions.set(key, { stream, nextSequence, active: false });
          activationKeys.push(key);
          return create(SubscribeAck_StreamAckSchema, {
            stream, accepted: true, lastSeq: boundary.lastSequence,
            retentionFloorSeq: boundary.retentionFloorSequence,
          });
        } catch (error) {
          const routed = transferFailure(request.requestUid, error);
          return create(SubscribeAck_StreamAckSchema, {
            stream,
            error: routed.response.result.case === "error"
              ? routed.response.result.value
              : protocolError(ErrorCode.INTERNAL, "Transfer subscription failed"),
          });
        }
      }
      if (stream.kind !== StreamKind.SPACE_LEDGER) {
        return create(SubscribeAck_StreamAckSchema, {
          stream,
          error: protocolError(
            ErrorCode.CAPABILITY_UNAVAILABLE,
            "stream kind is not available in this Host slice",
          ),
        });
      }
      const space = this.#configuration.repository.findSpace(stream.scopeUid);
      if (space === undefined) {
        return create(SubscribeAck_StreamAckSchema, {
          stream,
          error: protocolError(ErrorCode.NOT_FOUND, "stream is unavailable"),
        });
      }
      const denied = this.#authorize(GrantLevelValue.READ, {
        spaceUid: space.spaceUid,
      });
      if (denied !== undefined) {
        return create(SubscribeAck_StreamAckSchema, { stream, error: denied });
      }
      const boundary = this.#configuration.repository.streamBoundary(space.spaceUid);
      let nextSequence = boundary.lastSequence + 1n;
      if (selector.start.case === "resumeFromSeq") {
        nextSequence = selector.start.value;
      } else if (selector.start.case === "fromEarliest") {
        nextSequence = boundary.retentionFloorSequence === 0n
          ? 1n
          : boundary.retentionFloorSequence;
      }
      this.#subscriptions.set(key, {
        stream,
        nextSequence,
        active: false,
      });
      activationKeys.push(key);
      return create(SubscribeAck_StreamAckSchema, {
        stream,
        accepted: true,
        lastSeq: boundary.lastSequence,
        retentionFloorSeq: boundary.retentionFloorSequence,
      });
      });
    } catch (error) {
      for (const key of activationKeys) this.#subscriptions.delete(key);
      const routed = principalReadFailure(request.requestUid, error);
      const afterResponse = () => {
        for (const deliver of committedDeliveries) {
          try { deliver(); } catch { /* post-response delivery is best effort */ }
        }
      };
      return { ...routed, afterResponse };
    }
    const afterResponse = () => {
      try {
        for (const key of activationKeys) {
          const subscription = this.#subscriptions.get(key);
          if (subscription !== undefined) subscription.active = true;
        }
        this.pumpSubscriptions();
      } finally {
        for (const deliver of committedDeliveries) {
          try { deliver(); } catch { /* post-response delivery is best effort */ }
        }
      }
    };
    try {
    return {
      ...routedPayload(
        request.requestUid,
        SubscribeResponseSchema,
        create(SubscribeResponseSchema, { streams: acknowledgements }),
      ),
      afterResponse,
    };
    } catch (error) {
      for (const key of activationKeys) this.#subscriptions.delete(key);
      const routed = principalReadFailure(request.requestUid, error);
      return {
        ...routed,
        afterResponse: () => {
          for (const deliver of committedDeliveries) {
            try { deliver(); } catch { /* post-response delivery is best effort */ }
          }
        },
      };
    }
  }

  #unsubscribe(request: Request): RoutedRequest {
    const input = unpackRequest(request, UnsubscribeRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (input.streams.length === 0) {
      return invalidPayload(request.requestUid, "streams must not be empty");
    }
    const keys = new Set<string>();
    for (const stream of input.streams) {
      if (!validStreamRef(stream)) {
        return invalidPayload(request.requestUid, "stream reference is malformed");
      }
      const key = streamKey(stream);
      if (keys.has(key)) {
        return invalidPayload(request.requestUid, "stream references contain duplicates");
      }
      keys.add(key);
    }
    for (const key of keys) this.#subscriptions.delete(key);
    return {
      ...routedPayload(
        request.requestUid,
        UnsubscribeResponseSchema,
        create(UnsubscribeResponseSchema),
      ),
      unsubscribedStreams: input.streams.map((stream) =>
        clone(StreamRefSchema, stream)
      ),
    };
  }

  #authorize(level: GrantLevel, scope: GrantRequest["scope"], capability = CORE_CONVERSATION): ProtocolError | undefined {
    return hcxAuthorize(this.#ctxValue(), level, scope, capability);
  }

  #authorizeActor(level: GrantLevel, scope: GrantRequest["scope"], capability: string, principalUid: string, participantUid: string): ProtocolError | undefined {
    return hcxAuthorizeActor(this.#ctxValue(), level, scope, capability, principalUid, participantUid);
  }

  #pageSize(limit: number, capabilityName = CORE_CONVERSATION): number | ProtocolError {
    return hcxPageSize(this.#ctxValue(), limit, capabilityName);
  }

  #usagePageSize(limit: number | undefined): number | ProtocolError {
    return hcxUsagePageSize(this.#ctxValue(), limit);
  }

  #budgetPageSize(limit: number | undefined): number | ProtocolError {
    return hcxBudgetPageSize(this.#ctxValue(), limit);
  }

  #validateContentParts(parts: readonly ContentPart[]): ProtocolError | undefined {
    return hcxValidateContentParts(this.#ctxValue(), parts);
  }

  #hasCapability(name: string, version: number): boolean {
    return hcxHasCapability(this.#ctxValue(), name, version);
  }

  #hasStreamCapability(kind: StreamKind): boolean {
    return hcxHasStreamCapability(this.#ctxValue(), kind);
  }

  #scheduleSubscriptionPump(): void {
    if (this.#pumpScheduled) return;
    this.#pumpScheduled = true;
    this.#pumpTimer = setTimeout(() => {
      this.#pumpTimer = undefined;
      this.#pumpScheduled = false;
      this.pumpSubscriptions();
    }, 0);
  }

  #handleTrustInvalidation(invalidation: HostTrustInvalidation): void {
    const session = this.#session;
    if (session === undefined || this.#state !== "ready") return;
    const matches = invalidation.case === "principal-key-removed"
      ? invalidation.principalUid === session.principal.principalUid &&
        invalidation.fingerprintHex === session.authenticationFingerprintHex
      : invalidation.case === "principal-disabled"
      ? invalidation.principalUid === session.principal.principalUid
      : invalidation.clientUid === session.clientUid;
    if (!matches) return;
    const sink = this.#terminationSink;
    this.close();
    sink?.(4004, "session trust was revoked");
  }

  #handshakeExpired(): boolean {
    return hcxHandshakeExpired(this.#ctxValue());
  }

  #rejectHandshake(
    error: ProtocolError,
    closeCode: 4001 | 4002 | 4003,
  ): HandshakeResult {
    this.#state = "closed";
    this.#session = undefined;
    this.#subscriptions.clear();
    if (this.#pumpTimer !== undefined) clearTimeout(this.#pumpTimer);
    this.#pumpTimer = undefined;
    this.#pumpScheduled = false;
    this.#stopCommitObservation();
    this.#stopMemoryCommitObservation();
    this.#stopBoardCommitObservation();
    this.#stopGrantAuditCommitObservation();
    this.#stopTrustObservation();
    this.#stopAttentionObservation();
    this.#eventSink = undefined;
    this.#terminationSink = undefined;
    return { error, closeCode };
  }
}
