import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
  equals,
  fromBinary,
  toBinary,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  createHash,
} from "node:crypto";
import type {
  Dispatch,
  ReadCursor,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  BeginPttResponse,
  CommitPttResponse,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import {
  BeginPttResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import type {
  VoiceCall,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import {
  VoiceCallSchema,
  VoiceCallState,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import {
  AnnotationSchema,
  AskSchema,
  ContentPartSchema,
  DispatchStatus,
  DispatchStatusChangedSchema,
  DispatchTargetSchema,
  DispatchSchema,
  SpaceLedgerEventSchema,
  ThreadSchema,
  TurnSchema,
  TurnStatus,
  TurnCancelledSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  AgentSession,
  ExecutionLease,
  MaterializedExecutionContext,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentSessionSchema,
  AgentSessionState,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  MaterializedExecutionContextSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  BindAgentSessionProviderResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  AcknowledgeExecutionLeaseInterruptionResponseSchema,
  AgentTurnProviderSessionDisposition,
  AgentTurnProviderTerminalReceiptSchema,
  ExecutionLeaseInterruptionSchema,
  ExecutionInterruptionCleanupDisposition,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type {
  Participant,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import { ReportUsageResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import { UsageAttributionRevisionSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  type BundleStagingStore,
} from "./bundle-staging.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  ProviderTerminalEvidenceValidatorRegistry,
} from "./provider-terminal-evidence.ts";
import {
  requireVerifiedRecoverySuccessorTeardown,
  type VerifiedRecoverySuccessorTeardown,
} from "./native-host-worker-relay.ts";
import {
  canonicalRecoverySuccessorCancellationRequest,
  canonicalRecoverySuccessorCleanupProof,
  canonicalRecoverySuccessorPendingGenerationTeardownReceipt,
  createRecoverySuccessorCleanupProof,
  type RecoverySuccessorCancellationRequestFields,
  type RecoverySuccessorCleanupProof,
  type RecoverySuccessorCleanupProofFields,
} from "./recovery-successor-cleanup-proof.ts";
import {
  type AutonomyLeaseAuthorityResolver,
} from "./autonomy-lease-authority.ts";

import {
  RecoverySuccessorCleanupProofRow,
  accountingCapSiblingSuspensionDigest,
  accountingCapSiblingSuspensionFinalizationDigest,
  accountingCapSiblingSuspensionSetDigest,
  aggregateDispatchStatus,
  bytesEqual,
  compareAnnotationOrder,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  normalizeSQLiteError,
  projectConversation,
  requireExactRecoverySuccessor,
  requireInterruptionReason,
  requireMessage,
  requireUID,
  terminal,
  terminalDispatch,
  timestamp,
  timestampScalar,
  validateAgentTurnLeaseShape,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
  requireLiveSpace,
} from "./durable-space-ledger-kernel.ts";
import {
  validateRecoverySuccessorPendingGenerationTeardown,
  updateEntity,
  readJoinedMessages,
  executionLeaseRow,
  agentTurnExecutionRow,
} from "./durable-space-ledger-validators.ts";

import {
  appendInsideTransaction,
  readMessages,
  releaseBudgetReservationsForTurnInsideTransaction,
  validateDispatchAggregates,
} from "./durable-ledger-ops.ts";
import {
  ledgerAdmitParticipant,
  ledgerBeginPttIdempotencyResult,
  ledgerCommitPttIdempotencyResult,
  ledgerFindAgentSession,
  ledgerFindAgentSessionProviderBinding,
  ledgerFindParticipant,
  ledgerIntegrityCheck,
  ledgerJournalMode,
  ledgerLastSequence,
  ledgerListReadCursors,
  ledgerNextAuthorityExpiryDeadline,
  ledgerReplayAcceptedSubscriptionPage,
  ledgerReplayPage,
  ledgerTrustedNow,
} from "./durable-ledger-api.ts";
import {
  MAX_UINT64,
} from "./bridge-service-support.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  AskStorageLimits,
  BudgetAdmissionRuntimePolicy,
  BudgetStorageLimits,
  DurableAuthorityExpiryDeadline,
  DurableConversationProjection,
  DurableGrantEvaluatorAuthority,
  DurableGrantPromptPolicy,
  DurableIdempotencyKey,
  DurableStreamBoundary,
  RecoverySuccessorPendingGenerationTeardown,
  VoiceStorageLimits,
  WorkStorageLimits,
} from "./durable-space-ledger.ts";
import {
  MAXIMUM_WORKER_BODY_BYTES,
} from "./durable-space-ledger.ts";
import {
  AccountingCapSiblingSuspension,
  DurableSpaceSnapshot,
  IdempotentBeginPttResult,
  RecoverySuccessorCancellationResult,
} from "./durable-space-ledger.ts";

import {
  lgcFindBudgetPreconsumeGenerationTeardown,
} from "./dlctx-budget.ts";
import {
  lgcAdvanceAttentionSequenceInsideTransaction,
} from "./dlctx-group10.ts";
import {
  lgcFindAgentTurnProviderTerminalReceipt,
} from "./dlctx-group8.ts";
import {
  lgcParticipantInSpace,
} from "./dlctx-group9.ts";
import {
  lgcFindExecutionLeaseInterruption,
} from "./dlctx-lease.ts";
import {
  lgcFindExecutionLeaseWorkerGeneration,
  lgcFindNativeWorkerAbsenceReceipt,
} from "./dlctx-work.ts";
import {
  suspendAccountingCapSiblingsInsideTransaction,
  type AccountingCapSuspensionInput,
} from "./dlctx-accounting-cap-suspension.ts";
import {
  accountingCapIntelligenceSiblingSuspensionDigest,
  accountingCapIntelligenceSiblingSuspensionSetDigest,
  accountingCapIntelligenceTargetSuspensionDigest,
  intelligenceTurnCancellationRequestDigest,
} from "./dlctx-accounting-cap-intelligence-targets.ts";

export interface lgcCtx {
  readonly askStorageLimits: AskStorageLimits;
  readonly autonomyHostUid: string | undefined;
  readonly autonomyLeaseAuthorityResolver: | AutonomyLeaseAuthorityResolver
    | undefined;
  readonly boardEventMaxFrameBytes: number | undefined;
  readonly budgetAdmissionRuntimePolicy: | BudgetAdmissionRuntimePolicy
    | undefined;
  readonly budgetStorageLimits: BudgetStorageLimits;
  readonly bundleStaging: BundleStagingStore | undefined;
  readonly clock: () => Date;
  readonly database: Database;
  readonly grantAuditEventMaxFrameBytes: number | undefined;
  readonly grantEvaluatorAuthority: | DurableGrantEvaluatorAuthority
    | undefined;
  readonly grantPromptPolicy: DurableGrantPromptPolicy | undefined;
  readonly providerTerminalEvidenceValidators: ProviderTerminalEvidenceValidatorRegistry;
  readonly requiredParticipants: readonly Participant[];
  readonly voiceStorageLimits: VoiceStorageLimits;
  readonly workStorageLimits: WorkStorageLimits;
}

export function lgcTrustedNow(
  ctx: lgcCtx,

): Date {
    return ledgerTrustedNow(ctx.database, ctx.clock);
  }

export function lgcJournalMode(
  ctx: lgcCtx,

): string {
    return ledgerJournalMode(ctx.database);
  }

export function lgcIntegrityCheck(
  ctx: lgcCtx,

): string {
    return ledgerIntegrityCheck(ctx.database);
  }

export function lgcBeginPttIdempotencyResult(
  ctx: lgcCtx,
  idempotency: DurableIdempotencyKey,
): BeginPttResponse | undefined {
    return ledgerBeginPttIdempotencyResult(ctx.database, idempotency);
  }

export function lgcCommitPttIdempotencyResult(
  ctx: lgcCtx,
  idempotency: DurableIdempotencyKey,
): CommitPttResponse | undefined {
    return ledgerCommitPttIdempotencyResult(ctx.database, idempotency);
  }

export function lgcBeginPttIdempotent(
  ctx: lgcCtx,
  call: VoiceCall,
  response: BeginPttResponse,
  idempotency: DurableIdempotencyKey,
): IdempotentBeginPttResult {
    requireUID(call.callUid, "call_uid");
    requireUID(call.principalUid, "principal_uid");
    requireUID(call.participantUid, "participant_uid");
    requireUID(idempotency.key, "idempotency key");
    const provenance = requireMessage(call.provenance, "VoiceCall.provenance");
    requireUID(provenance.originatingClientUid, "originating_client_uid");
    if (
      call.state !== VoiceCallState.CAPTURING ||
      call.captureIdempotencyKey.length === 0 ||
      response.call === undefined ||
      !equals(VoiceCallSchema, response.call, call) ||
      response.limits === undefined ||
      idempotency.principalUid !== call.principalUid ||
      idempotency.requestBytes.byteLength === 0
    ) {
      throw new DurableLedgerInvariantError(
        "BeginPtt durable input is invalid");
    }

    const transaction = ctx.database.transaction(() => {
      const replay = lgcBeginPttIdempotencyResult(ctx, idempotency);
      if (replay !== undefined) {
        return { response: replay, replayed: true } satisfies IdempotentBeginPttResult;
      }
      const identity = ctx.database.query(
        `SELECT call_uid FROM voice_calls
         WHERE principal_uid = ? AND originating_client_uid = ?
           AND capture_idempotency_key = ?`).get(
        call.principalUid,
        provenance.originatingClientUid,
        call.captureIdempotencyKey) as { call_uid: string } | null;
      if (identity !== null && identity.call_uid !== call.callUid) {
        throw new DurableLedgerInvariantError(
          "voice capture identity already belongs to another call");
      }
      if (identity === null) {
        ctx.database.query(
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
          canonicalProtoBytes(VoiceCallSchema, call));
      }
      ctx.database.query(
        `INSERT INTO idempotency_results(
           principal_uid, method, idempotency_key, request, result_type, result
         ) VALUES (?, ?, ?, ?, ?, ?)`).run(
        idempotency.principalUid,
        idempotency.method,
        idempotency.key,
        idempotency.requestBytes,
        BeginPttResponseSchema.typeName,
        canonicalProtoBytes(BeginPttResponseSchema, response));
      return {
        response: clone(BeginPttResponseSchema, response),
        replayed: false,
      } satisfies IdempotentBeginPttResult;
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function lgcAdmitParticipant(
  ctx: lgcCtx,
  spaceUid: string,
  participant: Participant,
): void {
    return ledgerAdmitParticipant(ctx.database, spaceUid, participant);
  }

export function lgcFindAgentSessionProviderBinding(
  ctx: lgcCtx,
  agentSessionUid: string,
): BindAgentSessionProviderResponse | undefined {
    return ledgerFindAgentSessionProviderBinding(ctx.database, agentSessionUid);
  }

export function lgcRecordRecoverySuccessorCleanupProof(
  ctx: lgcCtx,
  successorExecutionLeaseUid: string,
  idempotencyKey: string,
): RecoverySuccessorCleanupProof {
    requireUID(successorExecutionLeaseUid, "successor_execution_lease_uid");
    if (idempotencyKey.length === 0) {
      throw new DurableLedgerInvariantError(
        "recovery successor cleanup proof requires an idempotency key");
    }
    const transaction = ctx.database.transaction(() => {
      const existing = ctx.database.query(
        `SELECT idempotency_key FROM recovery_successor_cleanup_proofs
         WHERE successor_execution_lease_uid = ?`).get(successorExecutionLeaseUid) as { idempotency_key: string } | null;
      if (existing !== null) {
        if (existing.idempotency_key !== idempotencyKey) {
          throw new DurableLedgerInvariantError(
            "recovery successor cleanup proof conflicts");
        }
        const proof = lgcFindRecoverySuccessorCleanupProof(ctx, 
          successorExecutionLeaseUid);
        if (proof === undefined) {
          throw new DurableLedgerInvariantError(
            "recovery successor cleanup proof disappeared");
        }
        return proof;
      }
      const nativeReceipt = lgcFindNativeWorkerAbsenceReceipt(ctx, 
        successorExecutionLeaseUid);
      if (nativeReceipt === undefined) {
        throw new DurableLedgerInvariantError(
          "recovery successor cleanup proof lacks native absence");
      }
      const successorRow = executionLeaseRow(ctx.database, successorExecutionLeaseUid);
      const successor = decodeStoredCanonical(
        ExecutionLeaseSchema,
        successorRow.message,
        "recovery cleanup successor lease is invalid");
      validateAgentTurnLeaseShape(successor);
      const predecessorRow = executionLeaseRow(ctx.database, 
        nativeReceipt.predecessorExecutionLeaseUid);
      const predecessor = decodeStoredCanonical(
        ExecutionLeaseSchema,
        predecessorRow.message,
        "recovery cleanup predecessor lease is invalid");
      validateAgentTurnLeaseShape(predecessor);
      requireExactRecoverySuccessor(predecessor, successor);
      const execution = agentTurnExecutionRow(ctx.database, successor.turnUid!);
      const providerReceipt = lgcFindAgentTurnProviderTerminalReceipt(ctx, 
        successor.turnUid!);
      if (
        providerReceipt === undefined ||
        providerReceipt.binding === undefined
      ) {
        throw new DurableLedgerInvariantError(
          "recovery successor cleanup proof lacks provider terminal evidence");
      }
      const providerReceiptSha256 = createHash("sha256")
        .update(canonicalProtoBytes(
          AgentTurnProviderTerminalReceiptSchema,
          providerReceipt))
        .digest();
      if (
        successorRow.state !== ExecutionLeaseState.ISSUED ||
        predecessorRow.state !== ExecutionLeaseState.REVOKED ||
        execution.current_execution_lease_uid !== successor.executionLeaseUid ||
        nativeReceipt.successorExecutionLeaseUid !== successor.executionLeaseUid ||
        nativeReceipt.predecessorExecutionLeaseUid !== predecessor.executionLeaseUid ||
        providerReceipt.predecessorExecutionLeaseUid !== predecessor.executionLeaseUid ||
        providerReceipt.binding.turnUid !== successor.turnUid ||
        providerReceipt.binding.agentSessionUid !== successor.agentSessionUid
      ) {
        throw new DurableLedgerInvariantError(
          "recovery successor cleanup proof facts do not share one execution");
      }
      const fields = {
        predecessorExecutionLeaseUid: predecessor.executionLeaseUid,
        workerGeneration: nativeReceipt.workerGeneration,
        successorExecutionLeaseUid: successor.executionLeaseUid,
        nativeAbsenceReceiptSha256: nativeReceipt.receiptSha256,
        providerTerminalReceiptSha256: providerReceiptSha256,
        providerTurnBindingSha256: providerReceipt.providerTurnBindingSha256,
        harnessRef: providerReceipt.harnessRef,
        providerRef: providerReceipt.providerRef,
        providerSessionRef: providerReceipt.binding.providerSessionRef,
        providerTurnRef: providerReceipt.binding.providerTurnRef,
        terminalSource: providerReceipt.terminalSource,
        terminalOutcome: providerReceipt.outcome,
        sessionDisposition: providerReceipt.sessionDisposition,
        assembledAt: timestamp(ctx.clock()),
        idempotencyKey,
      } satisfies RecoverySuccessorCleanupProofFields;
      const proof = createRecoverySuccessorCleanupProof(fields);
      const proofBytes = canonicalRecoverySuccessorCleanupProof(fields);
      ctx.database.query(
        `INSERT INTO recovery_successor_cleanup_proofs(
           successor_execution_lease_uid, provider_turn_uid,
           predecessor_execution_lease_uid,
           worker_generation, native_absence_receipt_sha256,
           provider_terminal_receipt_sha256, provider_turn_binding_sha256,
           harness_ref, provider_ref, provider_session_ref, provider_turn_ref,
           terminal_source, terminal_outcome, session_disposition,
           assembled_at, idempotency_key, proof_sha256, proof
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        proof.successorExecutionLeaseUid,
        successor.turnUid!,
        proof.predecessorExecutionLeaseUid,
        encodeSequence(proof.workerGeneration),
        proof.nativeAbsenceReceiptSha256,
        proof.providerTerminalReceiptSha256,
        proof.providerTurnBindingSha256,
        proof.harnessRef,
        proof.providerRef,
        proof.providerSessionRef,
        proof.providerTurnRef,
        proof.terminalSource,
        proof.terminalOutcome,
        proof.sessionDisposition,
        toBinary(TimestampSchema, proof.assembledAt, { writeUnknownFields: false }),
        proof.idempotencyKey,
        proof.proofSha256,
        proofBytes);
      return proof;
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function lgcFindRecoverySuccessorCleanupProof(
  ctx: lgcCtx,
  successorExecutionLeaseUid: string,
): RecoverySuccessorCleanupProof | undefined {
    requireUID(successorExecutionLeaseUid, "successor_execution_lease_uid");
    const row = ctx.database.query(
      `SELECT predecessor_execution_lease_uid, worker_generation,
              provider_turn_uid,
              native_absence_receipt_sha256, provider_terminal_receipt_sha256,
              provider_turn_binding_sha256, harness_ref, provider_ref,
              provider_session_ref, provider_turn_ref, terminal_source,
              terminal_outcome, session_disposition, assembled_at,
              idempotency_key, proof_sha256, proof
       FROM recovery_successor_cleanup_proofs
       WHERE successor_execution_lease_uid = ?`).get(successorExecutionLeaseUid) as RecoverySuccessorCleanupProofRow | null;
    if (row === null) return undefined;
    const nativeReceipt = lgcFindNativeWorkerAbsenceReceipt(ctx, 
      successorExecutionLeaseUid);
    const successor = decodeStoredCanonical(
      ExecutionLeaseSchema,
      executionLeaseRow(ctx.database, successorExecutionLeaseUid).message,
      "stored recovery cleanup successor lease is invalid");
    validateAgentTurnLeaseShape(successor);
    const providerReceipt = lgcFindAgentTurnProviderTerminalReceipt(ctx, successor.turnUid!);
    if (
      nativeReceipt === undefined ||
      providerReceipt === undefined ||
      providerReceipt.binding === undefined
    ) {
      throw new DurableLedgerInvariantError(
        "stored recovery successor cleanup proof lost a source receipt");
    }
    const providerReceiptSha256 = createHash("sha256")
      .update(canonicalProtoBytes(
        AgentTurnProviderTerminalReceiptSchema,
        providerReceipt))
      .digest();
    const fields = {
      predecessorExecutionLeaseUid: row.predecessor_execution_lease_uid,
      workerGeneration: decodeSequence(row.worker_generation),
      successorExecutionLeaseUid,
      nativeAbsenceReceiptSha256: Uint8Array.from(
        row.native_absence_receipt_sha256),
      providerTerminalReceiptSha256: Uint8Array.from(
        row.provider_terminal_receipt_sha256),
      providerTurnBindingSha256: Uint8Array.from(
        row.provider_turn_binding_sha256),
      harnessRef: row.harness_ref,
      providerRef: row.provider_ref,
      providerSessionRef: row.provider_session_ref,
      providerTurnRef: row.provider_turn_ref,
      terminalSource: row.terminal_source,
      terminalOutcome: row.terminal_outcome,
      sessionDisposition: row.session_disposition,
      assembledAt: decodeStoredCanonical(
        TimestampSchema,
        row.assembled_at,
        "stored recovery cleanup proof timestamp is invalid"),
      idempotencyKey: row.idempotency_key,
    } satisfies RecoverySuccessorCleanupProofFields;
    const proof = createRecoverySuccessorCleanupProof(fields);
    if (
      nativeReceipt.predecessorExecutionLeaseUid !==
        fields.predecessorExecutionLeaseUid ||
      nativeReceipt.workerGeneration !== fields.workerGeneration ||
      !bytesEqual(nativeReceipt.receiptSha256, fields.nativeAbsenceReceiptSha256) ||
      providerReceipt.predecessorExecutionLeaseUid !==
        fields.predecessorExecutionLeaseUid ||
      row.provider_turn_uid !== successor.turnUid ||
      !bytesEqual(providerReceiptSha256, fields.providerTerminalReceiptSha256) ||
      !bytesEqual(
        providerReceipt.providerTurnBindingSha256,
        fields.providerTurnBindingSha256) ||
      providerReceipt.harnessRef !== fields.harnessRef ||
      providerReceipt.providerRef !== fields.providerRef ||
      providerReceipt.binding.providerSessionRef !== fields.providerSessionRef ||
      providerReceipt.binding.providerTurnRef !== fields.providerTurnRef ||
      providerReceipt.terminalSource !== fields.terminalSource ||
      providerReceipt.outcome !== fields.terminalOutcome ||
      providerReceipt.sessionDisposition !== fields.sessionDisposition ||
      !bytesEqual(row.proof_sha256, proof.proofSha256) ||
      !bytesEqual(row.proof, canonicalRecoverySuccessorCleanupProof(fields))
    ) {
      throw new DurableLedgerInvariantError(
        "stored recovery successor cleanup proof is inconsistent");
    }
    return proof;
  }

export function lgcCancelRecoverySuccessorWithProofInsideTransaction(
  ctx: lgcCtx,
  request: RecoverySuccessorCancellationRequestFields,
  at: Date,
): RecoverySuccessorCancellationResult {
    requireUID(request.successorExecutionLeaseUid, "successor_execution_lease_uid");
    if (request.requestingParticipantUid !== undefined) {
      requireUID(request.requestingParticipantUid, "requesting_participant_uid");
    }
    requireInterruptionReason(
      request.state as ExecutionLeaseState.REVOKED | ExecutionLeaseState.EXPIRED,
      request.reasonRef);
    const requestBytes = canonicalRecoverySuccessorCancellationRequest(request);
    const requestSha256 = createHash("sha256").update(requestBytes).digest();
    const finalizedAt = timestamp(at);
    const existing = ctx.database.query(
        `SELECT requesting_participant_uid, request_version, attribution_kind,
                state, reason_ref, idempotency_key,
                cleanup_proof_sha256, request_sha256, request,
                committed_space_ledger_seq, finalized_at, pending_worker_generation,
                teardown_native_proof, teardown_observed_at, teardown_confirmed_at,
                teardown_receipt_sha256
         FROM recovery_successor_cancellations
         WHERE successor_execution_lease_uid = ?`).get(request.successorExecutionLeaseUid) as {
        state: ExecutionLeaseState.REVOKED | ExecutionLeaseState.EXPIRED;
        requesting_participant_uid: string | null;
        request_version: number;
        attribution_kind: number;
        reason_ref: string;
        idempotency_key: string;
        cleanup_proof_sha256: SQLiteBlob;
        request_sha256: SQLiteBlob;
        request: SQLiteBlob;
        committed_space_ledger_seq: SQLiteBlob;
        finalized_at: SQLiteBlob;
        pending_worker_generation: SQLiteBlob | null;
        teardown_native_proof: SQLiteBlob | null;
        teardown_observed_at: SQLiteBlob | null;
        teardown_confirmed_at: SQLiteBlob | null;
        teardown_receipt_sha256: SQLiteBlob | null;
      } | null;
    if (existing !== null) {
        if (
          !bytesEqual(existing.request_sha256, requestSha256) ||
          !bytesEqual(existing.request, requestBytes) ||
          !bytesEqual(existing.cleanup_proof_sha256, request.cleanupProofSha256)
        ) {
          throw new DurableLedgerInvariantError(
            "recovery successor cancellation conflicts");
        }
        const storedFinalizedAt = decodeStoredCanonical(
          TimestampSchema,
          existing.finalized_at,
          "stored recovery successor cancellation time is invalid");
        const leaseRow = executionLeaseRow(ctx.database, request.successorExecutionLeaseUid);
        const lease = decodeStoredCanonical(
          ExecutionLeaseSchema,
          leaseRow.message,
          "stored recovery successor cancellation lease is invalid");
        const turn = readRequired(ctx.database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
        const session = readRequired(ctx.database, 
          "agent_sessions",
          "agent_session_uid",
          lease.agentSessionUid!,
          AgentSessionSchema);
        const proof = lgcFindRecoverySuccessorCleanupProof(ctx, 
          request.successorExecutionLeaseUid);
        const expectedSessionState = proof?.sessionDisposition ===
            AgentTurnProviderSessionDisposition.REUSABLE
          ? AgentSessionState.READY
          : AgentSessionState.DISCONNECTED;
        const pendingWorkerGeneration = existing.pending_worker_generation === null
          ? undefined
          : decodeSequence(existing.pending_worker_generation);
        const durableWorkerGeneration = lgcFindExecutionLeaseWorkerGeneration(ctx, 
          request.successorExecutionLeaseUid);
        const teardown = validateRecoverySuccessorPendingGenerationTeardown(
          request.successorExecutionLeaseUid,
          existing.request_sha256,
          pendingWorkerGeneration,
          existing.teardown_native_proof,
          existing.teardown_observed_at,
          existing.teardown_confirmed_at,
          existing.teardown_receipt_sha256);
        if (
          proof === undefined ||
          !bytesEqual(proof.proofSha256, existing.cleanup_proof_sha256) ||
          existing.requesting_participant_uid !==
            (request.requestingParticipantUid ?? null) ||
          existing.request_version !==
            (request.systemAttributed === true ? 2 : 1) ||
          existing.attribution_kind !==
            (request.systemAttributed === true ? 2 : 1) ||
          existing.state !== request.state ||
          existing.reason_ref !== request.reasonRef ||
          existing.idempotency_key !== request.idempotencyKey ||
          pendingWorkerGeneration !== durableWorkerGeneration ||
          leaseRow.state !== existing.state ||
          turn.status !== TurnStatus.CANCELLED ||
          turn.completedAt === undefined ||
          !equals(TimestampSchema, turn.completedAt, storedFinalizedAt) ||
          session.state !== expectedSessionState
        ) {
          throw new DurableLedgerInvariantError(
            "stored recovery successor cancellation is inconsistent");
        }
        return {
          lease,
          state: existing.state,
          turn,
          agentSession: session,
          committedSpaceLedgerSeq: decodeSequence(
            existing.committed_space_ledger_seq),
          cleanupProofSha256: Uint8Array.from(existing.cleanup_proof_sha256),
          cancellationRequestSha256: Uint8Array.from(existing.request_sha256),
          ...(pendingWorkerGeneration === undefined
            ? {}
            : { pendingWorkerGeneration }),
          pendingGenerationTeardownConfirmed:
            pendingWorkerGeneration === undefined || teardown !== undefined,
          replayed: true as const,
        };
    }
    if (
      request.state === ExecutionLeaseState.EXPIRED &&
      request.systemAttributed !== true
    ) {
      throw new DurableLedgerInvariantError(
        "new recovery successor expiry must be system-attributed");
    }
    const proof = lgcFindRecoverySuccessorCleanupProof(ctx, 
        request.successorExecutionLeaseUid);
      if (
        proof === undefined ||
        !bytesEqual(proof.proofSha256, request.cleanupProofSha256)
      ) {
        throw new DurableLedgerInvariantError(
          "recovery successor cancellation lacks its exact cleanup proof");
      }
      const leaseRow = executionLeaseRow(ctx.database, request.successorExecutionLeaseUid);
      const lease = decodeStoredCanonical(
        ExecutionLeaseSchema,
        leaseRow.message,
        "recovery successor cancellation lease is invalid");
      validateAgentTurnLeaseShape(lease);
      const execution = agentTurnExecutionRow(ctx.database, lease.turnUid!);
      const turn = readRequired(ctx.database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
      const session = readRequired(ctx.database, 
        "agent_sessions",
        "agent_session_uid",
        lease.agentSessionUid!,
        AgentSessionSchema);
      const dispatch = readRequired(ctx.database, 
        "dispatches",
        "dispatch_uid",
        lease.dispatchUid!,
        DispatchSchema);
      const pendingWorkerGeneration = lgcFindExecutionLeaseWorkerGeneration(ctx, 
        lease.executionLeaseUid);
      if (
        leaseRow.state !== ExecutionLeaseState.ISSUED ||
        execution.current_execution_lease_uid !== lease.executionLeaseUid ||
        lease.predecessorExecutionLeaseUid !== proof.predecessorExecutionLeaseUid ||
        turn.status !== TurnStatus.RUNNING ||
        turn.startedAt === undefined ||
        turn.completedAt !== undefined ||
        turn.dispatchUid !== lease.dispatchUid ||
        turn.participantUid !== lease.participantUid ||
        session.state !== AgentSessionState.DISCONNECTED ||
        (
          request.requestingParticipantUid !== undefined &&
          lgcParticipantInSpace(ctx, 
              turn.spaceUid,
              request.requestingParticipantUid) === undefined
        ) ||
        dispatch.status !== DispatchStatus.RUNNING ||
        !dispatch.targets.some((target) =>
          target.turnUid === turn.turnUid &&
          target.participantUid === turn.participantUid &&
          target.turnStatus === TurnStatus.RUNNING
        )
      ) {
        throw new DurableLedgerInvariantError(
          "recovery successor cancellation lost its running execution");
      }
      const durationNanos = timestampScalar(
        finalizedAt,
        "recovery successor cancellation time") - timestampScalar(turn.startedAt, "Turn.started_at");
      if (durationNanos < 0n) {
        throw new DurableLedgerInvariantError(
          "recovery successor cancellation predates Turn start");
      }
      const changed = ctx.database.query(
        `UPDATE execution_leases SET state = ?
         WHERE execution_lease_uid = ? AND state = ?`).run(
        request.state,
        lease.executionLeaseUid,
        ExecutionLeaseState.ISSUED);
      if (changed.changes !== 1) {
        throw new DurableLedgerInvariantError(
          "recovery successor cancellation lease CAS lost");
      }
      const targets = dispatch.targets.map((target) =>
        create(DispatchTargetSchema, {
          participantUid: target.participantUid,
          turnUid: target.turnUid,
          turnStatus: target.turnUid === turn.turnUid
            ? TurnStatus.CANCELLED
            : target.turnStatus,
        })
      );
      const dispatchStatus = aggregateDispatchStatus(
        targets.map((target) => target.turnStatus));
      const dispatchSnapshot = create(DispatchStatusChangedSchema, {
        dispatchUid: dispatch.dispatchUid,
        status: dispatchStatus,
        targets,
        ...(terminalDispatch(dispatchStatus) ? { completedAt: finalizedAt } : {}),
      });
      const envelope = appendInsideTransaction(ctx.database, ctx.askStorageLimits, ctx.boardEventMaxFrameBytes, ctx.clock, session.spaceUid, {
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "turnCancelled",
            value: create(TurnCancelledSchema, {
              turnUid: turn.turnUid,
              ...(turn.usage === undefined ? {} : { usage: turn.usage }),
              completedAt: finalizedAt,
              durationMs: durationNanos / 1_000_000n,
              dispatchStatusChanged: dispatchSnapshot,
            }),
          },
        }),
        ...(request.requestingParticipantUid === undefined
          ? {}
          : { participantUid: request.requestingParticipantUid }),
        emittedAt: at,
      });
      releaseBudgetReservationsForTurnInsideTransaction(ctx.database, 
        turn.turnUid,
        finalizedAt);
      session.state = proof.sessionDisposition ===
          AgentTurnProviderSessionDisposition.REUSABLE
        ? AgentSessionState.READY
        : AgentSessionState.DISCONNECTED;
      session.lastError = session.state === AgentSessionState.DISCONNECTED
        ? create(ErrorSchema, {
          code: ErrorCode.CANCELLED,
          message: "provider terminal state is not proven reusable",
          retryable: true,
        })
        : undefined;
      session.updatedAt = clone(TimestampSchema, finalizedAt);
      const attentionChanged = updateEntity(ctx.database, 
        "agent_sessions",
        "agent_session_uid",
        session.agentSessionUid,
        AgentSessionSchema,
        session);
      ctx.database.query(
        `INSERT INTO recovery_successor_cancellations(
           successor_execution_lease_uid, cleanup_proof_sha256,
           requesting_participant_uid, request_version, attribution_kind,
           state, reason_ref, idempotency_key,
           request_sha256, request, committed_space_ledger_seq, finalized_at,
           pending_worker_generation
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        lease.executionLeaseUid,
        proof.proofSha256,
        request.requestingParticipantUid ?? null,
        request.systemAttributed === true ? 2 : 1,
        request.systemAttributed === true ? 2 : 1,
        request.state,
        request.reasonRef,
        request.idempotencyKey,
        requestSha256,
        requestBytes,
        encodeSequence(envelope.seq),
        toBinary(TimestampSchema, finalizedAt, { writeUnknownFields: false }),
        pendingWorkerGeneration === undefined
          ? null
          : encodeSequence(pendingWorkerGeneration));
      validateDispatchAggregates(ctx.database, session.spaceUid);
      return {
        lease,
        state: request.state as ExecutionLeaseState.REVOKED | ExecutionLeaseState.EXPIRED,
        turn: readRequired(ctx.database, "turns", "turn_uid", turn.turnUid, TurnSchema),
        agentSession: session,
        committedSpaceLedgerSeq: envelope.seq,
        cleanupProofSha256: Uint8Array.from(proof.proofSha256),
        cancellationRequestSha256: Uint8Array.from(requestSha256),
        ...(pendingWorkerGeneration === undefined
          ? {}
          : { pendingWorkerGeneration }),
        pendingGenerationTeardownConfirmed: pendingWorkerGeneration === undefined,
        replayed: false as const,
        envelope,
        ...(attentionChanged
          ? {
            attentionSequence:
              lgcAdvanceAttentionSequenceInsideTransaction(ctx),
          }
          : {}),
      };
  }

export function lgcFindRecoverySuccessorPendingGenerationTeardown(
  ctx: lgcCtx,
  successorExecutionLeaseUid: string,
): RecoverySuccessorPendingGenerationTeardown | undefined {
    requireUID(successorExecutionLeaseUid, "successor_execution_lease_uid");
    const row = ctx.database.query(
      `SELECT request_sha256, pending_worker_generation, teardown_native_proof,
              teardown_observed_at, teardown_confirmed_at, teardown_receipt_sha256
       FROM recovery_successor_cancellations
       WHERE successor_execution_lease_uid = ?`).get(successorExecutionLeaseUid) as {
      request_sha256: SQLiteBlob;
      pending_worker_generation: SQLiteBlob | null;
      teardown_native_proof: SQLiteBlob | null;
      teardown_observed_at: SQLiteBlob | null;
      teardown_confirmed_at: SQLiteBlob | null;
      teardown_receipt_sha256: SQLiteBlob | null;
    } | null;
    if (row === null || row.pending_worker_generation === null) return undefined;
    const workerGeneration = decodeSequence(row.pending_worker_generation);
    if (
      lgcFindExecutionLeaseWorkerGeneration(ctx, successorExecutionLeaseUid) !==
        workerGeneration
    ) {
      throw new DurableLedgerInvariantError(
        "stored recovery successor teardown generation is not latest");
    }
    const confirmed = validateRecoverySuccessorPendingGenerationTeardown(
      successorExecutionLeaseUid,
      row.request_sha256,
      workerGeneration,
      row.teardown_native_proof,
      row.teardown_observed_at,
      row.teardown_confirmed_at,
      row.teardown_receipt_sha256);
    return {
      successorExecutionLeaseUid,
      cancellationRequestSha256: Uint8Array.from(row.request_sha256),
      workerGeneration,
      ...(confirmed === undefined ? {} : confirmed),
    };
  }

export function lgcListPendingRecoverySuccessorGenerationTeardowns(
  ctx: lgcCtx,

): readonly RecoverySuccessorPendingGenerationTeardown[] {
    const rows = ctx.database.query(
      `SELECT successor_execution_lease_uid
       FROM recovery_successor_cancellations
       WHERE pending_worker_generation IS NOT NULL
         AND teardown_receipt_sha256 IS NULL
       ORDER BY successor_execution_lease_uid`).all() as Array<{ successor_execution_lease_uid: string }>;
    return rows.map((row) => {
      const pending = lgcFindRecoverySuccessorPendingGenerationTeardown(ctx, 
        row.successor_execution_lease_uid);
      if (pending === undefined || pending.receiptSha256 !== undefined) {
        throw new DurableLedgerInvariantError(
          "pending recovery successor generation teardown disappeared");
      }
      return pending;
    });
  }

export function lgcConfirmRecoverySuccessorPendingGenerationTeardown(
  ctx: lgcCtx,
  successorExecutionLeaseUid: string,
  teardown: VerifiedRecoverySuccessorTeardown,
  at: Date = ctx.clock(),
): RecoverySuccessorPendingGenerationTeardown {
    requireUID(successorExecutionLeaseUid, "successor_execution_lease_uid");
    const trustedTeardown = requireVerifiedRecoverySuccessorTeardown(teardown);
    const observedAt = timestamp(at);
    const confirmedAt = timestamp(at);
    const transaction = ctx.database.transaction(() => {
      const row = ctx.database.query(
        `SELECT request_sha256, pending_worker_generation, teardown_native_proof,
                teardown_observed_at, teardown_confirmed_at, teardown_receipt_sha256
         FROM recovery_successor_cancellations
         WHERE successor_execution_lease_uid = ?`).get(successorExecutionLeaseUid) as {
        request_sha256: SQLiteBlob;
        pending_worker_generation: SQLiteBlob | null;
        teardown_native_proof: SQLiteBlob | null;
        teardown_observed_at: SQLiteBlob | null;
        teardown_confirmed_at: SQLiteBlob | null;
        teardown_receipt_sha256: SQLiteBlob | null;
      } | null;
      if (row === null || row.pending_worker_generation === null) {
        throw new DurableLedgerInvariantError(
          "recovery successor has no pending generation teardown");
      }
      const workerGeneration = decodeSequence(row.pending_worker_generation);
      if (
        trustedTeardown.workerGeneration !== workerGeneration ||
        !bytesEqual(
          trustedTeardown.cancellationRequestSha256,
          row.request_sha256)
      ) {
        throw new DurableLedgerInvariantError(
          "recovery successor teardown binding mismatch");
      }
      if (
        lgcFindExecutionLeaseWorkerGeneration(ctx, successorExecutionLeaseUid) !==
          workerGeneration
      ) {
        throw new DurableLedgerInvariantError(
          "recovery successor teardown generation is not latest");
      }
      const existing = validateRecoverySuccessorPendingGenerationTeardown(
        successorExecutionLeaseUid,
        row.request_sha256,
        workerGeneration,
        row.teardown_native_proof,
        row.teardown_observed_at,
        row.teardown_confirmed_at,
        row.teardown_receipt_sha256);
      if (existing !== undefined) {
        if (!bytesEqual(existing.nativeProof!, trustedTeardown.nativeProof)) {
          throw new DurableLedgerInvariantError(
            "recovery successor teardown proof conflicts");
        }
        return {
          successorExecutionLeaseUid,
          cancellationRequestSha256: Uint8Array.from(row.request_sha256),
          workerGeneration,
          ...existing,
        };
      }
      const receiptFields = {
        successorExecutionLeaseUid,
        cancellationRequestSha256: Uint8Array.from(row.request_sha256),
        workerGeneration,
        nativeProof: trustedTeardown.nativeProof,
        observedAt,
        confirmedAt,
      };
      const receiptSha256 = createHash("sha256")
        .update(
          canonicalRecoverySuccessorPendingGenerationTeardownReceipt(
            receiptFields))
        .digest();
      const changed = ctx.database.query(
        `UPDATE recovery_successor_cancellations
         SET teardown_native_proof = ?, teardown_observed_at = ?,
             teardown_confirmed_at = ?, teardown_receipt_sha256 = ?
         WHERE successor_execution_lease_uid = ?
           AND pending_worker_generation = ?
           AND teardown_native_proof IS NULL
           AND teardown_observed_at IS NULL
           AND teardown_confirmed_at IS NULL
           AND teardown_receipt_sha256 IS NULL`).run(
        trustedTeardown.nativeProof,
        toBinary(TimestampSchema, observedAt, { writeUnknownFields: false }),
        toBinary(TimestampSchema, confirmedAt, { writeUnknownFields: false }),
        receiptSha256,
        successorExecutionLeaseUid,
        encodeSequence(workerGeneration));
      if (changed.changes !== 1) {
        throw new DurableLedgerInvariantError(
          "recovery successor teardown confirmation CAS lost");
      }
      return {
        successorExecutionLeaseUid,
        cancellationRequestSha256: Uint8Array.from(row.request_sha256),
        workerGeneration,
        nativeProof: Uint8Array.from(trustedTeardown.nativeProof),
        observedAt,
        confirmedAt,
        receiptSha256: Uint8Array.from(receiptSha256),
      };
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function lgcFindAccountingCapSiblingSuspension(
  ctx: lgcCtx,
  executionLeaseUid: string,
): AccountingCapSiblingSuspension | undefined {
    requireUID(executionLeaseUid, "execution_lease_uid");
    const row = ctx.database.query(
      `SELECT suspension.trigger_execution_lease_uid,
              suspension.trigger_intelligence_turn_uid,
              suspension.intelligence_lane,
              suspension.trigger_idempotency_key,
              suspension.trigger_turn_uid,
              suspension.trigger_revision_count,
              suspension.dispatch_uid, suspension.prior_lease_state,
              suspension.worker_generation,
              suspension.interruption_sha256,
              suspension.requested_at, suspension.suspension_sha256,
              COALESCE(report.response, revision.message) AS trigger_response,
              finalization.cleanup_disposition,
              finalization.idempotency_key AS final_idempotency_key,
              finalization.request_sha256 AS final_request_sha256,
              finalization.request AS final_request,
              finalization.response_sha256 AS final_response_sha256,
              finalization.response AS final_response,
              finalization.worker_generation AS final_worker_generation,
              finalization.interruption_sha256 AS
                final_interruption_sha256,
              finalization.finalized_at, finalization.finalization_sha256
       FROM accounting_cap_sibling_suspensions AS suspension
       LEFT JOIN execution_lease_usage_reports AS report
         ON report.execution_lease_uid =
              suspension.trigger_execution_lease_uid
        AND report.idempotency_key =
              suspension.trigger_idempotency_key
       LEFT JOIN usage_attribution_revisions AS revision
         ON revision.turn_uid = suspension.trigger_intelligence_turn_uid
        AND revision.revision_count = suspension.trigger_revision_count
       LEFT JOIN accounting_cap_sibling_suspension_finalizations
         AS finalization
         ON finalization.execution_lease_uid =
              suspension.execution_lease_uid
       WHERE suspension.execution_lease_uid = ?`).get(executionLeaseUid) as {
      trigger_execution_lease_uid: string | null;
      trigger_intelligence_turn_uid: string | null;
      intelligence_lane: number;
      trigger_idempotency_key: string;
      trigger_turn_uid: string;
      trigger_revision_count: number;
      dispatch_uid: string;
      prior_lease_state: number;
      worker_generation: SQLiteBlob | null;
      interruption_sha256: SQLiteBlob | null;
      requested_at: SQLiteBlob;
      suspension_sha256: SQLiteBlob;
      trigger_response: SQLiteBlob;
      cleanup_disposition: number | null;
      final_idempotency_key: string | null;
      final_request_sha256: SQLiteBlob | null;
      final_request: SQLiteBlob | null;
      final_response_sha256: SQLiteBlob | null;
      final_response: SQLiteBlob | null;
      final_worker_generation: SQLiteBlob | null;
      final_interruption_sha256: SQLiteBlob | null;
      finalized_at: SQLiteBlob | null;
      finalization_sha256: SQLiteBlob | null;
    } | null;
    if (row === null) return undefined;
    const triggerResponse = row.intelligence_lane === 0
      ? decodeStoredCanonical(
          ReportUsageResponseSchema,
          row.trigger_response,
          "stored accounting suspension trigger response is invalid",
        )
      : undefined;
    const attribution = row.intelligence_lane === 0
      ? triggerResponse?.attribution
      : decodeStoredCanonical(
          UsageAttributionRevisionSchema,
          row.trigger_response,
          "stored Intelligence suspension attribution is invalid",
        );
    const requestedAt = decodeStoredCanonical(
      TimestampSchema,
      row.requested_at,
      "stored accounting suspension cutoff is invalid");
    const priorLeaseState = row.prior_lease_state as
      | ExecutionLeaseState.ISSUED
      | ExecutionLeaseState.CONSUMED;
    const workerGeneration = row.worker_generation === null
      ? undefined
      : decodeSequence(row.worker_generation);
    const allocatedWorkerGeneration =
      lgcFindExecutionLeaseWorkerGeneration(ctx, executionLeaseUid);
    const pendingGenerationTeardown =
      priorLeaseState === ExecutionLeaseState.ISSUED
        ? lgcFindBudgetPreconsumeGenerationTeardown(ctx, executionLeaseUid)
        : undefined;
    const storedInterruption = priorLeaseState === ExecutionLeaseState.CONSUMED
      ? lgcFindExecutionLeaseInterruption(ctx, executionLeaseUid)
      : undefined;
    if (
      attribution === undefined ||
      attribution.turnUid !== row.trigger_turn_uid ||
      attribution.usageRevisionCount !== row.trigger_revision_count ||
      (row.intelligence_lane === 0
        ? attribution.executionLeaseUid !== row.trigger_execution_lease_uid ||
          row.trigger_intelligence_turn_uid !== null
        : attribution.executionLeaseUid !== undefined ||
          attribution.turnUid !== row.trigger_intelligence_turn_uid ||
          row.trigger_execution_lease_uid !== null) ||
      attribution.dispatchUid !== row.dispatch_uid ||
      (row.intelligence_lane === 0 &&
        (!triggerResponse!.stopRequired ||
          (triggerResponse!.exceeded === undefined &&
            triggerResponse!.dispatchAggregateUsageCapExceeded === undefined))) ||
      (
        priorLeaseState !== ExecutionLeaseState.ISSUED &&
        priorLeaseState !== ExecutionLeaseState.CONSUMED
      ) ||
      (
        priorLeaseState === ExecutionLeaseState.ISSUED
          ? workerGeneration !== undefined ||
            row.interruption_sha256 !== null ||
            storedInterruption !== undefined ||
            (
              allocatedWorkerGeneration === undefined
                ? pendingGenerationTeardown !== undefined
                : pendingGenerationTeardown?.request.workerGeneration !==
                  allocatedWorkerGeneration
            )
          : workerGeneration === undefined ||
            row.interruption_sha256 === null ||
            storedInterruption === undefined ||
            storedInterruption.request.reasonRef !==
              "accounting_cap_exceeded" ||
            storedInterruption.interruption.state !==
              ExecutionLeaseState.REVOKED ||
            storedInterruption.interruption.workerGeneration !==
              workerGeneration ||
            !bytesEqual(
              storedInterruption.interruptionSha256,
              row.interruption_sha256)
      ) ||
      !bytesEqual(row.suspension_sha256, row.intelligence_lane === 0
        ? accountingCapSiblingSuspensionDigest({
          executionLeaseUid,
          triggerExecutionLeaseUid: row.trigger_execution_lease_uid!,
          triggerIdempotencyKey: row.trigger_idempotency_key,
          triggerTurnUid: row.trigger_turn_uid,
          triggerRevisionCount: row.trigger_revision_count,
          triggerResponseSha256: createHash("sha256")
            .update(row.trigger_response)
            .digest(),
          dispatchUid: row.dispatch_uid,
          priorLeaseState,
          ...(workerGeneration === undefined
            ? {}
            : { workerGeneration }),
          ...(row.interruption_sha256 === null
            ? {}
            : {
              interruptionSha256:
                Uint8Array.from(row.interruption_sha256),
            }),
          requestedAt,
        })
        : accountingCapIntelligenceSiblingSuspensionDigest({
          executionLeaseUid,
          triggerIntelligenceTurnUid: row.trigger_intelligence_turn_uid!,
          triggerIdempotencyKey: row.trigger_idempotency_key,
          triggerRevisionCount: row.trigger_revision_count,
          triggerResponseSha256: createHash("sha256")
            .update(row.trigger_response)
            .digest(),
          dispatchUid: row.dispatch_uid,
          priorLeaseState,
          ...(workerGeneration === undefined ? {} : { workerGeneration }),
          ...(row.interruption_sha256 === null
            ? {}
            : { interruptionSha256: Uint8Array.from(row.interruption_sha256) }),
          requestedAt,
        }))
    ) {
      throw new DurableLedgerInvariantError(
        "stored accounting cap sibling suspension is inconsistent");
    }
    const finalization = row.final_response === null
      ? undefined
      : decodeStoredCanonical(
        AcknowledgeExecutionLeaseInterruptionResponseSchema,
        row.final_response,
        "stored accounting suspension finalization is invalid");
    const finalColumns = [
      row.cleanup_disposition,
      row.final_idempotency_key,
      row.final_request_sha256,
      row.final_request,
      row.final_response_sha256,
      row.final_response,
      row.final_worker_generation,
      row.final_interruption_sha256,
      row.finalized_at,
      row.finalization_sha256,
    ];
    if (
      !finalColumns.every((value) => value === null) &&
      (
        finalColumns.some((value) => value === null) ||
        finalization === undefined ||
        priorLeaseState !== ExecutionLeaseState.CONSUMED ||
        workerGeneration === undefined ||
        row.interruption_sha256 === null ||
        finalization.lease?.executionLeaseUid !== executionLeaseUid ||
        finalization.state !== ExecutionLeaseState.REVOKED ||
        finalization.turn?.status !== TurnStatus.RUNNING ||
        finalization.agentSession?.state !==
          AgentSessionState.DISCONNECTED ||
        !bytesEqual(
          row.final_request_sha256!,
          createHash("sha256").update(row.final_request!).digest()) ||
        !bytesEqual(
          row.final_response_sha256!,
          createHash("sha256").update(row.final_response!).digest()) ||
        decodeSequence(row.final_worker_generation!) !==
          workerGeneration ||
        !bytesEqual(
          row.final_interruption_sha256!,
          row.interruption_sha256) ||
        !bytesEqual(
          row.finalization_sha256!,
          accountingCapSiblingSuspensionFinalizationDigest({
            executionLeaseUid,
            cleanupDisposition: row.cleanup_disposition! as
              ExecutionInterruptionCleanupDisposition,
            requestSha256: row.final_request_sha256!,
            responseSha256: row.final_response_sha256!,
            workerGeneration,
            interruptionSha256: row.interruption_sha256,
            finalizedAt: decodeStoredCanonical(
              TimestampSchema,
              row.finalized_at!,
              "stored accounting suspension finalization time is invalid"),
          }))
      )
    ) {
      throw new DurableLedgerInvariantError(
        "stored accounting suspension finalization lost nonterminal state");
    }
    return {
      executionLeaseUid,
      ...(row.trigger_execution_lease_uid === null
        ? {}
        : { triggerExecutionLeaseUid: row.trigger_execution_lease_uid }),
      ...(row.trigger_intelligence_turn_uid === null
        ? {}
        : { triggerIntelligenceTurnUid: row.trigger_intelligence_turn_uid }),
      triggerIdempotencyKey: row.trigger_idempotency_key,
      triggerTurnUid: row.trigger_turn_uid,
      triggerRevisionCount: row.trigger_revision_count,
      dispatchUid: row.dispatch_uid,
      priorLeaseState,
      ...(workerGeneration === undefined ? {} : { workerGeneration }),
      ...(storedInterruption === undefined
        ? {}
        : {
          interruption: clone(
            ExecutionLeaseInterruptionSchema,
            storedInterruption.interruption),
          interruptionSha256:
            Uint8Array.from(storedInterruption.interruptionSha256),
        }),
      requestedAt,
      suspensionSha256: Uint8Array.from(row.suspension_sha256),
      ...(pendingGenerationTeardown === undefined
        ? {}
        : { pendingGenerationTeardown }),
      ...(finalization === undefined ? {} : { finalization }),
    };
  }

export function lgcListAccountingCapSiblingSuspensionsForTrigger(
  ctx: lgcCtx,
  triggerExecutionLeaseUid: string,
  triggerIdempotencyKey: string,
): readonly AccountingCapSiblingSuspension[] {
    requireUID(triggerExecutionLeaseUid, "trigger execution_lease_uid");
    if (triggerIdempotencyKey.length === 0) {
      throw new DurableLedgerInvariantError(
        "accounting suspension trigger idempotency key is empty");
    }
    return (ctx.database.query(
      `SELECT execution_lease_uid
       FROM accounting_cap_sibling_suspensions
       WHERE trigger_execution_lease_uid = ?
         AND trigger_idempotency_key = ?
         AND suspended_intelligence_lane = 0
       ORDER BY execution_lease_uid`).all(
      triggerExecutionLeaseUid,
      triggerIdempotencyKey) as Array<{ execution_lease_uid: string }>).map(
      ({ execution_lease_uid }) => {
        const suspension = lgcFindAccountingCapSiblingSuspension(ctx, 
          execution_lease_uid);
        if (suspension === undefined) {
          throw new DurableLedgerInvariantError(
            "accounting suspension disappeared");
        }
        return suspension;
      });
  }

export function lgcListPendingAccountingCapSiblingSuspensions(
  ctx: lgcCtx,

): readonly AccountingCapSiblingSuspension[] {
    return (ctx.database.query(
      `SELECT suspension.execution_lease_uid
       FROM accounting_cap_sibling_suspensions AS suspension
       LEFT JOIN accounting_cap_sibling_suspension_finalizations
         AS finalization
         ON finalization.execution_lease_uid =
              suspension.execution_lease_uid
       WHERE suspension.prior_lease_state = ?
         AND finalization.execution_lease_uid IS NULL
       ORDER BY suspension.execution_lease_uid`).all(ExecutionLeaseState.CONSUMED) as Array<{
      execution_lease_uid: string;
    }>).map(({ execution_lease_uid }) => {
      const suspension = lgcFindAccountingCapSiblingSuspension(ctx, 
        execution_lease_uid);
      if (suspension === undefined) {
        throw new DurableLedgerInvariantError(
          "pending accounting suspension disappeared");
      }
      return suspension;
    });
  }

export function lgcFindAgentSession(
  ctx: lgcCtx,
  agentSessionUid: string,
): AgentSession | undefined {
    return ledgerFindAgentSession(ctx.database, agentSessionUid);
  }

export function lgcLastSequence(
  ctx: lgcCtx,
  spaceUid: string,
): bigint {
    return ledgerLastSequence(ctx.database, spaceUid);
  }

export function lgcReplay(
  ctx: lgcCtx,
  spaceUid: string,
  fromSequence = 1n,
): readonly EventEnvelope[] {
    if (fromSequence < 1n || fromSequence > MAX_UINT64) {
      throw new DurableLedgerInvariantError("resume sequence is outside uint64 event range");
    }
    lgcLastSequence(ctx, spaceUid);
    const rows = ctx.database
      .query(
        "SELECT envelope FROM space_ledger WHERE space_uid = ? AND seq >= ? ORDER BY seq")
      .all(spaceUid, encodeSequence(fromSequence)) as Array<{
        envelope: SQLiteBlob;
      }>;
    return rows.map(({ envelope }) =>
      fromBinary(EventEnvelopeSchema, envelope));
  }

export function lgcStreamBoundary(
  ctx: lgcCtx,
  spaceUid: string,
): DurableStreamBoundary {
    const transaction = ctx.database.transaction(() => {
      const lastSequence = lgcLastSequence(ctx, spaceUid);
      return {
        lastSequence,
        retentionFloorSequence: lastSequence === 0n ? 0n : 1n,
      } satisfies DurableStreamBoundary;
    });
    return transaction.deferred();
  }

export function lgcReplayPage(
  ctx: lgcCtx,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
    return ledgerReplayPage(ctx.database, spaceUid, fromSequence, limit, throughSequence);
  }

export function lgcReplayAcceptedSubscriptionPage(
  ctx: lgcCtx,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
    return ledgerReplayAcceptedSubscriptionPage(ctx.database, spaceUid, fromSequence, limit, throughSequence);
  }

export function lgcListReadCursors(
  ctx: lgcCtx,
  spaceUid: string,
  threadUid?: string,
): readonly ReadCursor[] {
    return ledgerListReadCursors(ctx.database, spaceUid, threadUid);
  }

export function lgcSnapshot(
  ctx: lgcCtx,
  spaceUid: string,
): DurableSpaceSnapshot {
    const transaction = ctx.database.transaction(() => {
      const space = requireLiveSpace(ctx.database, spaceUid);
      const asOfSequence = lgcLastSequence(ctx, spaceUid);
      const participants = readJoinedMessages(ctx.database, 
        "SELECT p.message FROM participants p JOIN space_participants sp ON sp.participant_uid = p.participant_uid WHERE sp.space_uid = ? ORDER BY p.participant_uid",
        spaceUid,
        ParticipantSchema);
      const threads = readMessages(ctx.database, 
        "threads",
        "space_uid",
        spaceUid,
        "thread_uid",
        ThreadSchema);
      const turns = readMessages(ctx.database, 
        "turns",
        "space_uid",
        spaceUid,
        "turn_uid",
        TurnSchema);
      const dispatches = readMessages(ctx.database, 
        "dispatches",
        "space_uid",
        spaceUid,
        "dispatch_uid",
        DispatchSchema);
      const annotations = readJoinedMessages(ctx.database, 
        "SELECT a.message FROM annotations a JOIN turns t ON t.turn_uid = a.turn_uid WHERE t.space_uid = ? ORDER BY a.turn_uid, a.kind, a.participant_uid, a.reaction_key",
        spaceUid,
        AnnotationSchema).sort(compareAnnotationOrder);
      const asks = readMessages(ctx.database, 
        "asks",
        "space_uid",
        spaceUid,
        "ask_uid",
        AskSchema);
      return {
        space,
        participants,
        threads,
        turns,
        dispatches,
        annotations,
        asks,
        asOfSequence,
      } satisfies DurableSpaceSnapshot;
    });
    return transaction.deferred();
  }

export function lgcFindParticipant(
  ctx: lgcCtx,
  participantUid: string,
): Participant | undefined {
    return ledgerFindParticipant(ctx.database, participantUid);
  }

export function lgcListParticipants(
  ctx: lgcCtx,
  spaceUid: string,
): readonly Participant[] {
    lgcLastSequence(ctx, spaceUid);
    return readJoinedMessages(ctx.database, 
      `SELECT p.message
       FROM participants p
       JOIN space_participants sp ON sp.participant_uid = p.participant_uid
       WHERE sp.space_uid = ?
       ORDER BY p.participant_uid`,
      spaceUid,
      ParticipantSchema);
  }

export function lgcNextAuthorityExpiryDeadline(
  ctx: lgcCtx,

): DurableAuthorityExpiryDeadline | undefined {
    return ledgerNextAuthorityExpiryDeadline(ctx.database);
  }

export function lgcConversationAt(
  ctx: lgcCtx,
  spaceUid: string,
  sequence: bigint,
): DurableConversationProjection {
    requireUID(spaceUid, "space_uid");
    if (sequence < 0n || sequence > MAX_UINT64) {
      throw new DurableLedgerInvariantError(
        "snapshot sequence is outside uint64 range");
    }
    const lastSequence = lgcLastSequence(ctx, spaceUid);
    if (sequence > lastSequence) {
      throw new DurableLedgerInvariantError(
        "snapshot sequence is newer than the retained Space ledger");
    }
    const rows = ctx.database
      .query(
        "SELECT envelope FROM space_ledger WHERE space_uid = ? AND seq <= ? ORDER BY seq")
      .all(spaceUid, encodeSequence(sequence)) as Array<{
        envelope: SQLiteBlob;
      }>;
    return projectConversation(
      rows.map(({ envelope }) => fromBinary(EventEnvelopeSchema, envelope)),
      sequence);
  }

export function lgcValidateMaterializedExecutionContext(
  ctx: lgcCtx,
  lease: ExecutionLease,
  session: AgentSession,
  dispatch: Dispatch,
  context: MaterializedExecutionContext,
): Uint8Array {
    if (context.inputTurnUid !== dispatch.inputTurnUid) {
      throw new DurableLedgerInvariantError("materialized context input Turn does not match Dispatch");
    }
    const wholeTurnUids = lease.contextManifest!.turnUids;
    const selectedTurns = lease.contextManifest!.selectedTurns;
    if (
      new Set(wholeTurnUids).size !== wholeTurnUids.length ||
      new Set(selectedTurns.map(({ turnUid }) => turnUid)).size !== selectedTurns.length
    ) {
      throw new DurableLedgerInvariantError("materialized context selection contains duplicate Turns");
    }
    const effectiveUids = [...new Set([
      ...wholeTurnUids,
      ...selectedTurns.map(({ turnUid }) => turnUid),
    ])];
    if (
      effectiveUids.length === 0 ||
      !effectiveUids.includes(dispatch.inputTurnUid) ||
      effectiveUids.includes(lease.turnUid!)
    ) {
      throw new DurableLedgerInvariantError("materialized context must end with the Dispatch input only");
    }

    const rows = ctx.database.query(
      "SELECT envelope FROM space_ledger WHERE space_uid = ? ORDER BY seq").all(session.spaceUid) as Array<{ envelope: SQLiteBlob }>;
    const projection = projectConversation(
      rows.map(({ envelope }) => fromBinary(EventEnvelopeSchema, envelope)),
      lgcLastSequence(ctx, session.spaceUid));
    const history = new Map(
      projection.turns.map((item, index) => [item.view.turn!.turnUid, { item, index }]));
    const inputHistory = history.get(dispatch.inputTurnUid);
    if (inputHistory?.item.view.turn?.status !== TurnStatus.COMPLETED) {
      throw new DurableLedgerInvariantError("materialized context input Turn is not completed");
    }
    for (const list of [wholeTurnUids, selectedTurns.map(({ turnUid }) => turnUid)]) {
      let previous = -1;
      for (const turnUid of list) {
        const position = history.get(turnUid)?.index;
        if (position === undefined || position <= previous) {
          throw new DurableLedgerInvariantError("materialized context selection is not ledger ordered");
        }
        previous = position;
      }
    }
    effectiveUids.sort((left, right) =>
      history.get(left)!.index - history.get(right)!.index
    );
    if (effectiveUids.at(-1) !== dispatch.inputTurnUid) {
      throw new DurableLedgerInvariantError("materialized context input Turn is not last");
    }
    const rangeOverrides = new Map(selectedTurns.map((selection) => [selection.turnUid, selection]));
    if (context.turns.length !== effectiveUids.length) {
      throw new DurableLedgerInvariantError("materialized context Turn cardinality differs from manifest");
    }
    for (let turnOffset = 0; turnOffset < effectiveUids.length; turnOffset += 1) {
      const turnUid = effectiveUids[turnOffset]!;
      const historyEntry = history.get(turnUid);
      const durableTurn = historyEntry?.item.view.turn;
      const historyIndex = historyEntry?.index;
      const materialized = context.turns[turnOffset];
      if (
        durableTurn === undefined ||
        historyIndex === undefined ||
        materialized === undefined ||
        historyIndex > inputHistory.index ||
        !terminal(durableTurn.status) ||
        durableTurn.spaceUid !== session.spaceUid ||
        durableTurn.threadUid !== session.threadUid ||
        materialized.turnUid !== durableTurn.turnUid ||
        materialized.participantUid !== durableTurn.participantUid ||
        materialized.spaceUid !== durableTurn.spaceUid ||
        materialized.threadUid !== durableTurn.threadUid
      ) {
        throw new DurableLedgerInvariantError("materialized context Turn binding mismatch");
      }
      const override = rangeOverrides.get(turnUid);
      const expectedIndexes: number[] = [];
      if (override === undefined) {
        for (let index = 0; index < durableTurn.parts.length; index += 1) expectedIndexes.push(index);
      } else {
        let previousEnd = -1;
        if (override.contentRanges.length === 0) {
          throw new DurableLedgerInvariantError("materialized context range override is empty");
        }
        for (const range of override.contentRanges) {
          if (
            range.startPartIndex >= range.endPartIndexExclusive ||
            range.endPartIndexExclusive > durableTurn.parts.length ||
            range.startPartIndex <= previousEnd
          ) {
            throw new DurableLedgerInvariantError("materialized context range is noncanonical");
          }
          for (let index = range.startPartIndex; index < range.endPartIndexExclusive; index += 1) {
            expectedIndexes.push(index);
          }
          previousEnd = range.endPartIndexExclusive;
        }
      }
      if (
        turnUid === dispatch.inputTurnUid &&
        (expectedIndexes.length !== durableTurn.parts.length ||
          expectedIndexes.some((value, index) => value !== index))
      ) {
        throw new DurableLedgerInvariantError("materialized context must include the complete input Turn");
      }
      if (materialized.contentParts.length !== expectedIndexes.length) {
        throw new DurableLedgerInvariantError("materialized context part cardinality differs from manifest");
      }
      for (let index = 0; index < expectedIndexes.length; index += 1) {
        const durableIndex = expectedIndexes[index]!;
        const part = materialized.contentParts[index];
        if (
          part === undefined ||
          part.partIndex !== durableIndex ||
          part.part === undefined ||
          !equals(ContentPartSchema, part.part, durableTurn.parts[durableIndex]!)
        ) {
          throw new DurableLedgerInvariantError("materialized context part differs from durable Turn");
        }
      }
    }
    const bytes = canonicalProtoBytes(MaterializedExecutionContextSchema, context);
    const maximumContextBytes = lease.authority!.resources?.maximumContextBytes;
    if (
      maximumContextBytes === undefined ||
      maximumContextBytes <= 0n ||
      maximumContextBytes > BigInt(MAXIMUM_WORKER_BODY_BYTES) ||
      BigInt(bytes.byteLength) > maximumContextBytes ||
      !bytesEqual(lease.materializedContextSha256!, createHash("sha256").update(bytes).digest())
    ) {
      throw new DurableLedgerInvariantError("materialized context digest or signed bound mismatch");
    }
    return bytes;
  }

export function lgcSuspendAccountingCapSiblingsInsideTransaction(
  ctx: lgcCtx, input: AccountingCapSuspensionInput): void {
  return suspendAccountingCapSiblingsInsideTransaction(ctx, input);
}

export function lgcValidateAccountingCapSiblingSuspensionsInsideTransaction(
  ctx: lgcCtx,

): void {
    const sets = ctx.database.query(
      `SELECT suspension_set.trigger_execution_lease_uid,
              suspension_set.trigger_intelligence_turn_uid,
              suspension_set.intelligence_lane,
              suspension_set.trigger_idempotency_key,
              suspension_set.trigger_response_sha256,
              suspension_set.sibling_count,
              suspension_set.suspension_set_sha256,
              report.response
       FROM accounting_cap_sibling_suspension_sets AS suspension_set
       JOIN execution_lease_usage_reports AS report
         ON report.execution_lease_uid =
              suspension_set.trigger_execution_lease_uid
        AND report.idempotency_key =
              suspension_set.trigger_idempotency_key
       WHERE suspension_set.intelligence_lane = 0
       UNION ALL
       SELECT suspension_set.trigger_execution_lease_uid,
              suspension_set.trigger_intelligence_turn_uid,
              suspension_set.intelligence_lane,
              suspension_set.trigger_idempotency_key,
              suspension_set.trigger_response_sha256,
              suspension_set.sibling_count,
              suspension_set.suspension_set_sha256,
              revision.message AS response
       FROM accounting_cap_sibling_suspension_sets AS suspension_set
       JOIN usage_attribution_revisions AS revision
         ON revision.turn_uid = suspension_set.trigger_intelligence_turn_uid
        AND revision.revision_count = 1
       WHERE suspension_set.intelligence_lane = 1
       ORDER BY intelligence_lane, trigger_execution_lease_uid,
                trigger_intelligence_turn_uid,
                trigger_idempotency_key`).all() as Array<{
      trigger_execution_lease_uid: string | null;
      trigger_intelligence_turn_uid: string | null;
      intelligence_lane: number;
      trigger_idempotency_key: string;
      trigger_response_sha256: SQLiteBlob;
      sibling_count: number;
      suspension_set_sha256: SQLiteBlob;
      response: SQLiteBlob;
    }>;
    const orphan = ctx.database.query(
      `SELECT 1
       FROM accounting_cap_sibling_suspensions AS suspension
       LEFT JOIN accounting_cap_sibling_suspension_sets AS suspension_set
         ON suspension_set.intelligence_lane = suspension.intelligence_lane
        AND suspension_set.trigger_idempotency_key = suspension.trigger_idempotency_key
        AND ((suspension.intelligence_lane = 0
              AND suspension_set.trigger_execution_lease_uid =
                suspension.trigger_execution_lease_uid)
          OR (suspension.intelligence_lane = 1
              AND suspension_set.trigger_intelligence_turn_uid =
                suspension.trigger_intelligence_turn_uid))
       WHERE suspension_set.intelligence_lane IS NULL
       LIMIT 1`).get();
    if (orphan !== null) {
      throw new DurableLedgerInvariantError(
        "accounting suspension lost its trigger-set witness");
    }
    const setKeys = new Set(sets
      .filter((set) => set.intelligence_lane === 0)
      .map((set) =>
        `${set.trigger_execution_lease_uid}\u0000${set.trigger_idempotency_key}`
      ));
    const ordinaryReports = ctx.database.query(
      `SELECT execution_lease_uid, idempotency_key, response
       FROM execution_lease_usage_reports
       WHERE settlement_after_revocation = 0
       ORDER BY execution_lease_uid, idempotency_key`).all() as Array<{
      execution_lease_uid: string;
      idempotency_key: string;
      response: SQLiteBlob;
    }>;
    for (const report of ordinaryReports) {
      const response = decodeStoredCanonical(
        ReportUsageResponseSchema,
        report.response,
        "stored usage report response is invalid");
      if (
        (
          (response.exceeded?.violations.length ?? 0) > 0 ||
          (
            response.dispatchAggregateUsageCapExceeded?.violations.length ??
              0
          ) > 0
        ) &&
        !setKeys.has(
          `${report.execution_lease_uid}\u0000${report.idempotency_key}`)
      ) {
        throw new DurableLedgerInvariantError(
          "accounting overrun report lost its trigger-set witness");
      }
    }
    for (const set of sets) {
      const rows = ctx.database.query(
        `SELECT suspension_sha256
         FROM accounting_cap_sibling_suspensions
         WHERE intelligence_lane = ?
           AND trigger_idempotency_key = ?
           AND ((? = 0 AND trigger_execution_lease_uid = ?)
             OR (? = 1 AND trigger_intelligence_turn_uid = ?))
         ORDER BY suspended_intelligence_lane DESC,
                  suspended_intelligence_turn_uid, execution_lease_uid`).all(
        set.intelligence_lane,
        set.trigger_idempotency_key,
        set.intelligence_lane,
        set.trigger_execution_lease_uid,
        set.intelligence_lane,
        set.trigger_intelligence_turn_uid,
      ) as Array<{ suspension_sha256: SQLiteBlob }>;
      const responseSha256 = createHash("sha256")
        .update(set.response)
        .digest();
      const suspensionDigests = rows.map(
        ({ suspension_sha256 }) => suspension_sha256,
      );
      const expectedSetSha256 = set.intelligence_lane === 0
        ? accountingCapSiblingSuspensionSetDigest({
            triggerExecutionLeaseUid: set.trigger_execution_lease_uid!,
            triggerIdempotencyKey: set.trigger_idempotency_key,
            triggerResponseSha256: responseSha256,
            suspensionDigests,
          })
        : accountingCapIntelligenceSiblingSuspensionSetDigest({
            triggerIntelligenceTurnUid: set.trigger_intelligence_turn_uid!,
            triggerIdempotencyKey: set.trigger_idempotency_key,
            triggerResponseSha256: responseSha256,
            suspensionDigests,
          });
      if (
        set.sibling_count !== rows.length ||
        !bytesEqual(set.trigger_response_sha256, responseSha256) ||
        !bytesEqual(set.suspension_set_sha256, expectedSetSha256)
      ) {
        throw new DurableLedgerInvariantError(
          "accounting suspension trigger-set witness is invalid");
      }
    }
    const suspensions = ctx.database.query(
      `SELECT suspension.execution_lease_uid,
              suspension.suspended_intelligence_turn_uid,
              suspension.suspended_intelligence_lane,
              suspension.prior_lease_state,
              suspension.trigger_execution_lease_uid,
              suspension.trigger_intelligence_turn_uid,
              suspension.intelligence_lane,
              suspension.trigger_idempotency_key,
              suspension.trigger_turn_uid,
              suspension.trigger_revision_count,
              suspension.dispatch_uid, suspension.requested_at,
              suspension.suspension_sha256,
              COALESCE(report.response, revision.message) AS trigger_response
       FROM accounting_cap_sibling_suspensions AS suspension
       LEFT JOIN execution_lease_usage_reports AS report
         ON report.execution_lease_uid = suspension.trigger_execution_lease_uid
        AND report.idempotency_key = suspension.trigger_idempotency_key
       LEFT JOIN usage_attribution_revisions AS revision
         ON revision.turn_uid = suspension.trigger_intelligence_turn_uid
        AND revision.revision_count = suspension.trigger_revision_count
       ORDER BY suspension.execution_lease_uid`).all() as Array<{
      execution_lease_uid: string | null;
      suspended_intelligence_turn_uid: string | null;
      suspended_intelligence_lane: number;
      prior_lease_state: number | null;
      trigger_execution_lease_uid: string | null;
      trigger_intelligence_turn_uid: string | null;
      intelligence_lane: number;
      trigger_idempotency_key: string;
      trigger_turn_uid: string;
      trigger_revision_count: number;
      dispatch_uid: string;
      requested_at: SQLiteBlob;
      suspension_sha256: SQLiteBlob;
      trigger_response: SQLiteBlob;
    }>;
    const interruptionUids = (ctx.database.query(
      `SELECT execution_lease_uid
       FROM execution_lease_interruptions
       WHERE reason_ref = 'accounting_cap_exceeded'
       ORDER BY execution_lease_uid`).all() as Array<{ execution_lease_uid: string }>).map(
      ({ execution_lease_uid }) => execution_lease_uid);
    const leaseSuspensions = suspensions.filter(
      ({ suspended_intelligence_lane }) => suspended_intelligence_lane === 0,
    );
    const consumedUids = leaseSuspensions
      .filter(({ prior_lease_state }) =>
        prior_lease_state === ExecutionLeaseState.CONSUMED
      )
      .map(({ execution_lease_uid }) => execution_lease_uid!);
    if (
      consumedUids.length !== interruptionUids.length ||
      consumedUids.some((executionLeaseUid, index) =>
        executionLeaseUid !== interruptionUids[index]
      )
    ) {
      throw new DurableLedgerInvariantError(
        "accounting suspension lost exact interruption coverage");
    }
    for (const row of suspensions.filter(
      ({ suspended_intelligence_lane }) => suspended_intelligence_lane === 1,
    )) {
      const turnUid = row.suspended_intelligence_turn_uid;
      const cancellation = turnUid === null ? null : ctx.database.query(
        `SELECT reason_ref, requested_at, request_sha256
         FROM intelligence_turn_cancellation_requests WHERE turn_uid = ?`,
      ).get(turnUid) as {
        reason_ref: "accounting_cap_exceeded";
        requested_at: SQLiteBlob;
        request_sha256: SQLiteBlob;
      } | null;
      const requestedAt = decodeStoredCanonical(
        TimestampSchema,
        row.requested_at,
        "stored Intelligence suspension cutoff is invalid",
      );
      if (
        turnUid === null ||
        cancellation === null ||
        cancellation.reason_ref !== "accounting_cap_exceeded" ||
        !bytesEqual(cancellation.requested_at, row.requested_at) ||
        !bytesEqual(
          cancellation.request_sha256,
          intelligenceTurnCancellationRequestDigest({
            turnUid,
            reasonRef: "accounting_cap_exceeded",
            requestedAt,
          }),
        ) ||
        !bytesEqual(
          row.suspension_sha256,
          accountingCapIntelligenceTargetSuspensionDigest({
            turnUid,
            ...(row.trigger_execution_lease_uid === null
              ? {}
              : { triggerExecutionLeaseUid: row.trigger_execution_lease_uid }),
            ...(row.trigger_intelligence_turn_uid === null
              ? {}
              : { triggerIntelligenceTurnUid: row.trigger_intelligence_turn_uid }),
            triggerIdempotencyKey: row.trigger_idempotency_key,
            triggerTurnUid: row.trigger_turn_uid,
            triggerRevisionCount: row.trigger_revision_count,
            triggerResponseSha256: createHash("sha256")
              .update(row.trigger_response)
              .digest(),
            dispatchUid: row.dispatch_uid,
            requestedAt,
          }),
        )
      ) {
        throw new DurableLedgerInvariantError(
          "stored Intelligence accounting suspension is inconsistent",
        );
      }
    }
    for (const row of leaseSuspensions) {
      const suspension = lgcFindAccountingCapSiblingSuspension(ctx, 
        row.execution_lease_uid!);
      const live = ctx.database.query(
        `SELECT lease.state,
                execution.current_execution_lease_uid,
                turn.message AS turn_message,
                session.message AS session_message
         FROM execution_leases AS lease
         JOIN agent_turn_executions AS execution
           ON execution.turn_uid = lease.turn_uid
         JOIN turns AS turn ON turn.turn_uid = lease.turn_uid
         JOIN agent_sessions AS session
           ON session.agent_session_uid = lease.agent_session_uid
         WHERE lease.execution_lease_uid = ?`).get(row.execution_lease_uid!) as {
        state: number;
        current_execution_lease_uid: string;
        turn_message: SQLiteBlob;
        session_message: SQLiteBlob;
      } | null;
      const turn = live === null
        ? undefined
        : decodeStoredCanonical(
          TurnSchema,
          live.turn_message,
          "stored accounting suspension Turn is invalid");
      const session = live === null
        ? undefined
        : decodeStoredCanonical(
          AgentSessionSchema,
          live.session_message,
          "stored accounting suspension AgentSession is invalid");
      if (
        suspension === undefined ||
        live === null ||
        turn === undefined ||
        session === undefined ||
        live.state !== ExecutionLeaseState.REVOKED ||
        live.current_execution_lease_uid !== row.execution_lease_uid ||
        (
          row.prior_lease_state === ExecutionLeaseState.ISSUED
            ? turn.status !== TurnStatus.QUEUED ||
              session.state !== AgentSessionState.DISCONNECTED ||
              suspension.finalization !== undefined
            : row.prior_lease_state !== ExecutionLeaseState.CONSUMED ||
              turn.status !== TurnStatus.RUNNING ||
              (
                suspension.finalization === undefined
                  ? session.state !== AgentSessionState.RUNNING
                  : session.state !== AgentSessionState.DISCONNECTED
              )
        )
      ) {
        throw new DurableLedgerInvariantError(
          "stored accounting suspension lost nonterminal execution state");
      }
    }
  }
