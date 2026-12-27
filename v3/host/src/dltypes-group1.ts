import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import type {
  Annotation,
  Ask,
  AutonomyApprovalVariant,
  Dispatch,
  Thread,
  Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  CreateThreadResponse,
  CreateDispatchResponse,
  RegenerateTurnResponse,
  TurnView,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import type {
  CommitPttRequest,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import type {
  VoiceCall,
  VoiceRouteCandidate,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import {
  type AutonomySession,
  AutonomyState,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  RevokeAutonomySessionResponse,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
import type {
  AgentSession,
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  ExecutionLeaseInterruption,
  RevokeExecutionLeaseResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import type {
  Participant,
  Space,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type {
  DeleteSpaceResponse,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import type {
  Artifact,
  ArtifactVersion,
  MemoryEntry,
  Transfer,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  ArtifactKind,
  MemoryEntryKind,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import type {
  UsageAttributionRevision,
  UsageQueryScope,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  Principal,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type {
  CanonicalBundleExportSnapshot,
} from "../../shared/ts/bundle-export-records.ts";

import {
  type RecoverySuccessorCancellationResult,
} from "./dltypes-group0.ts";

export interface ExecutionLeaseInterruptionResult {
  readonly revocation: RevokeExecutionLeaseResponse;
  readonly interruption?: ExecutionLeaseInterruption;
  readonly interruptionSha256?: Uint8Array;
  readonly requestingParticipantUid?: string;
  readonly issuedBeforeConsume: boolean;
  readonly replayed: boolean;
  readonly completionWon: boolean;
  readonly deliveryRequired: boolean;
  readonly deferredCommit?: {
    readonly spaceUid: string;
    readonly envelope: EventEnvelope;
    readonly attentionSequence?: bigint;
  };
}

export interface ExecutionLeaseInterruptionOptions {
  readonly requestingParticipantUid?: string;
  readonly deferPublish?: boolean;
}

export interface DurableAutonomySessionEndResult {
  readonly response: RevokeAutonomySessionResponse;
  readonly replayed: boolean;
  readonly grantAuditEnvelopes: readonly EventEnvelope[];
  readonly leaseCutoffs: readonly ExecutionLeaseInterruptionResult[];
  readonly recoverySuccessorCutoffs:
    readonly RecoverySuccessorCancellationResult[];
}

export interface AutonomySessionPageQuery {
  readonly states: readonly AutonomyState[];
  readonly limit: number;
  readonly spaceUid?: string;
  readonly delegatePrincipalUid?: string;
  readonly snapshotSequence?: bigint;
  readonly after?: AutonomySessionOrderKey;
}

export interface AutonomySessionOrderKey {
  readonly startedAuditSequence: bigint;
  readonly autonomySessionUid: string;
}

export interface AutonomySessionPage {
  readonly sessions: readonly AutonomySession[];
  readonly orders: readonly AutonomySessionOrderKey[];
  readonly snapshotSequence: bigint;
  readonly next?: AutonomySessionOrderKey;
}

export interface AutonomySessionSnapshot {
  readonly session?: AutonomySession;
  readonly snapshotSequence: bigint;
}

export interface AutonomyGenerationTeardownRequest {
  readonly autonomySessionUid: string;
  readonly executionLeaseUid: string;
  readonly workerGeneration: bigint;
  readonly terminalState:
    | ExecutionLeaseState.REVOKED
    | ExecutionLeaseState.EXPIRED;
  readonly requestSha256: Uint8Array;
  readonly endingSha256: Uint8Array;
}

export interface AutonomyGenerationTeardownReceipt
  extends AutonomyGenerationTeardownRequest {
  readonly nativeProof: Uint8Array;
  readonly observedAt: MessageShape<typeof TimestampSchema>;
  readonly confirmedAt: MessageShape<typeof TimestampSchema>;
  readonly receiptSha256: Uint8Array;
}

export interface ExecutionLeaseUsageSettlementBinding {
  readonly workerGeneration: bigint;
  readonly interruptionSha256: Uint8Array;
}

export interface UsageAttributionOrderKey {
  readonly occurredSeconds: bigint;
  readonly occurredNanos: number;
  readonly turnUid: string;
  readonly revisionCount: number;
}

export interface UsageAttributionReadQuery {
  readonly scope: UsageQueryScope;
  readonly occurredFromAt?: MessageShape<typeof TimestampSchema>;
  readonly occurredBeforeAt?: MessageShape<typeof TimestampSchema>;
  readonly allowedSpaceUids?: ReadonlySet<string>;
}

export interface UsageAttributionPageQuery extends UsageAttributionReadQuery {
  readonly includeSuperseded: boolean;
  readonly limit: number;
  readonly snapshotSequence?: bigint;
  readonly after?: UsageAttributionOrderKey;
}

export interface UsageAttributionPage {
  readonly attributions: readonly UsageAttributionRevision[];
  readonly snapshotSequence: bigint;
  readonly next?: UsageAttributionOrderKey;
}

export interface AutonomyApprovalPolicyInput {
  readonly ask: Ask;
  readonly variant: AutonomyApprovalVariant;
  readonly answeringPrincipalUid: string;
  readonly answeringParticipantUid: string;
  readonly at: MessageShape<typeof TimestampSchema>;
}

export interface AutonomyApprovalPolicyDecision {
  /** Complete registry, profile, identity, Budget, and policy evaluation revision. */
  readonly evaluationRevisionSha256: Uint8Array;
}

export interface DurableAutonomyApprovalPolicy {
  authorize(
    input: AutonomyApprovalPolicyInput): AutonomyApprovalPolicyDecision | undefined;
}

export interface DurableAgentTurnExecution {
  readonly turn: Turn;
  readonly dispatch: Dispatch;
  readonly currentExecutionLease?: {
    readonly lease: ExecutionLease;
    readonly state: ExecutionLeaseState;
  };
}

export interface DurableAgentSessionAttentionSource {
  readonly agentSession: AgentSession;
  readonly stateChangedAt: MessageShape<typeof TimestampSchema>;
  readonly turnUid?: string;
  readonly dispatchUid?: string;
  readonly pendingAskUid?: string;
}

export interface DurableQueuedTurnCancellationResult {
  readonly turn: Turn;
  readonly dispatch: Dispatch;
  readonly envelope?: EventEnvelope;
  readonly replayed: boolean;
}

export interface DurableBlockedDispatchCancellationResult {
  readonly dispatch: Dispatch;
  readonly envelopes: readonly EventEnvelope[];
}

export interface CreateDurableSpace {
  readonly space: Space;
  readonly defaultThread: Thread;
  readonly creator: Participant;
  readonly emittedAt?: Date;
}

export interface IdempotentSpaceCreationResult {
  readonly space: Space;
  readonly envelope?: EventEnvelope;
  readonly replayed: boolean;
}

export interface IdempotentDispatchCreationResult {
  readonly response: CreateDispatchResponse;
  readonly envelope?: EventEnvelope;
  readonly envelopes?: readonly EventEnvelope[];
  readonly replayed: boolean;
}

export interface VoiceRouteAnswerContext {
  readonly call: VoiceCall;
  readonly commitRequest: CommitPttRequest;
  readonly candidate: VoiceRouteCandidate;
}

export interface IdempotentTurnRegenerationResult {
  readonly response: RegenerateTurnResponse;
  readonly envelope?: EventEnvelope;
  readonly envelopes?: readonly EventEnvelope[];
  readonly replayed: boolean;
}

export interface IdempotentThreadCreationResult {
  readonly response: CreateThreadResponse;
  readonly envelope?: EventEnvelope;
  readonly replayed: boolean;
}

export interface IdempotentSpaceDeletionResult {
  readonly response: DeleteSpaceResponse;
  readonly replayed: boolean;
}

export interface DurableSpaceUpdateResult {
  readonly space: Space;
  readonly envelope?: EventEnvelope;
  readonly memoryEnvelopes?: readonly EventEnvelope[];
  readonly boardEnvelopes?: readonly EventEnvelope[];
}

export interface DurableThreadUpdateResult {
  readonly thread: Thread;
  readonly envelope?: EventEnvelope;
}

export interface HistoricalTurnView {
  readonly view: TurnView;
  readonly createdSequence: bigint;
  readonly createdOrdinal: number;
}

export interface HistoricalDispatch {
  readonly dispatch: Dispatch;
  readonly createdSequence: bigint;
}

export type DurableAttentionChangeListener = (sequence: bigint) => void;

export interface DurableMemoryCommit {
  readonly spaceUid: string;
  readonly firstSequence: bigint;
  readonly lastSequence: bigint;
}

export type DurableMemoryCommitListener = (commit: DurableMemoryCommit) => void;

export interface DurableBoardCommit {
  readonly spaceUid: string;
  readonly firstSequence: bigint;
  readonly lastSequence: bigint;
}

export type DurableBoardCommitListener = (commit: DurableBoardCommit) => void;

export interface DurableArtifactQuery {
  readonly kinds?: readonly ArtifactKind[];
  readonly includeArchived?: boolean;
}

export interface DurableArtifactRecord {
  readonly artifact: Artifact;
  readonly versions: readonly ArtifactVersion[];
}

export interface DurableArtifactProjection {
  readonly artifacts: readonly Artifact[];
  readonly asOfSequence: bigint;
}

export interface DurableArtifactLimits {
  readonly maxArtifactBytes: bigint;
  readonly quotaBytes?: bigint;
}

export interface DurableArtifactUpload {
  readonly transfer: Transfer;
  readonly artifactUid: string;
  readonly principalUid: string;
  readonly mediaType: string;
  readonly turnUid?: string;
  readonly dispatchUid?: string;
  readonly limits: DurableArtifactLimits;
}

export interface DurableArtifactDownload {
  readonly transfer: Transfer;
  readonly artifactUid: string;
  readonly version: number;
  readonly principalUid: string;
}

export interface DurableBundleImportUpload {
  readonly transfer: Transfer;
  readonly principalUid: string;
  readonly stageRef: string;
  readonly initiatingSessionUid: string;
  readonly initiatingOrigin: "loopback" | "non-loopback";
  readonly plaintextConfirmationDigest?: Uint8Array;
  readonly plaintextConfirmationRequestDigest?: Uint8Array;
}

export interface DurableBundleExportDownload {
  readonly transfer: Transfer;
  readonly principalUid: string;
  readonly spaceUid: string;
  readonly stageRef: string;
}

export interface IdempotentArtifactCreationResult {
  readonly artifact: Artifact;
  readonly envelope?: EventEnvelope;
  readonly replayed: boolean;
}

export interface IdempotentArtifactArchiveResult {
  readonly artifact: Artifact;
  readonly envelope?: EventEnvelope;
  readonly replayed: boolean;
}

export interface IdempotentTransferResult {
  readonly transfer: Transfer;
  readonly replayed: boolean;
}

export interface IdempotentTransferCommitResult extends IdempotentTransferResult {
  readonly createdVersion?: ArtifactVersion;
  readonly envelope?: EventEnvelope;
}

export interface DurableArtifactEvictionResult {
  readonly version: ArtifactVersion;
  readonly envelope?: EventEnvelope;
}

export interface VoiceStorageLimits {
  readonly maxCaptureDurationMilliseconds: number;
  readonly maxRawAudioBytes: number;
  readonly maxOfflineAudioRetentionMilliseconds: number;
  readonly maxFinalTranscriptBytes: number;
  readonly maxRouteCandidateCount: number;
  readonly maxSpokenTextScalarCount: number;
  readonly maxStreamedAudioBytes: number;
  readonly maxStreamedAudioDurationMilliseconds: number;
}

export interface IdempotentMemoryWriteResult {
  readonly entry: MemoryEntry;
  readonly envelope?: EventEnvelope;
  readonly replayed: boolean;
  /** Internal commit batch including any TTL archives that preceded the write. */
  readonly committedEnvelopes?: readonly EventEnvelope[];
}

export interface IdempotentMemoryArchiveResult {
  readonly entry: MemoryEntry;
  readonly envelope?: EventEnvelope;
  readonly replayed: boolean;
}

export interface DurableMemoryQuery {
  readonly kinds?: readonly MemoryEntryKind[];
  readonly tags?: readonly string[];
  readonly keys?: readonly string[];
  readonly includeSuperseded?: boolean;
  readonly includeArchived?: boolean;
  readonly createdAfterAt?: MessageShape<typeof TimestampSchema>;
  readonly createdBeforeAt?: MessageShape<typeof TimestampSchema>;
}

export interface DurableMemoryProjection {
  readonly entries: readonly MemoryEntry[];
  readonly asOfSequence: bigint;
}

export interface DurableSpaceSnapshot {
  readonly space: Space;
  readonly participants: readonly Participant[];
  readonly threads: readonly Thread[];
  readonly turns: readonly Turn[];
  readonly dispatches: readonly Dispatch[];
  readonly annotations: readonly Annotation[];
  readonly asks: readonly Ask[];
  readonly asOfSequence: bigint;
}

export interface DurableBundleExportSnapshot extends CanonicalBundleExportSnapshot {
  readonly conversationAsOfSequence: bigint;
  readonly memoryAsOfSequence: bigint;
}

export interface DurableBundleImportResult {
  readonly space: Space;
  readonly conversationEventCount: number;
  readonly memoryEventCount: number;
}

export interface DurableBundleImportLimits {
  readonly maxArtifactBytes: bigint;
  readonly quotaBytes?: bigint;
}

export type DurableTransferDomainKind =
  | "artifact_upload"
  | "artifact_download"
  | "bundle_export"
  | "bundle_import";

export interface DurableBundleImportCommitContext {
  readonly transfer: Transfer;
  readonly stageRef: string;
  readonly initiatingSessionUid: string;
  readonly initiatingOrigin: "loopback" | "non-loopback";
  readonly plaintextConfirmationDigest?: Uint8Array;
  readonly plaintextConfirmationRequestDigest?: Uint8Array;
}

export type DurableBundleImportCommitPreflight =
  | { readonly replayed: true; readonly transfer: Transfer }
  | { readonly replayed: false; readonly context: DurableBundleImportCommitContext };

export interface DurablePrincipalAuthorizationSnapshot {
  readonly principal: Principal;
  readonly sourceSeq: number;
  readonly sourceDigestSha256: Uint8Array;
}
