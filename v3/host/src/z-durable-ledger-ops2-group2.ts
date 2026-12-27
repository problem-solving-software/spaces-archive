
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import type {
  Ask,
  Dispatch,
  Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  RegenerateTurnResponse,
  TurnView,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";

import {
  type AutonomySession,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  AgentSession,
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentSessionState,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  AgentTurnProviderBinding,
  AgentTurnProviderTerminalReceipt,
  BindAgentTurnProviderRequest,
  BindAgentTurnProviderResponse,
  CompleteExecutionLeaseRequest,
  CompleteExecutionLeaseResponse,
  ExecutionLeaseInterruption,
  RecordAgentTurnProviderTerminalResponse,
  RevokeExecutionLeaseRequest,
  AcknowledgeExecutionLeaseInterruptionResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import type {
  MemoryEntry,
  Transfer,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  ArchiveMemoryEntryResponseSchema,
  WriteMemoryEntryResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";

import type {
  UsageAttributionRevision,
  UsageTotals,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  type VerifiedProviderTerminalEvidence,
} from "./provider-terminal-evidence.ts";
import {
  type VerifiedWorkerGenerationTeardown,
} from "./native-host-worker-relay.ts";
import {
  type VerifiedAutonomyLeaseAuthority,
} from "./autonomy-lease-authority.ts";

import {
  lgcAbortTransferIdempotent,
  lgcArchiveMemoryEntryIdempotencyResult,
  lgcArtifactStoreUsage,
  lgcAskStorageLimits,
  lgcAuditUsageAccountingProjection,
  lgcAutonomySessionAt,
  lgcBeginArtifactDownloadIdempotent,
  lgcBeginArtifactUploadIdempotent,
  lgcBeginBundleExportDownloadIdempotent,
  lgcBeginBundleImportUploadIdempotent,
  lgcBindAgentTurnProvider,
  lgcConfirmAutonomyGenerationTeardown,
  lgcExpireAutonomyAskInsideTransaction,
  lgcFailBundleImportTransfer,
  lgcFindAgentTurnAskPreparedResolution,
  lgcFindAgentTurnExecution,
  lgcFindAgentTurnProviderBinding,
  lgcFindAgentTurnProviderTerminalReceipt,
  lgcFindAgentTurnProviderTerminalResponse,
  lgcFindAsk,
  lgcFindAskAuthorizationSpaceUid,
  lgcFindAutonomyGenerationTeardown,
  lgcFindAutonomySession,
  lgcFindAutonomySessionAuthorizationScope,
  lgcFindCurrentMemoryEntryByKey,
  lgcFindExecutionLease,
  lgcFindExecutionLeaseCompletion,
  lgcFindExecutionLeaseInterruption,
  lgcFindExecutionLeaseInterruptionFinalization,
  lgcFindMemoryEntry,
  lgcFindTurnSpaceUid,
  lgcFindTurnView,
  lgcGetArtifact,
  lgcGetTransfer,
  lgcGetUsageTotals,
  lgcIssueCompatibleAgentTurnSuccessorLease,
  lgcIssueNarrowedAgentTurnReplacementLease,
  lgcIssueNarrowedAgentTurnSuccessorLease,
  lgcLatestUsageAttribution,
  lgcListArtifacts,
  lgcListAsksAt,
  lgcListAutonomySessionPage,
  lgcListPendingAgentTurnAskSessionLossCandidates,
  lgcListPendingAutonomyGenerationTeardowns,
  lgcListPendingExecutionLeaseInterruptions,
  lgcListPendingVoiceRouteAskDeadlines,
  lgcListPendingWireAskDeadlines,
  lgcListUsageAttributions,
  lgcMaterializeExpiredWireAsksInsideTransaction,
  lgcMemoryAt,
  lgcMemoryStreamBoundary,
  lgcPreflightBundleImportCommit,
  lgcReconcileBundleStages,
  lgcRecordAgentTurnProviderTerminal,
  lgcRegenerateTurnIdempotencyResult,
  lgcReplayAcceptedMemorySubscriptionPage,
  lgcReplayBundleExport,
  lgcReplayMemoryPage,
  lgcReplayTransferPage,
  lgcRequireCurrentAutonomyLeaseAuthorityInsideTransaction,
  lgcResolveDueWireAskInsideTransaction,
  lgcRetireAgentTurnAskForInterruptionInsideTransaction,
  lgcRetireAgentTurnAskForLostRuntimeInsideTransaction,
  lgcRevokeInitialIssuedAgentTurnInsideTransaction,
  lgcSendTransferChunk,
  lgcStoredRegenerateTurnResult,
  lgcSweepBundleStages,
  lgcTransferDomain,
  lgcTransferStreamBoundary,
  lgcUsageAccountingSequence,
  lgcValidateArtifactLimits,
  lgcValidateAutonomyApprovalProjectionInsideTransaction,
  lgcValidateAutonomyLeaseAuthority,
  lgcValidateProviderUsageReconciliationInsideTransaction,
  lgcValidateWireAskOwnersInsideTransaction,
  lgcVoiceRouteAskOwner,
  lgcWireAskOwner,
  lgcWithBundleExportSnapshot,
  lgcWriteMemoryEntryIdempotencyResult,
} from "./durable-ledger-ctx.ts";

import type {
  AskStorageLimits,
  AutonomyGenerationTeardownReceipt,
  AutonomyGenerationTeardownRequest,
  AutonomySessionPage,
  AutonomySessionPageQuery,
  AutonomySessionSnapshot,
  DurableAgentTurnAskPreparedResolution,
  DurableAgentTurnAskSessionLossCandidate,
  DurableAgentTurnExecution,
  DurableArtifactDownload,
  DurableArtifactLimits,
  DurableArtifactProjection,
  DurableArtifactQuery,
  DurableArtifactRecord,
  DurableArtifactUpload,
  DurableAskPageQuery,
  DurableBundleExportDownload,
  DurableBundleExportSnapshot,
  DurableBundleImportCommitPreflight,
  DurableBundleImportUpload,
  DurableIdempotencyKey,
  DurableMemoryProjection,
  DurableStreamBoundary,
  DurableTransferDomainKind,
  DurableWireAskDeadline,
  DurableWireAskOwner,
  IdempotentTransferResult,
  UsageAttributionPage,
  UsageAttributionPageQuery,
  UsageAttributionReadQuery,
} from "./durable-space-ledger.ts";

import {
  lg3CtxValue,
  type lg3Ctx,
} from "./z-durable-ledger-ops2-group0.ts";

export function lg3AskStorageLimits(
  ctx: lg3Ctx,

): AskStorageLimits {
    return lgcAskStorageLimits(lg3CtxValue(ctx));
  }

export function lg3VoiceRouteAskOwner(
  ctx: lg3Ctx,
  askUid: string,
): boolean {
    return lgcVoiceRouteAskOwner(lg3CtxValue(ctx), askUid);
  }

export function lg3ListPendingVoiceRouteAskDeadlines(
  ctx: lg3Ctx,

): readonly DurableWireAskDeadline[] {
    return lgcListPendingVoiceRouteAskDeadlines(lg3CtxValue(ctx));
  }

export function lg3RegenerateTurnIdempotencyResult(
  ctx: lg3Ctx,
  idempotency: DurableIdempotencyKey,
): RegenerateTurnResponse | undefined {
    return lgcRegenerateTurnIdempotencyResult(lg3CtxValue(ctx), idempotency);
  }

export function lg3StoredRegenerateTurnResult(
  ctx: lg3Ctx,
  idempotency: DurableIdempotencyKey,
): RegenerateTurnResponse | undefined {
    return lgcStoredRegenerateTurnResult(lg3CtxValue(ctx), idempotency);
  }

export function lg3WireAskOwner(
  ctx: lg3Ctx,
  askUid: string,
): DurableWireAskOwner | undefined {
    return lgcWireAskOwner(lg3CtxValue(ctx), askUid);
  }

export function lg3ListPendingWireAskDeadlines(
  ctx: lg3Ctx,

): readonly DurableWireAskDeadline[] {
    return lgcListPendingWireAskDeadlines(lg3CtxValue(ctx));
  }

export function lg3ResolveDueWireAskInsideTransaction(
  ctx: lg3Ctx,
  ask: Ask,
  at: Date,
): {
    readonly ask: Ask;
    readonly envelope: EventEnvelope;
    readonly attentionSequence: bigint;
  } | undefined {
    return lgcResolveDueWireAskInsideTransaction(lg3CtxValue(ctx), ask, at);
  }

export function lg3IssueCompatibleAgentTurnSuccessorLease(
  ctx: lg3Ctx,
  lease: ExecutionLease,
): ExecutionLease {
    return lgcIssueCompatibleAgentTurnSuccessorLease(lg3CtxValue(ctx), lease);
  }

export function lg3IssueNarrowedAgentTurnSuccessorLease(
  ctx: lg3Ctx,
  lease: ExecutionLease,
): ExecutionLease {
    return lgcIssueNarrowedAgentTurnSuccessorLease(lg3CtxValue(ctx), lease);
  }

export function lg3IssueNarrowedAgentTurnReplacementLease(
  ctx: lg3Ctx,
  lease: ExecutionLease,
): ExecutionLease {
    return lgcIssueNarrowedAgentTurnReplacementLease(lg3CtxValue(ctx), lease);
  }

export function lg3FindAgentTurnAskPreparedResolution(
  ctx: lg3Ctx,
  askUid: string,
): DurableAgentTurnAskPreparedResolution | undefined {
    return lgcFindAgentTurnAskPreparedResolution(lg3CtxValue(ctx), askUid);
  }

export function lg3ListPendingAgentTurnAskSessionLossCandidates(
  ctx: lg3Ctx,

): DurableAgentTurnAskSessionLossCandidate[] {
    return lgcListPendingAgentTurnAskSessionLossCandidates(lg3CtxValue(ctx));
  }

export function lg3RetireAgentTurnAskForInterruptionInsideTransaction(
  ctx: lg3Ctx,
  lease: ExecutionLease,
  session: AgentSession,
  workerGeneration: bigint,
  reasonRef: string,
  requestingParticipantUid: string | undefined,
  interruptedAt: MessageShape<typeof TimestampSchema>,
  interruptedDate: Date,
  postRetirementState:
      | AgentSessionState.RUNNING
      | AgentSessionState.INTERRUPTING = AgentSessionState.INTERRUPTING,
): {
    readonly askUid?: string;
    readonly envelope?: EventEnvelope;
    readonly attentionSequence?: bigint;
  } {
    return lgcRetireAgentTurnAskForInterruptionInsideTransaction(lg3CtxValue(ctx), lease, session, workerGeneration, reasonRef, requestingParticipantUid, interruptedAt, interruptedDate, postRetirementState);
  }

export function lg3RetireAgentTurnAskForLostRuntimeInsideTransaction(
  ctx: lg3Ctx,
  lease: ExecutionLease,
  session: AgentSession,
  resolutionKind: "agent_detached" | "session_lost",
  resolvedAt: MessageShape<typeof TimestampSchema>,
  resolvedDate: Date,
): {
    readonly askUid?: string;
    readonly envelope?: EventEnvelope;
    readonly attentionSequence?: bigint;
  } {
    return lgcRetireAgentTurnAskForLostRuntimeInsideTransaction(lg3CtxValue(ctx), lease, session, resolutionKind, resolvedAt, resolvedDate);
  }

export function lg3BindAgentTurnProvider(
  ctx: lg3Ctx,
  request: BindAgentTurnProviderRequest,
): BindAgentTurnProviderResponse {
    return lgcBindAgentTurnProvider(lg3CtxValue(ctx), request);
  }

export function lg3FindAgentTurnProviderBinding(
  ctx: lg3Ctx,
  turnUid: string,
): AgentTurnProviderBinding | undefined {
    return lgcFindAgentTurnProviderBinding(lg3CtxValue(ctx), turnUid);
  }

export function lg3RecordAgentTurnProviderTerminal(
  ctx: lg3Ctx,
  verifiedEvidence: VerifiedProviderTerminalEvidence,
): RecordAgentTurnProviderTerminalResponse {
    return lgcRecordAgentTurnProviderTerminal(lg3CtxValue(ctx), verifiedEvidence);
  }

export function lg3FindAgentTurnProviderTerminalReceipt(
  ctx: lg3Ctx,
  turnUid: string,
): AgentTurnProviderTerminalReceipt | undefined {
    return lgcFindAgentTurnProviderTerminalReceipt(lg3CtxValue(ctx), turnUid);
  }

export function lg3FindAgentTurnProviderTerminalResponse(
  ctx: lg3Ctx,
  turnUid: string,
  predecessorExecutionLeaseUid: string,
  idempotencyKey: string,
): RecordAgentTurnProviderTerminalResponse | undefined {
    return lgcFindAgentTurnProviderTerminalResponse(lg3CtxValue(ctx), turnUid, predecessorExecutionLeaseUid, idempotencyKey);
  }

export function lg3FindExecutionLease(
  ctx: lg3Ctx,
  executionLeaseUid: string,
): {
    readonly lease: ExecutionLease;
    readonly state: ExecutionLeaseState;
  } | undefined {
    return lgcFindExecutionLease(lg3CtxValue(ctx), executionLeaseUid);
  }

export function lg3ListPendingAutonomyGenerationTeardowns(
  ctx: lg3Ctx,

): readonly AutonomyGenerationTeardownRequest[] {
    return lgcListPendingAutonomyGenerationTeardowns(lg3CtxValue(ctx));
  }

export function lg3FindAutonomyGenerationTeardown(
  ctx: lg3Ctx,
  executionLeaseUid: string,
): AutonomyGenerationTeardownRequest | AutonomyGenerationTeardownReceipt | undefined {
    return lgcFindAutonomyGenerationTeardown(lg3CtxValue(ctx), executionLeaseUid);
  }

export function lg3ConfirmAutonomyGenerationTeardown(
  ctx: lg3Ctx,
  executionLeaseUid: string,
  teardown: VerifiedWorkerGenerationTeardown,
  at: Date = ctx.clock(),
): AutonomyGenerationTeardownReceipt {
    return lgcConfirmAutonomyGenerationTeardown(lg3CtxValue(ctx), executionLeaseUid, teardown, at);
  }

export function lg3LatestUsageAttribution(
  ctx: lg3Ctx,
  turnUid: string,
): UsageAttributionRevision | undefined {
    return lgcLatestUsageAttribution(lg3CtxValue(ctx), turnUid);
  }

export function lg3UsageAccountingSequence(
  ctx: lg3Ctx,

): bigint {
    return lgcUsageAccountingSequence(lg3CtxValue(ctx));
  }

export function lg3AuditUsageAccountingProjection(
  ctx: lg3Ctx,

): void {
    return lgcAuditUsageAccountingProjection(lg3CtxValue(ctx));
  }

export function lg3ListUsageAttributions(
  ctx: lg3Ctx,
  query: UsageAttributionPageQuery,
): UsageAttributionPage {
    return lgcListUsageAttributions(lg3CtxValue(ctx), query);
  }

export function lg3GetUsageTotals(
  ctx: lg3Ctx,
  query: UsageAttributionReadQuery,
): UsageTotals {
    return lgcGetUsageTotals(lg3CtxValue(ctx), query);
  }

export function lg3FindExecutionLeaseCompletion(
  ctx: lg3Ctx,
  executionLeaseUid: string,
): {
    readonly request: CompleteExecutionLeaseRequest;
    readonly response: CompleteExecutionLeaseResponse;
  } | undefined {
    return lgcFindExecutionLeaseCompletion(lg3CtxValue(ctx), executionLeaseUid);
  }

export function lg3FindExecutionLeaseInterruption(
  ctx: lg3Ctx,
  executionLeaseUid: string,
): {
    readonly request: RevokeExecutionLeaseRequest;
    readonly interruption: ExecutionLeaseInterruption;
    readonly interruptionSha256: Uint8Array;
    readonly requestingParticipantUid?: string;
    readonly retiredAgentTurnAskUid?: string;
  } | undefined {
    return lgcFindExecutionLeaseInterruption(lg3CtxValue(ctx), executionLeaseUid);
  }

export function lg3ListPendingExecutionLeaseInterruptions(
  ctx: lg3Ctx,

): readonly {
    readonly request: RevokeExecutionLeaseRequest;
    readonly interruption: ExecutionLeaseInterruption;
    readonly interruptionSha256: Uint8Array;
    readonly requestingParticipantUid?: string;
  }[] {
    return lgcListPendingExecutionLeaseInterruptions(lg3CtxValue(ctx));
  }

export function lg3FindExecutionLeaseInterruptionFinalization(
  ctx: lg3Ctx,
  executionLeaseUid: string,
): AcknowledgeExecutionLeaseInterruptionResponse | undefined {
    return lgcFindExecutionLeaseInterruptionFinalization(lg3CtxValue(ctx), executionLeaseUid);
  }

export function lg3MemoryStreamBoundary(
  ctx: lg3Ctx,
  spaceUid: string,
): DurableStreamBoundary {
    return lgcMemoryStreamBoundary(lg3CtxValue(ctx), spaceUid);
  }

export function lg3ReplayMemoryPage(
  ctx: lg3Ctx,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
    return lgcReplayMemoryPage(lg3CtxValue(ctx), spaceUid, fromSequence, limit, throughSequence);
  }

export function lg3ReplayAcceptedMemorySubscriptionPage(
  ctx: lg3Ctx,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
    return lgcReplayAcceptedMemorySubscriptionPage(lg3CtxValue(ctx), spaceUid, fromSequence, limit, throughSequence);
  }

export function lg3GetArtifact(
  ctx: lg3Ctx,
  artifactUid: string,
): DurableArtifactRecord {
    return lgcGetArtifact(lg3CtxValue(ctx), artifactUid);
  }

export function lg3ListArtifacts(
  ctx: lg3Ctx,
  spaceUid: string,
  query: DurableArtifactQuery = {},
  asOfSequence?: bigint,
): DurableArtifactProjection {
    return lgcListArtifacts(lg3CtxValue(ctx), spaceUid, query, asOfSequence);
  }

export function lg3ArtifactStoreUsage(
  ctx: lg3Ctx,
  spaceUid: string,
): bigint {
    return lgcArtifactStoreUsage(lg3CtxValue(ctx), spaceUid);
  }

export function lg3BeginArtifactUploadIdempotent(
  ctx: lg3Ctx,
  input: DurableArtifactUpload,
  idempotency: DurableIdempotencyKey,
): IdempotentTransferResult {
    return lgcBeginArtifactUploadIdempotent(lg3CtxValue(ctx), input, idempotency);
  }

export function lg3BeginArtifactDownloadIdempotent(
  ctx: lg3Ctx,
  input: DurableArtifactDownload,
  idempotency: DurableIdempotencyKey,
): IdempotentTransferResult {
    return lgcBeginArtifactDownloadIdempotent(lg3CtxValue(ctx), input, idempotency);
  }

export function lg3BeginBundleImportUploadIdempotent(
  ctx: lg3Ctx,
  input: DurableBundleImportUpload,
  idempotency: DurableIdempotencyKey,
): IdempotentTransferResult {
    return lgcBeginBundleImportUploadIdempotent(lg3CtxValue(ctx), input, idempotency);
  }

export function lg3BeginBundleExportDownloadIdempotent(
  ctx: lg3Ctx,
  input: DurableBundleExportDownload,
  idempotency: DurableIdempotencyKey,
): IdempotentTransferResult {
    return lgcBeginBundleExportDownloadIdempotent(lg3CtxValue(ctx), input, idempotency);
  }

export function lg3ReplayBundleExport(
  ctx: lg3Ctx,
  idempotency: DurableIdempotencyKey,
): Transfer | undefined {
    return lgcReplayBundleExport(lg3CtxValue(ctx), idempotency);
  }

export function lg3GetTransfer(
  ctx: lg3Ctx,
  transferUid: string,
  principalUid: string,
  at: Date = ctx.clock(),
): Transfer {
    return lgcGetTransfer(lg3CtxValue(ctx), transferUid, principalUid, at);
  }

export function lg3TransferDomain(
  ctx: lg3Ctx,
  transferUid: string,
  principalUid: string,
  at: Date = ctx.clock(),
): DurableTransferDomainKind {
    return lgcTransferDomain(lg3CtxValue(ctx), transferUid, principalUid, at);
  }

export function lg3PreflightBundleImportCommit(
  ctx: lg3Ctx,
  transferUid: string,
  principalUid: string,
  at: Date,
  idempotency: DurableIdempotencyKey,
): DurableBundleImportCommitPreflight {
    return lgcPreflightBundleImportCommit(lg3CtxValue(ctx), transferUid, principalUid, at, idempotency);
  }

export function lg3FailBundleImportTransfer(
  ctx: lg3Ctx,
  transferUid: string,
  principalUid: string,
  reason: string,
  at: Date = ctx.clock(),
): Transfer {
    return lgcFailBundleImportTransfer(lg3CtxValue(ctx), transferUid, principalUid, reason, at);
  }

export function lg3SweepBundleStages(
  ctx: lg3Ctx,
  at: Date = ctx.clock(),
): readonly string[] {
    return lgcSweepBundleStages(lg3CtxValue(ctx), at);
  }

export function lg3SendTransferChunk(
  ctx: lg3Ctx,
  transferUid: string,
  principalUid: string,
  chunkIndex: bigint,
  data: Uint8Array,
  at: Date = ctx.clock(),
): Transfer {
    return lgcSendTransferChunk(lg3CtxValue(ctx), transferUid, principalUid, chunkIndex, data, at);
  }

export function lg3AbortTransferIdempotent(
  ctx: lg3Ctx,
  transferUid: string,
  principalUid: string,
  at: Date,
  idempotency: DurableIdempotencyKey,
): IdempotentTransferResult {
    return lgcAbortTransferIdempotent(lg3CtxValue(ctx), transferUid, principalUid, at, idempotency);
  }

export function lg3TransferStreamBoundary(
  ctx: lg3Ctx,
  transferUid: string,
  principalUid: string,
  at: Date = ctx.clock(),
): DurableStreamBoundary {
    return lgcTransferStreamBoundary(lg3CtxValue(ctx), transferUid, principalUid, at);
  }

export function lg3ReplayTransferPage(
  ctx: lg3Ctx,
  transferUid: string,
  principalUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
  at: Date = ctx.clock(),
): readonly EventEnvelope[] {
    return lgcReplayTransferPage(lg3CtxValue(ctx), transferUid, principalUid, fromSequence, limit, throughSequence, at);
  }

export function lg3WriteMemoryEntryIdempotencyResult(
  ctx: lg3Ctx,
  idempotency: DurableIdempotencyKey,
): MessageShape<typeof WriteMemoryEntryResponseSchema> | undefined {
    return lgcWriteMemoryEntryIdempotencyResult(lg3CtxValue(ctx), idempotency);
  }

export function lg3FindMemoryEntry(
  ctx: lg3Ctx,
  memoryEntryUid: string,
): MemoryEntry | undefined {
    return lgcFindMemoryEntry(lg3CtxValue(ctx), memoryEntryUid);
  }

export function lg3FindCurrentMemoryEntryByKey(
  ctx: lg3Ctx,
  spaceUid: string,
  key: string,
): MemoryEntry | undefined {
    return lgcFindCurrentMemoryEntryByKey(lg3CtxValue(ctx), spaceUid, key);
  }

export function lg3MemoryAt(
  ctx: lg3Ctx,
  spaceUid: string,
  sequence: bigint,
): DurableMemoryProjection {
    return lgcMemoryAt(lg3CtxValue(ctx), spaceUid, sequence);
  }

export function lg3ArchiveMemoryEntryIdempotencyResult(
  ctx: lg3Ctx,
  idempotency: DurableIdempotencyKey,
): MessageShape<typeof ArchiveMemoryEntryResponseSchema> | undefined {
    return lgcArchiveMemoryEntryIdempotencyResult(lg3CtxValue(ctx), idempotency);
  }

export function lg3WithBundleExportSnapshot<T>(
  ctx: lg3Ctx,
  spaceUid: string,
  body: (snapshot: DurableBundleExportSnapshot) => T,
): T {
    return lgcWithBundleExportSnapshot(lg3CtxValue(ctx), spaceUid, body);
  }

export function lg3FindAgentTurnExecution(
  ctx: lg3Ctx,
  turnUid: string,
): DurableAgentTurnExecution | undefined {
    return lgcFindAgentTurnExecution(lg3CtxValue(ctx), turnUid);
  }

export function lg3FindAskAuthorizationSpaceUid(
  ctx: lg3Ctx,
  askUid: string,
): string | undefined {
    return lgcFindAskAuthorizationSpaceUid(lg3CtxValue(ctx), askUid);
  }

export function lg3FindAsk(
  ctx: lg3Ctx,
  askUid: string,
): Ask | undefined {
    return lgcFindAsk(lg3CtxValue(ctx), askUid);
  }

export function lg3ListAsksAt(
  ctx: lg3Ctx,
  query: DurableAskPageQuery,
): readonly Ask[] {
    return lgcListAsksAt(lg3CtxValue(ctx), query);
  }

export function lg3AutonomySessionAt(
  ctx: lg3Ctx,
  autonomySessionUid: string,
  snapshotSequence?: bigint,
): AutonomySessionSnapshot {
    return lgcAutonomySessionAt(lg3CtxValue(ctx), autonomySessionUid, snapshotSequence);
  }

export function lg3FindAutonomySession(
  ctx: lg3Ctx,
  autonomySessionUid: string,
): AutonomySession | undefined {
    return lgcFindAutonomySession(lg3CtxValue(ctx), autonomySessionUid);
  }

export function lg3FindAutonomySessionAuthorizationScope(
  ctx: lg3Ctx,
  autonomySessionUid: string,
): | { readonly hostWide: true }
    | { readonly spaceUid: string }
    | undefined {
    return lgcFindAutonomySessionAuthorizationScope(lg3CtxValue(ctx), autonomySessionUid);
  }

export function lg3ListAutonomySessionPage(
  ctx: lg3Ctx,
  query: AutonomySessionPageQuery,
): AutonomySessionPage {
    return lgcListAutonomySessionPage(lg3CtxValue(ctx), query);
  }

export function lg3ExpireAutonomyAskInsideTransaction(
  ctx: lg3Ctx,
  ask: Ask,
  _observingParticipantUid: string,
  at: Date,
): {
    readonly ask: Ask;
    readonly envelopes: readonly EventEnvelope[];
    readonly grantAuditEnvelopes: readonly EventEnvelope[];
    readonly attentionSequence: bigint;
  } {
    return lgcExpireAutonomyAskInsideTransaction(lg3CtxValue(ctx), ask, _observingParticipantUid, at);
  }

export function lg3FindTurnView(
  ctx: lg3Ctx,
  turnUid: string,
): TurnView | undefined {
    return lgcFindTurnView(lg3CtxValue(ctx), turnUid);
  }

export function lg3FindTurnSpaceUid(
  ctx: lg3Ctx,
  turnUid: string,
): string | undefined {
    return lgcFindTurnSpaceUid(lg3CtxValue(ctx), turnUid);
  }

export function lg3ValidateArtifactLimits(
  ctx: lg3Ctx,
  spaceUid: string,
  sizeBytes: bigint,
  limits: DurableArtifactLimits,
  contentSha256: Uint8Array,
): void {
    return lgcValidateArtifactLimits(lg3CtxValue(ctx), spaceUid, sizeBytes, limits, contentSha256);
  }

export function lg3ReconcileBundleStages(
  ctx: lg3Ctx,
  at: Date,
): void {
    return lgcReconcileBundleStages(lg3CtxValue(ctx), at);
  }

export function lg3RevokeInitialIssuedAgentTurnInsideTransaction(
  ctx: lg3Ctx,
  lease: ExecutionLease,
  request: RevokeExecutionLeaseRequest,
  state: ExecutionLeaseState.REVOKED | ExecutionLeaseState.EXPIRED,
  requestedAt: MessageShape<typeof TimestampSchema>,
  at: Date,
  requestingParticipantUid?: string,
): {
    readonly envelope: EventEnvelope;
    readonly spaceUid: string;
    readonly attentionSequence?: bigint;
  } {
    return lgcRevokeInitialIssuedAgentTurnInsideTransaction(lg3CtxValue(ctx), lease, request, state, requestedAt, at, requestingParticipantUid);
  }

export function lg3ValidateProviderUsageReconciliationInsideTransaction(
  ctx: lg3Ctx,
  turnUid: string,
  revisionCount: number,
): void {
    return lgcValidateProviderUsageReconciliationInsideTransaction(lg3CtxValue(ctx), turnUid, revisionCount);
  }

export function lg3MaterializeExpiredWireAsksInsideTransaction(
  ctx: lg3Ctx,
  at: Date,
): void {
    return lgcMaterializeExpiredWireAsksInsideTransaction(lg3CtxValue(ctx), at);
  }

export function lg3ValidateWireAskOwnersInsideTransaction(
  ctx: lg3Ctx,

): void {
    return lgcValidateWireAskOwnersInsideTransaction(lg3CtxValue(ctx));
  }

export function lg3ValidateAutonomyLeaseAuthority(
  ctx: lg3Ctx,
  lease: ExecutionLease,
  agentSession: AgentSession,
  turn: Turn,
  dispatch: Dispatch,
  trustedNow: Date,
  enforceStartIdleDeadline = true,
): VerifiedAutonomyLeaseAuthority | undefined {
    return lgcValidateAutonomyLeaseAuthority(lg3CtxValue(ctx), lease, agentSession, turn, dispatch, trustedNow, enforceStartIdleDeadline);
  }

export function lg3RequireCurrentAutonomyLeaseAuthorityInsideTransaction(
  ctx: lg3Ctx,
  lease: ExecutionLease,
  agentSession: AgentSession,
  turn: Turn,
  dispatch: Dispatch,
  trustedNow: Date,
): void {
    return lgcRequireCurrentAutonomyLeaseAuthorityInsideTransaction(lg3CtxValue(ctx), lease, agentSession, turn, dispatch, trustedNow);
  }

export function lg3ValidateAutonomyApprovalProjectionInsideTransaction(
  ctx: lg3Ctx,

): void {
    return lgcValidateAutonomyApprovalProjectionInsideTransaction(lg3CtxValue(ctx));
  }
