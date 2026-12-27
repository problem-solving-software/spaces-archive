
import {
  clone,
  create,
  equals,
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
import type {
  Ask,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateDispatchResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";

import {
  AnswerCommitMode,
  ApprovalDetailSchema,
  AskKind,
  AskExpiryBehavior,
  AskRaisedEventSchema,
  AskSchema,
  AskState,
  ContentPartSchema,
  DispatchStatus,
  DispatchSchema,
  EvaluateGrantRequestSchema,
  EvaluateGrantResponseSchema,
  EvaluationPromptedSchema,
  GrantApprovalSchema,
  GrantAuditEventSchema,
  GrantDenialSchema,
  GrantDecision,
  SpaceLedgerEventSchema,
  TurnSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  AgentSessionSchema,
  AgentSessionState,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  ConsumeExecutionLeaseRequest,
  ConsumeExecutionLeaseResponse,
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
import {
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import type {
  BridgeConfiguration,
  WorkAttempt,
  WorkItem,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  BridgeConfigurationSchema,
  ScheduleSchema,
  WorkAttemptSchema,
  WorkAttemptState,
  WorkAttemptTrigger,
  WorkCancelReason,
  WorkEventActorSchema,
  WorkItemSchema,
  WorkItemState,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  StreamRefSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";

import {
  canonicalCreateDispatchRequestBytes,
  createWorkDispatchRequest,
  workDispatchBindingSha256,
  WORK_DISPATCH_METHOD,
} from "./work-dispatch-identity.ts";
import {
  validateWorkSchedule,
} from "./work-schedule.ts";
import {
  type PrincipalAuthorizationHead,
} from "./principal-authorization-feed.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import type { InstalledProviderSeal } from "../../shared/ts/installed-provider-seal.ts";
import { admittedInstalledProviderSeal } from "./dlctx-provider-seal.ts";
import {
  canonicalNativeWorkerAbsenceRequest,
  createNativeWorkerAbsenceReceipt,
  validateNativeWorkerAbsenceProof,
  type NativeWorkerAbsenceReceipt,
  type RecordNativeWorkerAbsenceInput,
} from "./native-worker-absence.ts";
import {
  requireVerifiedNativeWorkerAbsence,
  type VerifiedNativeWorkerAbsence,
} from "./native-host-worker-relay.ts";

import {
  NativeWorkerAbsenceReceiptRow,
  WorkDispatchBindingRow,
  WorkDispatchCancellationIntentRow,
  WorkDispatchStateFloorRow,
  WorkDispatchStateTransitionRow,
  WorkDispatchTerminalBindingRow,
  boardEventActor,
  bytesEqual,
  canonicalSql,
  compareTimestamps,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  framedSha256,
  nativeWorkerAbsenceReceiptBytes,
  normalizeSQLiteError,
  requireExactRecoverySuccessor,
  requireMessage,
  requireTypedUID,
  requireUID,
  sameCreateDispatchRequest,
  sha256,
  terminalDispatch,
  terminalDispatchSnapshot,
  timestamp,
  timestampDate,
  timestampScalar,
  validateAgentTurnLeaseShape,
  validateAskBounds,
  validateFoundationWorkAttemptTransition,
  validateFoundationWorkItemTransition,
  validateStoredFoundationWorkAttempt,
  validateStoredFoundationWorkItem,
  workDispatchBindingRowSha256,
  workDispatchCancellationIntentRowSha256,
  workDispatchCancellationTargetSetSha256,
  workDispatchStateFloorRowSha256,
  workDispatchStateTransitionRowSha256,
  workDispatchTerminalBindingRowSha256,
  workGrantPromptKeySha256,
  workGrantPromptOptions,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
  DurableWorkCapacityError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
  requireParticipant,
  idempotencyRow,
} from "./durable-space-ledger-kernel.ts";
import {
  requireUnusedGrantPromptChallengeInsideTransaction,
  readLedgerEnvelopeAt,
  readBoardEnvelopeAt,
  workItemAtBoardSequence,
  executionLeaseRow,
  agentTurnExecutionRow,
} from "./durable-space-ledger-validators.ts";
import {
  requireBoardEventFrameCapacity,
} from "./durable-space-ledger-board.ts";
import {
  requireFoundationWorkItemLifecycleFrameCapacity,
  requireFoundationWorkAttemptResponseFrameCapacity,
  appendInsideTransaction,
  requireFoundationWorkItemResponseFrameCapacity,
  appendGrantAuditInsideTransaction,
} from "./durable-ledger-ops.ts";
import {
  ledgerAllocateWorkEffectWorkerGeneration,
  ledgerConsumeWorkEffectExecutionLease,
  ledgerFindExecutionLeaseWorkerGeneration,
  ledgerFindExecutionLeaseWorkerGenerationSeal,
  ledgerFindLiveWorkEffectLeaseForAttempt,
  ledgerFindWorkAttempt,
  ledgerFindWorkEffectLease,
  ledgerFindWorkItem,
  ledgerListWorkAttemptPage,
  ledgerListWorkItemPage,
  ledgerListWorkSnapshotPage,
  ledgerWorkStorageLimits,
} from "./durable-ledger-api.ts";
import {
  MAX_UINT64,
} from "./bridge-service-support.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  DurableEligibleManualWorkAttemptOutcome,
  DurableIdempotencyKey,
  DurablePrincipalAuthorizationSnapshot,
  DurableWorkActor,
  DurableWorkAttemptPage,
  DurableWorkAttemptPageQuery,
  DurableWorkItemPage,
  DurableWorkItemPageQuery,
  DurableWorkSnapshotPage,
  DurableWorkSnapshotPageQuery,
  ExecutionLeaseWorkerGenerationSeal,
  WorkStorageLimits,
} from "./durable-space-ledger.ts";
import {
  UTF8_ENCODER,
  ZERO_SEQUENCE,
} from "./durable-space-ledger.ts";
import {
  WORK_IMMUTABLE_TRIGGER_SQL,
} from "./durable-space-ledger.ts";

import {
  lgcRequireCurrentAutonomyLeaseAuthorityInsideTransaction,
} from "./dlctx-autonomy.ts";
import {
  lgcAdvanceAttentionSequenceInsideTransaction,
} from "./dlctx-group10.ts";
import {
  lgcFindAgentTurnProviderBinding,
} from "./dlctx-group8.ts";
import {
  lgcParticipantInSpace,
} from "./dlctx-group9.ts";
import {
  lgcConversationAt,
  lgcTrustedNow,
  type lgcCtx,
} from "./dlctx-misc.ts";

export function lgcWorkStorageLimits(
  ctx: lgcCtx,

): WorkStorageLimits {
    return ledgerWorkStorageLimits(ctx.database, ctx.workStorageLimits);
  }

export function lgcFindWorkEffectLease(
  ctx: lgcCtx,
  executionLeaseUid: string,
): {
    readonly leaseFrame: Uint8Array;
    readonly state: ExecutionLeaseState;
  } | undefined {
    return ledgerFindWorkEffectLease(ctx.database, executionLeaseUid);
  }

export function lgcFindLiveWorkEffectLeaseForAttempt(
  ctx: lgcCtx,
  workAttemptUid: string,
): Uint8Array | undefined {
    return ledgerFindLiveWorkEffectLeaseForAttempt(ctx.database, workAttemptUid);
  }

export function lgcAllocateWorkEffectWorkerGeneration(
  ctx: lgcCtx,
  executionLeaseUid: string,
): bigint {
    return ledgerAllocateWorkEffectWorkerGeneration(ctx.database, executionLeaseUid);
  }

export function lgcConsumeWorkEffectExecutionLease(
  ctx: lgcCtx,
  request: ConsumeExecutionLeaseRequest,
): ConsumeExecutionLeaseResponse {
    return ledgerConsumeWorkEffectExecutionLease(ctx.database, ctx.clock, request);
  }

export function lgcAllocateExecutionLeaseWorkerGeneration(
  ctx: lgcCtx,
  executionLeaseUid: string,
  at: Date = ctx.clock(),
  installedProviderSeal?: InstalledProviderSeal | Uint8Array,
): bigint {
    requireUID(executionLeaseUid, "execution_lease_uid");
    const allocatedAt = timestamp(at);
    const transaction = ctx.database.transaction(() => {
      const leaseRow = executionLeaseRow(ctx.database, executionLeaseUid);
      const lease = decodeStoredCanonical(
        ExecutionLeaseSchema,
        leaseRow.message,
        "stored ExecutionLease is invalid");
      const execution = agentTurnExecutionRow(ctx.database, lease.turnUid!);
      if (
        leaseRow.state !== ExecutionLeaseState.ISSUED ||
        execution.current_execution_lease_uid !== executionLeaseUid
      ) {
        throw new DurableLedgerInvariantError(
          "Worker generation allocation requires the current ISSUED execution");
      }
      const agentSession = readRequired(ctx.database, 
        "agent_sessions",
        "agent_session_uid",
        lease.agentSessionUid!,
        AgentSessionSchema);
      lgcRequireCurrentAutonomyLeaseAuthorityInsideTransaction(ctx, 
        lease,
        agentSession,
        readRequired(ctx.database, "turns", "turn_uid", lease.turnUid!, TurnSchema),
        readRequired(ctx.database, 
          "dispatches",
          "dispatch_uid",
          lease.dispatchUid!,
          DispatchSchema),
        at);
      let seal: Uint8Array | undefined;
      let sealSha256: Uint8Array | undefined;
      try {
        const admitted = admittedInstalledProviderSeal(agentSession, installedProviderSeal);
        seal = admitted?.seal;
        sealSha256 = admitted?.sha256;
      } catch (error) {
        throw new DurableLedgerInvariantError(error instanceof Error ? error.message : "provider seal is invalid");
      }
      const latest = ctx.database.query(
        `SELECT worker_generation
         FROM execution_lease_worker_generations
         ORDER BY worker_generation DESC LIMIT 1`).get() as { worker_generation: SQLiteBlob } | null;
      const previous = latest === null ? 0n : decodeSequence(latest.worker_generation);
      if (previous >= MAX_UINT64) {
        throw new DurableLedgerInvariantError("Worker generation space is exhausted");
      }
      const generation = previous + 1n;
      ctx.database.query(
        `INSERT INTO execution_lease_worker_generations(
           execution_lease_uid, worker_generation, allocated_at,
           installed_codex_seal, installed_codex_seal_sha256
         ) VALUES (?, ?, ?, ?, ?)`).run(
        executionLeaseUid,
        encodeSequence(generation),
        toBinary(TimestampSchema, allocatedAt, { writeUnknownFields: false }),
        seal ?? null,
        sealSha256 ?? null);
      return generation;
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function lgcFindExecutionLeaseWorkerGeneration(
  ctx: lgcCtx,
  executionLeaseUid: string,
): bigint | undefined {
    return ledgerFindExecutionLeaseWorkerGeneration(ctx.database, executionLeaseUid);
  }

export function lgcFindExecutionLeaseWorkerGenerationSeal(
  ctx: lgcCtx,
  executionLeaseUid: string,
  workerGeneration?: bigint,
): ExecutionLeaseWorkerGenerationSeal | undefined {
    return ledgerFindExecutionLeaseWorkerGenerationSeal(ctx.database, executionLeaseUid, workerGeneration);
  }

export function lgcRecordNativeWorkerAbsence(
  ctx: lgcCtx,
  input: Omit<RecordNativeWorkerAbsenceInput, "absence" | "observedAt"> & {
      readonly absence: VerifiedNativeWorkerAbsence;
    },
): NativeWorkerAbsenceReceipt {
    requireUID(input.predecessorExecutionLeaseUid, "predecessor_execution_lease_uid");
    requireUID(input.successorExecutionLeaseUid, "successor_execution_lease_uid");
    const trustedAbsence = requireVerifiedNativeWorkerAbsence(input.absence);
    const recordedAt = timestamp(ctx.clock());
    const canonicalInput = {
      ...input,
      absence: trustedAbsence,
      observedAt: recordedAt,
    } satisfies RecordNativeWorkerAbsenceInput;
    const requestBytes = canonicalNativeWorkerAbsenceRequest(canonicalInput);
    const requestSha256 = createHash("sha256").update(requestBytes).digest();
    const transaction = ctx.database.transaction(() => {
      const existing = ctx.database.query(
        `SELECT predecessor_execution_lease_uid, worker_generation,
                native_proof, idempotency_key
         FROM native_worker_absence_receipts
         WHERE successor_execution_lease_uid = ?`).get(input.successorExecutionLeaseUid) as {
        predecessor_execution_lease_uid: string;
        worker_generation: SQLiteBlob;
        native_proof: SQLiteBlob;
        idempotency_key: string;
      } | null;
      if (existing !== null) {
        if (
          existing.predecessor_execution_lease_uid !==
            input.predecessorExecutionLeaseUid ||
          decodeSequence(existing.worker_generation) !== trustedAbsence.workerGeneration ||
          !bytesEqual(existing.native_proof, trustedAbsence.nativeProof) ||
          existing.idempotency_key !== input.idempotencyKey
        ) {
          throw new DurableLedgerInvariantError("native Worker absence receipt conflicts");
        }
        const receipt = lgcFindNativeWorkerAbsenceReceipt(ctx, 
          input.successorExecutionLeaseUid);
        if (receipt === undefined) {
          throw new DurableLedgerInvariantError("native Worker absence receipt disappeared");
        }
        return receipt;
      }
      const predecessorRow = executionLeaseRow(ctx.database, input.predecessorExecutionLeaseUid);
      const successorRow = executionLeaseRow(ctx.database, input.successorExecutionLeaseUid);
      const predecessor = decodeStoredCanonical(
        ExecutionLeaseSchema,
        predecessorRow.message,
        "native absence predecessor lease is invalid");
      const successor = decodeStoredCanonical(
        ExecutionLeaseSchema,
        successorRow.message,
        "native absence successor lease is invalid");
      validateAgentTurnLeaseShape(predecessor);
      validateAgentTurnLeaseShape(successor);
      requireExactRecoverySuccessor(predecessor, successor);
      const execution = agentTurnExecutionRow(ctx.database, successor.turnUid!);
      const session = readRequired(ctx.database, 
        "agent_sessions",
        "agent_session_uid",
        successor.agentSessionUid!,
        AgentSessionSchema);
      const turn = readRequired(ctx.database, "turns", "turn_uid", successor.turnUid!, TurnSchema);
      const dispatch = readRequired(ctx.database, 
        "dispatches",
        "dispatch_uid",
        successor.dispatchUid!,
        DispatchSchema);
      const providerSessionBinding = ctx.database.query(
        `SELECT provider_session_ref FROM agent_session_provider_bindings
         WHERE agent_session_uid = ?`).get(session.agentSessionUid) as { provider_session_ref: string } | null;
      const providerTurnBinding = lgcFindAgentTurnProviderBinding(ctx, successor.turnUid!);
      const lastGeneration = lgcFindExecutionLeaseWorkerGeneration(ctx, 
        input.predecessorExecutionLeaseUid);
      if (
        predecessorRow.state !== ExecutionLeaseState.REVOKED ||
        successorRow.state !== ExecutionLeaseState.ISSUED ||
        successor.predecessorExecutionLeaseUid !== predecessor.executionLeaseUid ||
        predecessor.turnUid !== successor.turnUid ||
        predecessor.agentSessionUid !== successor.agentSessionUid ||
        execution.current_execution_lease_uid !== successor.executionLeaseUid ||
        lastGeneration !== trustedAbsence.workerGeneration ||
        session.state !== AgentSessionState.DISCONNECTED ||
        session.providerSessionRef === undefined ||
        providerSessionBinding?.provider_session_ref !== session.providerSessionRef ||
        providerTurnBinding === undefined ||
        providerTurnBinding.agentSessionUid !== session.agentSessionUid ||
        providerTurnBinding.providerSessionRef !== session.providerSessionRef ||
        turn.status !== TurnStatus.RUNNING ||
        turn.dispatchUid !== successor.dispatchUid ||
        turn.participantUid !== successor.participantUid ||
        dispatch.status !== DispatchStatus.RUNNING ||
        !dispatch.targets.some((target) =>
          target.turnUid === turn.turnUid &&
          target.participantUid === successor.participantUid &&
          target.turnStatus === TurnStatus.RUNNING
        )
      ) {
        throw new DurableLedgerInvariantError(
          "native Worker absence requires the exact current recovery successor");
      }
      validateNativeWorkerAbsenceProof(
        trustedAbsence.workerGeneration,
        trustedAbsence.nativeProof);
      const receipt = createNativeWorkerAbsenceReceipt(canonicalInput, recordedAt);
      const receiptBytes = nativeWorkerAbsenceReceiptBytes(receipt);
      ctx.database.query(
        `INSERT INTO native_worker_absence_receipts(
           successor_execution_lease_uid, predecessor_execution_lease_uid,
           worker_generation, native_proof, native_proof_sha256,
           observed_at, recorded_at, idempotency_key, request_sha256,
           request, receipt_sha256, receipt
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        input.successorExecutionLeaseUid,
        input.predecessorExecutionLeaseUid,
        encodeSequence(trustedAbsence.workerGeneration),
        trustedAbsence.nativeProof,
        receipt.nativeProofSha256,
        toBinary(TimestampSchema, recordedAt, { writeUnknownFields: false }),
        toBinary(TimestampSchema, recordedAt, { writeUnknownFields: false }),
        input.idempotencyKey,
        requestSha256,
        requestBytes,
        receipt.receiptSha256,
        receiptBytes);
      return receipt;
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function lgcFindNativeWorkerAbsenceReceipt(
  ctx: lgcCtx,
  successorExecutionLeaseUid: string,
): NativeWorkerAbsenceReceipt | undefined {
    requireUID(successorExecutionLeaseUid, "successor_execution_lease_uid");
    const row = ctx.database.query(
      `SELECT predecessor_execution_lease_uid, worker_generation,
              native_proof, native_proof_sha256, observed_at, recorded_at,
              idempotency_key, request_sha256, request, receipt_sha256, receipt
       FROM native_worker_absence_receipts
       WHERE successor_execution_lease_uid = ?`).get(successorExecutionLeaseUid) as NativeWorkerAbsenceReceiptRow | null;
    if (row === null) return undefined;
    const workerGeneration = decodeSequence(row.worker_generation);
    validateNativeWorkerAbsenceProof(workerGeneration, row.native_proof);
    const absence = {
      workerGeneration,
      nativeProof: Uint8Array.from(row.native_proof),
    };
    const observedAt = decodeStoredCanonical(
      TimestampSchema,
      row.observed_at,
      "stored native Worker absence observation time is invalid");
    const recordedAt = decodeStoredCanonical(
      TimestampSchema,
      row.recorded_at,
      "stored native Worker absence record time is invalid");
    const input = {
      predecessorExecutionLeaseUid: row.predecessor_execution_lease_uid,
      successorExecutionLeaseUid,
      absence,
      observedAt,
      idempotencyKey: row.idempotency_key,
    } satisfies RecordNativeWorkerAbsenceInput;
    const receipt = createNativeWorkerAbsenceReceipt(input, recordedAt);
    const predecessorRow = executionLeaseRow(ctx.database, row.predecessor_execution_lease_uid);
    const successorRow = executionLeaseRow(ctx.database, successorExecutionLeaseUid);
    const predecessor = decodeStoredCanonical(
      ExecutionLeaseSchema,
      predecessorRow.message,
      "stored native absence predecessor lease is invalid");
    const successor = decodeStoredCanonical(
      ExecutionLeaseSchema,
      successorRow.message,
      "stored native absence successor lease is invalid");
    validateAgentTurnLeaseShape(predecessor);
    validateAgentTurnLeaseShape(successor);
    requireExactRecoverySuccessor(predecessor, successor);
    const lastGeneration = lgcFindExecutionLeaseWorkerGeneration(ctx, 
      row.predecessor_execution_lease_uid);
    if (
      predecessorRow.state !== ExecutionLeaseState.REVOKED ||
      successor.predecessorExecutionLeaseUid !== predecessor.executionLeaseUid ||
      predecessor.turnUid !== successor.turnUid ||
      predecessor.agentSessionUid !== successor.agentSessionUid ||
      lastGeneration !== workerGeneration ||
      compareTimestamps(observedAt, recordedAt) > 0 ||
      !bytesEqual(row.native_proof_sha256, receipt.nativeProofSha256) ||
      !bytesEqual(row.request_sha256, receipt.requestSha256) ||
      !bytesEqual(row.request, canonicalNativeWorkerAbsenceRequest(input)) ||
      !bytesEqual(row.receipt_sha256, receipt.receiptSha256) ||
      !bytesEqual(row.receipt, nativeWorkerAbsenceReceiptBytes(receipt))
    ) {
      throw new DurableLedgerInvariantError(
        "stored native Worker absence receipt is inconsistent");
    }
    return receipt;
  }

export function lgcBeginBoundWorkDispatchCancellationIntent(
  ctx: lgcCtx,
  dispatchUid: string,
  actorParticipantUid: string,
  allTargetTurnUids: readonly string[],
): boolean {
    requireTypedUID(dispatchUid, "dsp", "dispatch_uid");
    requireTypedUID(
      actorParticipantUid,
      "prt",
      "actor_participant_uid");
    for (const turnUid of allTargetTurnUids) {
      requireTypedUID(turnUid, "trn", "all_target_turn_uids");
    }
    const transaction = ctx.database.transaction(() => {
      const binding = ctx.database.query(
        `SELECT work_attempt_uid, space_uid
         FROM work_dispatch_bindings WHERE dispatch_uid = ?`).get(dispatchUid) as {
        work_attempt_uid: string;
        space_uid: string;
      } | null;
      if (binding === null) return false;
      const dispatch = readRequired(ctx.database, 
        "dispatches",
        "dispatch_uid",
        dispatchUid,
        DispatchSchema);
      if (
        allTargetTurnUids.length !== dispatch.targets.length ||
        allTargetTurnUids.some(
          (turnUid, index) => turnUid !== dispatch.targets[index]?.turnUid)
      ) {
        throw new DurableLedgerInvariantError(
          "Work Dispatch cancellation intent must cover every target in Dispatch order");
      }
      const targetSetSha256 =
        workDispatchCancellationTargetSetSha256(dispatch);
      const existing = ctx.database.query(
        `SELECT space_uid, actor_principal_uid, actor_participant_uid,
                accepted_at, target_set_sha256, row_sha256
         FROM work_dispatch_cancellation_intents WHERE dispatch_uid = ?`).get(dispatchUid) as WorkDispatchCancellationIntentRow | null;
      if (existing !== null) {
        const expectedRowSha256 =
          workDispatchCancellationIntentRowSha256({
            dispatchUid,
            workAttemptUid: binding.work_attempt_uid,
            spaceUid: existing.space_uid,
            actorPrincipalUid: existing.actor_principal_uid,
            actorParticipantUid: existing.actor_participant_uid,
            acceptedAt: existing.accepted_at,
            targetSetSha256: existing.target_set_sha256,
          });
        if (
          existing.space_uid !== binding.space_uid ||
          !bytesEqual(existing.target_set_sha256, targetSetSha256) ||
          !bytesEqual(existing.row_sha256, expectedRowSha256)
        ) {
          throw new DurableLedgerInvariantError(
            "stored Work Dispatch cancellation intent is invalid");
        }
        return true;
      }
      if (terminalDispatch(dispatch.status)) {
        return false;
      }
      const actor = requireParticipant(ctx.database, 
        binding.space_uid,
        actorParticipantUid);
      if (
        actor.deactivatedAt !== undefined ||
        actor.principalUid === undefined
      ) {
        throw new DurableLedgerInvariantError(
          "Work Dispatch cancellation actor is inactive");
      }
      const acceptedAt = canonicalProtoBytes(
        TimestampSchema,
        timestamp(lgcTrustedNow(ctx)));
      const rowSha256 = workDispatchCancellationIntentRowSha256({
        dispatchUid,
        workAttemptUid: binding.work_attempt_uid,
        spaceUid: binding.space_uid,
        actorPrincipalUid: actor.principalUid,
        actorParticipantUid,
        acceptedAt,
        targetSetSha256,
      });
      ctx.database.query(
        `INSERT INTO work_dispatch_cancellation_intents(
           dispatch_uid, space_uid, actor_principal_uid,
           actor_participant_uid, accepted_at, target_set_sha256, row_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
        dispatchUid,
        binding.space_uid,
        actor.principalUid,
        actorParticipantUid,
        acceptedAt,
        targetSetSha256,
        rowSha256);
      return true;
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function lgcFindWorkItem(
  ctx: lgcCtx,
  workItemUid: string,
): WorkItem | undefined {
    return ledgerFindWorkItem(ctx.database, workItemUid);
  }

export function lgcFindWorkAttempt(
  ctx: lgcCtx,
  workAttemptUid: string,
): WorkAttempt | undefined {
    return ledgerFindWorkAttempt(ctx.database, workAttemptUid);
  }

export function lgcListWorkItemPage(
  ctx: lgcCtx,
  query: DurableWorkItemPageQuery,
): DurableWorkItemPage {
    return ledgerListWorkItemPage(ctx.database, ctx.workStorageLimits, query);
  }

export function lgcListWorkAttemptPage(
  ctx: lgcCtx,
  query: DurableWorkAttemptPageQuery,
): DurableWorkAttemptPage {
    return ledgerListWorkAttemptPage(ctx.database, ctx.workStorageLimits, query);
  }

export function lgcListWorkSnapshotPage(
  ctx: lgcCtx,
  query: DurableWorkSnapshotPageQuery,
): DurableWorkSnapshotPage {
    return ledgerListWorkSnapshotPage(ctx.database, ctx.workStorageLimits, query);
  }

export function lgcRecordWorkStartPromptInsideTransaction(
  ctx: lgcCtx,
  input: {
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
  },
): Extract<DurableEligibleManualWorkAttemptOutcome, {
    readonly case: "prompted";
  }> {
    const decisiveContext = input.execution?.context ?? input.actorContext;
    const decisiveResponse = input.execution?.response ?? input.actorResponse;
    if (
      decisiveResponse.decision !== GrantDecision.PROMPT ||
      (
        input.execution === undefined
          ? input.actorResponse.decision !== GrantDecision.PROMPT
          : input.actorResponse.decision !== GrantDecision.ALLOW &&
            !(
              input.retry?.actorOnceAuthorizationSha256 !== undefined &&
              input.actorResponse.decision === GrantDecision.PROMPT
            )
      )
    ) {
      throw new DurableLedgerInvariantError(
        "Work Start prompt evidence is not sequentially decisive");
    }
    const policy = ctx.grantPromptPolicy?.capabilities.find(
      (candidate) => candidate.capability === decisiveContext.capability);
    if (
      policy === undefined ||
      ctx.grantPromptPolicy === undefined ||
      policy.description.trim().length === 0
    ) {
      throw new DurableLedgerInvariantError(
        "Work Start prompt lacks pinned presentation policy");
    }
    const contextBytes = canonicalProtoBytes(
      EvaluateGrantRequestSchema,
      decisiveContext);
    const contextSha256 = sha256(contextBytes);
    const promptKeySha256 = workGrantPromptKeySha256(
      decisiveContext,
      contextSha256);
    const pending = ctx.database.query(
      `SELECT ask_uid, context, context_sha256, policy_revision_sha256
       FROM grant_prompt_asks
       WHERE prompt_key_sha256 = ? AND resolved_space_seq IS NULL`).get(promptKeySha256) as {
      ask_uid: string;
      context: SQLiteBlob;
      context_sha256: SQLiteBlob;
      policy_revision_sha256: SQLiteBlob;
    } | null;
    let ask: Ask;
    let askEnvelope: EventEnvelope | undefined;
    let attentionSequence: bigint | undefined;
    if (pending !== null) {
      if (
        !bytesEqual(pending.context, contextBytes) ||
        !bytesEqual(pending.context_sha256, contextSha256) ||
        !bytesEqual(
          pending.policy_revision_sha256,
          ctx.grantPromptPolicy.revisionSha256)
      ) {
        throw new DurableLedgerInvariantError(
          "pending Grant prompt context is invalid");
      }
      ask = readRequired(ctx.database, "asks", "ask_uid", pending.ask_uid, AskSchema);
      if (ask.state !== AskState.PENDING) {
        throw new DurableLedgerInvariantError(
          "pending Grant prompt index names a terminal Ask");
      }
    } else {
      requireTypedUID(
        input.candidateAskUid,
        "ask",
        "candidate_ask_uid");
      if (
        input.challengeNonce.byteLength !== 32 ||
        input.challengeNonce.every((byte) => byte === 0)
      ) {
        throw new DurableLedgerInvariantError(
          "Grant prompt challenge nonce must be fresh and 32 bytes");
      }
      requireUnusedGrantPromptChallengeInsideTransaction(ctx.database, 
        input.challengeNonce);
      const expiresAtMs = input.at.getTime() + policy.timeoutMs;
      if (
        !Number.isSafeInteger(expiresAtMs) ||
        expiresAtMs <= input.at.getTime()
      ) {
        throw new DurableLedgerInvariantError(
          "Grant prompt expiry is outside trusted time range");
      }
      ask = create(AskSchema, {
        askUid: input.candidateAskUid,
        spaceUid: input.workItem.spaceUid,
        askingParticipantUid: input.workItem.targetParticipantUids[0]!,
        kind: AskKind.APPROVAL,
        state: AskState.PENDING,
        prompt: policy.description,
        body: "Review the exact capability request and choose its scope.",
        options: workGrantPromptOptions(),
        allowsFreeText: false,
        timeoutMs: BigInt(policy.timeoutMs),
        expiryBehavior: AskExpiryBehavior.FAIL,
        expiresAt: timestamp(new Date(expiresAtMs)),
        commitMode: AnswerCommitMode.FORK_RESUME,
        detail: {
          case: "approval",
          value: create(ApprovalDetailSchema, {
            approval: {
              case: "grant",
              value: create(GrantApprovalSchema, {
                context: decisiveContext,
                capabilityDescription: policy.description,
                challengeNonce: input.challengeNonce,
              }),
            },
          }),
        },
        createdAt: clone(TimestampSchema, input.evaluatedAt),
        threadUid: input.workItem.threadUid,
      });
      validateAskBounds(ask);
      askEnvelope = appendInsideTransaction(ctx.database, ctx.askStorageLimits, ctx.boardEventMaxFrameBytes, ctx.clock, 
        input.workItem.spaceUid,
        {
          participantUid: ask.askingParticipantUid,
          emittedAt: input.at,
          event: create(SpaceLedgerEventSchema, {
            event: {
              case: "askRaised",
              value: create(AskRaisedEventSchema, { ask }),
            },
          }),
        });
      ask = readRequired(ctx.database, "asks", "ask_uid", ask.askUid, AskSchema);
    }

    const boardHead = ctx.database.query(
      "SELECT last_seq FROM board_stream_heads WHERE space_uid = ?").get(input.workItem.spaceUid) as { last_seq: SQLiteBlob } | null;
    if (boardHead === null) {
      throw new DurableLedgerInvariantError(
        "Work Start prompt lacks a Board high-water");
    }
    const requestSha256 = sha256(input.requestBytes);
    const preWorkItemBytes = canonicalProtoBytes(
      WorkItemSchema,
      input.workItem);
    const preWorkItemSha256 = sha256(preWorkItemBytes);
    const computedActionSha256 = framedSha256(
      "spaces.v1/work-start-prompt-action/1",
      [
        UTF8_ENCODER.encode(input.idempotency.principalUid),
        UTF8_ENCODER.encode(input.idempotency.method),
        UTF8_ENCODER.encode(input.idempotency.key),
        UTF8_ENCODER.encode(input.workItem.workItemUid),
        UTF8_ENCODER.encode(input.workItem.spaceUid),
        requestSha256,
        preWorkItemSha256,
        boardHead.last_seq,
        UTF8_ENCODER.encode(input.actor.participantUid),
        UTF8_ENCODER.encode(input.actor.clientUid ?? ""),
      ]);
    const actionSha256 = input.retry?.actionSha256 ?? computedActionSha256;
    if (!bytesEqual(actionSha256, computedActionSha256)) {
      throw new DurableLedgerInvariantError(
        "Work Start retry action identity changed");
    }
    if (input.retry === undefined) {
      ctx.database.query(
        `INSERT INTO work_start_prompt_actions(
         owner_principal_uid, method, idempotency_key,
         work_item_uid, space_uid, request, request_sha256,
         pre_work_item, pre_work_item_sha256, board_as_of_seq,
         actor_participant_uid, actor_client_uid, action_sha256
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        input.idempotency.principalUid,
        input.idempotency.method,
        input.idempotency.key,
        input.workItem.workItemUid,
        input.workItem.spaceUid,
        input.requestBytes,
        requestSha256,
        preWorkItemBytes,
        preWorkItemSha256,
        boardHead.last_seq,
        input.actor.participantUid,
        input.actor.clientUid ?? null,
        actionSha256);
    }

    const promptAudit = appendGrantAuditInsideTransaction(ctx.database, ctx.grantAuditEventMaxFrameBytes, 
      input.principalAuthorizationHead.hostUid,
      create(GrantAuditEventSchema, {
        kind: {
          case: "evaluationPrompted",
          value: create(EvaluationPromptedSchema, {
            context: decisiveContext,
            askUid: ask.askUid,
          }),
        },
      }),
      input.actor.principalUid,
      input.actor.participantUid,
      input.at);
    if (askEnvelope !== undefined) {
      const identitySha256 = framedSha256(
        "spaces.v1/grant-prompt-ask/1",
        [
          UTF8_ENCODER.encode(ask.askUid),
          UTF8_ENCODER.encode(ask.spaceUid),
          UTF8_ENCODER.encode(ask.threadUid),
          UTF8_ENCODER.encode(ask.askingParticipantUid),
          contextSha256,
          promptKeySha256,
          encodeSequence(askEnvelope.seq),
          encodeSequence(promptAudit.seq),
          ctx.grantPromptPolicy.revisionSha256,
          sha256(canonicalProtoBytes(AskSchema, ask)),
        ]);
      ctx.database.query(
        `INSERT INTO grant_prompt_asks(
           ask_uid, space_uid, thread_uid, asking_participant_uid,
           context, context_sha256, principal_uid,
           natural_participant_uid, capability, level,
           natural_space_uid, natural_terminal_uid, natural_path,
           prompt_key_sha256, raised_space_seq,
           initial_evaluation_audit_seq, policy_revision_sha256,
           identity_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        ask.askUid,
        ask.spaceUid,
        ask.threadUid,
        ask.askingParticipantUid,
        contextBytes,
        contextSha256,
        decisiveContext.principalUid,
        decisiveContext.participantUid ?? "",
        decisiveContext.capability,
        decisiveContext.level,
        decisiveContext.spaceUid ?? "",
        decisiveContext.terminalUid ?? "",
        decisiveContext.path ?? "",
        promptKeySha256,
        encodeSequence(askEnvelope.seq),
        encodeSequence(promptAudit.seq),
        ctx.grantPromptPolicy.revisionSha256,
        identitySha256);
      attentionSequence =
        lgcAdvanceAttentionSequenceInsideTransaction(ctx);
    }

    const denial = create(GrantDenialSchema, {
      capability: decisiveContext.capability,
      requestedLevel: decisiveContext.level,
      decision: GrantDecision.PROMPT,
      askUid: ask.askUid,
    });
    const error = create(ErrorSchema, {
      code: ErrorCode.PERMISSION_DENIED,
      message: "grant approval required",
      retryable: true,
      details: [anyPack(GrantDenialSchema, denial)],
    });
    const denialBytes = canonicalProtoBytes(GrantDenialSchema, denial);
    const errorBytes = canonicalProtoBytes(ErrorSchema, error);
    const common = {
      evaluatedAt: canonicalProtoBytes(TimestampSchema, input.evaluatedAt),
      grantAuditAsOfSeq: encodeSequence(input.grantAuditAsOf),
    };
    const stages = input.execution === undefined
      ? [{
        ordinal: 1,
        subjectKind: 1,
        principal: input.actorPrincipal,
        context: input.actorContext,
        response: input.actorResponse,
        prompted: true,
      }]
      : [
        {
          ordinal: 1,
          subjectKind: 1,
          principal: input.actorPrincipal,
          context: input.actorContext,
          response: input.actorResponse,
          prompted: false,
        },
        {
          ordinal: 2,
          subjectKind: 2,
          principal: input.execution.principal,
          context: input.execution.context,
          response: input.execution.response,
          prompted: true,
        },
      ];
    for (const stage of stages) {
      const stageContextBytes = canonicalProtoBytes(
        EvaluateGrantRequestSchema,
        stage.context);
      const stageResponseBytes = canonicalProtoBytes(
        EvaluateGrantResponseSchema,
        stage.response);
      const stageContextSha256 = sha256(stageContextBytes);
      const stageResponseSha256 = sha256(stageResponseBytes);
      const onceAuthorizationSha256 = stage.subjectKind === 1
        ? input.retry?.actorOnceAuthorizationSha256
        : undefined;
      const evaluationIndex = input.retry?.evaluationIndex ?? 1;
      const evaluationSha256 = framedSha256(
        input.retry === undefined
          ? "spaces.v1/work-start-prompt-evaluation/1"
          : "spaces.v1/work-start-prompt-evaluation/2",
        [
          actionSha256,
          ...(input.retry === undefined
            ? []
            : [encodeSequence(BigInt(evaluationIndex))]),
          Uint8Array.of(stage.ordinal),
          Uint8Array.of(stage.subjectKind),
          stageContextSha256,
          stageResponseSha256,
          common.evaluatedAt,
          input.evaluatorRevisionSha256,
          common.grantAuditAsOfSeq,
          input.grantSetSha256,
          UTF8_ENCODER.encode(input.principalAuthorizationHead.hostUid),
          encodeSequence(
            BigInt(input.principalAuthorizationHead.lastSeq)),
          input.principalAuthorizationHead.lastDigestSha256,
          encodeSequence(BigInt(stage.principal.sourceSeq)),
          stage.principal.sourceDigestSha256,
          stage.prompted ? UTF8_ENCODER.encode(ask.askUid) : new Uint8Array(),
          stage.prompted
            ? encodeSequence(promptAudit.seq)
            : ZERO_SEQUENCE,
          stage.prompted ? sha256(denialBytes) : new Uint8Array(),
          stage.prompted ? sha256(errorBytes) : new Uint8Array(),
          ...(input.retry === undefined
            ? []
            : [onceAuthorizationSha256 ?? new Uint8Array()]),
        ]);
      ctx.database.query(
        `INSERT INTO work_start_prompt_evaluations(
           owner_principal_uid, method, idempotency_key,
           evaluation_index, ordinal, subject_kind, ask_uid,
           context, context_sha256, response, response_sha256,
           evaluated_at, evaluator_revision_sha256,
           grant_audit_as_of_seq, grant_set_sha256,
           principal_authorization_host_uid,
           principal_authorization_as_of_seq,
           principal_authorization_as_of_digest,
           subject_principal_source_seq,
           subject_principal_source_digest,
           evaluation_audit_seq, once_authorization_sha256,
           evaluation_sha256,
           denial, denial_sha256, error, error_sha256
         ) VALUES (
           ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?, ?
         )`).run(
        input.idempotency.principalUid,
        input.idempotency.method,
        input.idempotency.key,
        evaluationIndex,
        stage.ordinal,
        stage.subjectKind,
        stage.prompted ? ask.askUid : null,
        stageContextBytes,
        stageContextSha256,
        stageResponseBytes,
        stageResponseSha256,
        common.evaluatedAt,
        input.evaluatorRevisionSha256,
        common.grantAuditAsOfSeq,
        input.grantSetSha256,
        input.principalAuthorizationHead.hostUid,
        input.principalAuthorizationHead.lastSeq,
        input.principalAuthorizationHead.lastDigestSha256,
        stage.principal.sourceSeq,
        stage.principal.sourceDigestSha256,
        stage.prompted ? encodeSequence(promptAudit.seq) : null,
        onceAuthorizationSha256 ?? null,
        evaluationSha256,
        stage.prompted ? denialBytes : null,
        stage.prompted ? sha256(denialBytes) : null,
        stage.prompted ? errorBytes : null,
        stage.prompted ? sha256(errorBytes) : null);
    }
    return {
      case: "prompted",
      ask,
      error,
      denial,
      replayed: false,
      spaceLedgerEnvelopes:
        askEnvelope === undefined ? [] : [askEnvelope],
      grantAuditEnvelopes: [
        ...input.precedingGrantAuditEnvelopes,
        promptAudit,
      ],
      ...(attentionSequence === undefined ? {} : { attentionSequence }),
    };
  }

export function lgcValidateWorkOwnershipProjectionInsideTransaction(
  ctx: lgcCtx,

): void {
    const spaceRows = ctx.database.query(
      "SELECT space_uid, message FROM spaces ORDER BY space_uid").all() as Array<{ space_uid: string; message: SQLiteBlob }>;
    const headRows = ctx.database.query(
      "SELECT space_uid, last_seq FROM board_stream_heads ORDER BY space_uid").all() as Array<{ space_uid: string; last_seq: SQLiteBlob }>;
    if (headRows.length !== spaceRows.length) {
      throw new DurableLedgerInvariantError(
        "Board stream heads do not cover every Space");
    }
    const latestItems = new Map<string, WorkItem>();
    const attempts = new Map<string, WorkAttempt>();
    const bridges = new Map<string, BridgeConfiguration>();
    for (let spaceIndex = 0; spaceIndex < spaceRows.length; spaceIndex += 1) {
      const spaceRow = spaceRows[spaceIndex]!;
      const headRow = headRows[spaceIndex]!;
      if (headRow.space_uid !== spaceRow.space_uid) {
        throw new DurableLedgerInvariantError(
          "Board stream head belongs to a different Space");
      }
      const space = decodeStoredCanonical(
        SpaceSchema,
        spaceRow.message,
        "stored Board Space is invalid");
      const rows = ctx.database.query(
        `SELECT seq, envelope, envelope_sha256
         FROM board_events WHERE space_uid = ? ORDER BY seq`).all(space.spaceUid) as Array<{
        seq: SQLiteBlob;
        envelope: SQLiteBlob;
        envelope_sha256: SQLiteBlob;
      }>;
      let ended = false;
      let pendingAttemptTransition:
        | {
          readonly kind:
            | "created"
            | "itemCancelled"
            | "terminal"
            | "blocked"
            | "resumed"
            | "verifying"
            | "skipped";
          readonly attemptUid: string;
          readonly actorBytes: Uint8Array;
          readonly emittedAtBytes: Uint8Array;
        }
        | undefined;
      rows.forEach((row, index) => {
        const sequence = BigInt(index + 1);
        const envelope = decodeStoredCanonical(
          EventEnvelopeSchema,
          row.envelope,
          "stored Board EventEnvelope is invalid");
        requireBoardEventFrameCapacity(ctx.boardEventMaxFrameBytes, envelope);
        const emittedAt = requireMessage(
          envelope.emittedAt,
          "Board EventEnvelope.emitted_at");
        timestampScalar(
          emittedAt,
          "Board EventEnvelope.emitted_at");
        if (
          decodeSequence(row.seq) !== sequence ||
          envelope.seq !== sequence ||
          envelope.stream?.scopeUid !== space.spaceUid ||
          envelope.stream.kind !== StreamKind.BOARD_EVENTS ||
          !bytesEqual(row.envelope_sha256, sha256(row.envelope)) ||
          ended
        ) {
          throw new DurableLedgerInvariantError(
            "Board event sequence, digest, or stream binding is invalid");
        }
        if (envelope.event.case === "end") {
          if (
            envelope.event.value.reason !== "space_archived" ||
            index !== rows.length - 1 ||
            pendingAttemptTransition !== undefined
          ) {
            throw new DurableLedgerInvariantError(
              "Board StreamEnd is not the final archive boundary");
          }
          ended = true;
          return;
        }
        if (envelope.event.case !== "board") {
          throw new DurableLedgerInvariantError(
            "Board stream contains an unsupported envelope arm");
        }
        const event = envelope.event.value;
        const actor = boardEventActor(event);
        const systemActor = actor !== undefined &&
          actor.hostSystem &&
          actor.principalUid === undefined &&
          actor.participantUid === undefined &&
          actor.clientUid === undefined &&
          envelope.participantUid === undefined;
        const attributedActor = actor !== undefined &&
          !actor.hostSystem &&
          actor.principalUid !== undefined &&
          actor.participantUid !== undefined &&
          envelope.participantUid === actor.participantUid;
        if (!systemActor && !attributedActor) {
          throw new DurableLedgerInvariantError(
            "stored Board actor attribution is invalid");
        }
        if (attributedActor) {
          const participant = requireParticipant(ctx.database, 
            space.spaceUid,
            actor!.participantUid!);
          if (participant.principalUid !== actor!.principalUid) {
            throw new DurableLedgerInvariantError(
              "stored Board actor principal binding is invalid");
          }
        }
        if (event.event.case === "workItemCreated") {
          if (pendingAttemptTransition !== undefined) {
            throw new DurableLedgerInvariantError(
              "WorkAttempt transition is not immediately owner-paired");
          }
          const item = requireMessage(
            event.event.value.workItem,
            "WorkItemCreated.work_item");
          validateStoredFoundationWorkItem(item);
          if (
            !attributedActor ||
            item.spaceUid !== space.spaceUid ||
            latestItems.has(item.workItemUid) ||
            item.state !== WorkItemState.ACTIVE ||
            item.revisionCount !== 1n ||
            item.lastAttemptUid !== undefined ||
            compareTimestamps(item.createdAt!, item.updatedAt!) !== 0 ||
            compareTimestamps(item.updatedAt!, emittedAt) !== 0
          ) {
            throw new DurableLedgerInvariantError(
              "WorkItem creation history is invalid");
          }
          latestItems.set(item.workItemUid, clone(WorkItemSchema, item));
        } else if (event.event.case === "workItemUpdated") {
          const item = requireMessage(
            event.event.value.workItem,
            "WorkItemUpdated.work_item");
          const prior = latestItems.get(item.workItemUid);
          const transition = prior === undefined
            ? undefined
            : validateFoundationWorkItemTransition(prior, item);
          const pending = pendingAttemptTransition;
          const expectedActor =
              transition === "attemptFinished" ||
              transition === "attemptBlocked" ||
              transition === "attemptResumed" ||
              transition === "attemptSkipped" ||
              transition === "verificationStarted" ||
              transition === "scheduleAdvanced" ||
              transition === "started" && systemActor
            ? systemActor
            : attributedActor;
          if (
            !expectedActor ||
            prior === undefined ||
            item.spaceUid !== space.spaceUid ||
            compareTimestamps(item.updatedAt!, emittedAt) !== 0 ||
            (
              transition === "started"
                ? pending?.kind !== "created" ||
                  pending.attemptUid !== item.lastAttemptUid
                : transition === "attemptSkipped"
                ? pending?.kind !== "skipped" ||
                  pending.attemptUid !== item.lastAttemptUid
                : transition === "scheduleAdvanced"
                ? pending?.kind !== "skipped"
                : transition === "attemptCancelled"
                ? pending?.kind !== "itemCancelled" ||
                  pending.attemptUid !== item.lastAttemptUid
                : transition === "attemptFinished"
                ? pending?.kind !== "terminal" ||
                  pending.attemptUid !== item.lastAttemptUid
                : transition === "verificationStarted"
                ? pending?.kind !== "verifying" ||
                  pending.attemptUid !== item.lastAttemptUid
                : transition === "attemptBlocked"
                ? pending?.kind !== "blocked" ||
                  pending.attemptUid !== item.lastAttemptUid
                : transition === "attemptResumed"
                ? pending?.kind !== "resumed" ||
                  pending.attemptUid !== item.lastAttemptUid
                : pending !== undefined
            ) ||
            (
              pending !== undefined &&
              (
                !bytesEqual(
                  pending.actorBytes,
                  canonicalProtoBytes(WorkEventActorSchema, actor)) ||
                !bytesEqual(
                  pending.emittedAtBytes,
                  canonicalProtoBytes(TimestampSchema, emittedAt))
              )
            )
          ) {
            throw new DurableLedgerInvariantError(
              "WorkItem revision history is invalid");
          }
          pendingAttemptTransition = undefined;
          latestItems.set(item.workItemUid, clone(WorkItemSchema, item));
        } else if (event.event.case === "workAttemptCreated") {
          if (pendingAttemptTransition !== undefined) {
            throw new DurableLedgerInvariantError(
              "WorkAttempt transition is not immediately owner-paired");
          }
          const attempt = requireMessage(
            event.event.value.workAttempt,
            "WorkAttemptCreated.work_attempt");
          validateStoredFoundationWorkAttempt(attempt);
          const scheduledCreation =
            attempt.trigger !== WorkAttemptTrigger.MANUAL;
          if (
            !(scheduledCreation ? systemActor : attributedActor) ||
            attempt.spaceUid !== space.spaceUid ||
            attempts.has(attempt.workAttemptUid) ||
            (
              attempt.state !== WorkAttemptState.PENDING &&
              attempt.state !== WorkAttemptState.SKIPPED
            ) ||
            compareTimestamps(attempt.updatedAt!, emittedAt) !== 0
          ) {
            throw new DurableLedgerInvariantError(
              "WorkAttempt creation history is invalid");
          }
          attempts.set(
            attempt.workAttemptUid,
            clone(WorkAttemptSchema, attempt));
          pendingAttemptTransition = {
            kind: attempt.state === WorkAttemptState.SKIPPED
              ? "skipped"
              : "created",
            attemptUid: attempt.workAttemptUid,
            actorBytes: canonicalProtoBytes(WorkEventActorSchema, actor),
            emittedAtBytes: canonicalProtoBytes(TimestampSchema, emittedAt),
          };
        } else if (event.event.case === "workAttemptUpdated") {
          if (pendingAttemptTransition !== undefined) {
            throw new DurableLedgerInvariantError(
              "WorkAttempt transition is not immediately owner-paired");
          }
          const attempt = requireMessage(
            event.event.value.workAttempt,
            "WorkAttemptUpdated.work_attempt");
          const prior = attempts.get(attempt.workAttemptUid);
          if (prior === undefined) {
            throw new DurableLedgerInvariantError(
              "WorkAttempt update has no creation history");
          }
          const transition = validateFoundationWorkAttemptTransition(
            prior,
            attempt);
          const expectedActor =
              transition === "terminal" ||
              transition === "blocked" ||
              transition === "resumed" ||
              transition === "prechecking" ||
              transition === "precheckContinued" ||
              transition === "verifying" ||
              transition === "verificationProgress"
            ? systemActor
            : attributedActor;
          if (
            attempt.spaceUid !== space.spaceUid ||
            compareTimestamps(attempt.updatedAt!, emittedAt) !== 0 ||
            !expectedActor
          ) {
            throw new DurableLedgerInvariantError(
              "WorkAttempt update history is invalid");
          }
          attempts.set(
            attempt.workAttemptUid,
            clone(WorkAttemptSchema, attempt));
          if (
            transition === "itemCancelled" ||
            transition === "terminal" ||
            transition === "blocked" ||
            transition === "resumed" ||
            transition === "verifying"
          ) {
            pendingAttemptTransition = {
              kind: transition,
              attemptUid: attempt.workAttemptUid,
              actorBytes: canonicalProtoBytes(WorkEventActorSchema, actor),
              emittedAtBytes: canonicalProtoBytes(TimestampSchema, emittedAt),
            };
          }
        } else if (event.event.case === "scheduleUpdated") {
          if (pendingAttemptTransition !== undefined) {
            throw new DurableLedgerInvariantError(
              "Schedule update interrupted an attempt/owner pair");
          }
          const schedule = requireMessage(
            event.event.value.schedule,
            "ScheduleUpdated.schedule");
          const item = latestItems.get(schedule.workItemUid);
          if (
            item === undefined ||
            item.schedule?.scheduleUid !== schedule.scheduleUid ||
            (!systemActor && !attributedActor)
          ) {
            throw new DurableLedgerInvariantError(
              "Schedule update history is invalid");
          }
          item.schedule = clone(ScheduleSchema, schedule);
        } else if (
          event.event.case === "bridgeCreated" ||
          event.event.case === "bridgeUpdated"
        ) {
          if (pendingAttemptTransition !== undefined) {
            throw new DurableLedgerInvariantError(
              "WorkAttempt transition is not immediately owner-paired");
          }
          const bridge = requireMessage(
            event.event.value.bridge,
            `${event.event.case}.bridge`);
          const prior = bridges.get(bridge.bridgeUid);
          const validCreation = event.event.case === "bridgeCreated" &&
            attributedActor && prior === undefined && bridge.revisionCount === 1n;
          const validUpdate = event.event.case === "bridgeUpdated" &&
            (attributedActor || systemActor) && prior !== undefined &&
            bridge.revisionCount === prior.revisionCount + 1n &&
            bridge.spaceUid === prior.spaceUid &&
            equals(
              StreamRefSchema,
              requireMessage(bridge.source, "BridgeConfiguration.source"),
              requireMessage(prior.source, "prior BridgeConfiguration.source"));
          if (
            bridge.spaceUid !== space.spaceUid ||
            (!validCreation && !validUpdate)
          ) {
            throw new DurableLedgerInvariantError(
              "Bridge configuration history is invalid");
          }
          bridges.set(
            bridge.bridgeUid,
            clone(BridgeConfigurationSchema, bridge));
        } else if (event.event.case === "bridgeDeliveryStateChanged") {
          const delivery = event.event.value;
          const bridge = bridges.get(delivery.bridgeUid);
          if (
            pendingAttemptTransition !== undefined ||
            !systemActor ||
            bridge === undefined ||
            delivery.sourceSeq < 1n ||
            delivery.resultRef.length === 0 ||
            !equals(
              StreamRefSchema,
              requireMessage(delivery.source, "BridgeDeliveryStateChanged.source"),
              requireMessage(bridge.source, "BridgeConfiguration.source"))
          ) {
            throw new DurableLedgerInvariantError(
              "Bridge delivery-state history is invalid");
          }
        } else {
        throw new DurableLedgerInvariantError(
          "Board event arm is not implemented by schema v49");
        }
      });
      if (
        decodeSequence(headRow.last_seq) !== BigInt(rows.length) ||
        (space.status === SpaceStatus.ARCHIVED) !== ended ||
        pendingAttemptTransition !== undefined
      ) {
        throw new DurableLedgerInvariantError(
          "Board stream head or lifecycle boundary is invalid");
      }
    }

    const itemRows = ctx.database.query(
      `SELECT work_item_uid, space_uid, thread_uid, state, mode,
              autonomy_session_uid, budget_uid, revision_count,
              last_attempt_uid, message, message_sha256
       FROM work_items ORDER BY work_item_uid`).all() as Array<{
      work_item_uid: string;
      space_uid: string;
      thread_uid: string;
      state: number;
      mode: number;
      autonomy_session_uid: string | null;
      budget_uid: string | null;
      revision_count: number;
      last_attempt_uid: string | null;
      message: SQLiteBlob;
      message_sha256: SQLiteBlob;
    }>;
    if (itemRows.length !== latestItems.size) {
      throw new DurableLedgerInvariantError(
        "WorkItem projection and Board history differ");
    }
    const itemCountBySpace = new Map<string, number>();
    for (const row of itemRows) {
      const item = decodeStoredCanonical(
        WorkItemSchema,
        row.message,
        "stored WorkItem projection is invalid");
      const projected = latestItems.get(row.work_item_uid);
      if (
        projected === undefined ||
        !equals(WorkItemSchema, item, projected) ||
        !bytesEqual(row.message_sha256, sha256(row.message)) ||
        row.space_uid !== item.spaceUid ||
        row.thread_uid !== item.threadUid ||
        row.state !== item.state ||
        row.mode !== item.mode ||
        row.autonomy_session_uid !== (item.autonomySessionUid ?? null) ||
        row.budget_uid !== (item.budgetUid ?? null) ||
        row.revision_count !== Number(item.revisionCount) ||
        row.last_attempt_uid !== (item.lastAttemptUid ?? null)
      ) {
        throw new DurableLedgerInvariantError(
          "WorkItem projection mirror or digest is invalid");
      }
      if (item.lastAttemptUid !== undefined) {
        const attempt = attempts.get(item.lastAttemptUid);
        if (
          attempt === undefined ||
          attempt.workItemUid !== item.workItemUid ||
          attempt.spaceUid !== item.spaceUid
        ) {
          throw new DurableLedgerInvariantError(
            "WorkItem last attempt backlink is invalid");
        }
      }
      const itemCount = (itemCountBySpace.get(item.spaceUid) ?? 0) + 1;
      itemCountBySpace.set(item.spaceUid, itemCount);
      if (itemCount > ctx.workStorageLimits.maxWorkItemsPerSpace) {
        throw new DurableWorkCapacityError(
          "max_work_items_per_space",
          ctx.workStorageLimits.maxWorkItemsPerSpace,
          item.spaceUid);
      }
      if (
        item.state !== WorkItemState.CANCELLED &&
        item.state !== WorkItemState.COMPLETED
      ) {
        requireFoundationWorkItemLifecycleFrameCapacity(ctx.boardEventMaxFrameBytes, item);
      } else {
        requireFoundationWorkItemResponseFrameCapacity(ctx.boardEventMaxFrameBytes, item);
      }
    }

    const attemptRows = ctx.database.query(
      `SELECT work_attempt_uid, work_item_uid, space_uid, trigger, state,
              autonomy_session_uid, dispatch_uid, message, message_sha256
       FROM work_attempts ORDER BY work_attempt_uid`).all() as Array<{
      work_attempt_uid: string;
      work_item_uid: string;
      space_uid: string;
      trigger: number;
      state: number;
      autonomy_session_uid: string | null;
      dispatch_uid: string | null;
      message: SQLiteBlob;
      message_sha256: SQLiteBlob;
    }>;
    if (attemptRows.length !== attempts.size) {
      throw new DurableLedgerInvariantError(
        "WorkAttempt projection and Board history differ");
    }
    const activeAttemptCountBySpace = new Map<string, number>();
    for (const row of attemptRows) {
      const attempt = decodeStoredCanonical(
        WorkAttemptSchema,
        row.message,
        "stored WorkAttempt projection is invalid");
      const projected = attempts.get(row.work_attempt_uid);
      const item = latestItems.get(attempt.workItemUid);
      const latest = item?.lastAttemptUid === attempt.workAttemptUid;
      const active = attempt.state === WorkAttemptState.PENDING ||
        attempt.state === WorkAttemptState.PRECHECKING ||
        attempt.state === WorkAttemptState.DISPATCHED ||
        attempt.state === WorkAttemptState.BLOCKED ||
        attempt.state === WorkAttemptState.VERIFYING;
      const ownerCompatible = !latest
        ? !active
        : active
        ? attempt.state === WorkAttemptState.BLOCKED
          ? item?.state === WorkItemState.BLOCKED
          : item?.state === WorkItemState.RUNNING
        : attempt.state === WorkAttemptState.SUCCEEDED
        ? item?.state === WorkItemState.COMPLETED
        : attempt.state === WorkAttemptState.SKIPPED
        ? item?.state === WorkItemState.ACTIVE
        : attempt.state === WorkAttemptState.FAILED ||
            (
              attempt.state === WorkAttemptState.CANCELLED &&
              attempt.cancelReason === WorkCancelReason.DISPATCH_CANCELLED
            )
        ? item?.state === WorkItemState.ACTIVE
        : item?.state === WorkItemState.CANCELLED;
      if (
        projected === undefined ||
        item === undefined ||
        !equals(WorkAttemptSchema, attempt, projected) ||
        !bytesEqual(row.message_sha256, sha256(row.message)) ||
        row.work_item_uid !== attempt.workItemUid ||
        row.space_uid !== attempt.spaceUid ||
        row.trigger !== attempt.trigger ||
        row.state !== attempt.state ||
        row.autonomy_session_uid !== (attempt.autonomySessionUid ?? null) ||
        row.dispatch_uid !== (attempt.dispatchUid ?? null) ||
        !ownerCompatible
      ) {
        throw new DurableLedgerInvariantError(
          "WorkAttempt projection mirror, digest, or owner is invalid");
      }
      requireFoundationWorkAttemptResponseFrameCapacity(ctx.boardEventMaxFrameBytes, attempt);
      if (active) {
        const activeCount =
          (activeAttemptCountBySpace.get(attempt.spaceUid) ?? 0) + 1;
        activeAttemptCountBySpace.set(attempt.spaceUid, activeCount);
        if (
          activeCount >
            ctx.workStorageLimits.maxActiveAttemptsPerSpace
        ) {
          throw new DurableWorkCapacityError(
            "max_active_attempts_per_space",
            ctx.workStorageLimits.maxActiveAttemptsPerSpace,
            attempt.spaceUid);
        }
      }
    }
    const scheduleRows = ctx.database.query(
      `SELECT schedule_uid, work_item_uid, space_uid, state,
              next_run_seconds, next_run_nanos,
              last_evaluated_seconds, last_evaluated_nanos,
              message, message_sha256
       FROM work_schedules ORDER BY schedule_uid`).all() as Array<{
      schedule_uid: string;
      work_item_uid: string;
      space_uid: string;
      state: number;
      next_run_seconds: number | null;
      next_run_nanos: number | null;
      last_evaluated_seconds: number | null;
      last_evaluated_nanos: number | null;
      message: SQLiteBlob;
      message_sha256: SQLiteBlob;
    }>;
    const scheduledItems = [...latestItems.values()].filter(
      (item) => item.schedule !== undefined);
    if (scheduleRows.length !== scheduledItems.length) {
      throw new DurableLedgerInvariantError(
        "Work Schedule projection does not cover scheduled WorkItems");
    }
    const scheduleCountBySpace = new Map<string, number>();
    for (const row of scheduleRows) {
      const schedule = decodeStoredCanonical(
        ScheduleSchema,
        row.message,
        "stored Work Schedule projection is invalid");
      const item = latestItems.get(row.work_item_uid);
      const next = schedule.nextRunAt;
      const last = schedule.lastEvaluatedAt;
      if (
        item?.schedule === undefined ||
        !equals(ScheduleSchema, schedule, item.schedule) ||
        !bytesEqual(row.message_sha256, sha256(row.message)) ||
        row.schedule_uid !== schedule.scheduleUid ||
        row.work_item_uid !== schedule.workItemUid ||
        row.space_uid !== item.spaceUid ||
        row.state !== schedule.state ||
        row.next_run_seconds !==
          (next === undefined ? null : Number(next.seconds)) ||
        row.next_run_nanos !== (next?.nanos ?? null) ||
        row.last_evaluated_seconds !==
          (last === undefined ? null : Number(last.seconds)) ||
        row.last_evaluated_nanos !== (last?.nanos ?? null)
      ) {
        throw new DurableLedgerInvariantError(
          "Work Schedule projection mirror or digest is invalid");
      }
      validateWorkSchedule(
        requireMessage(schedule.spec, "Schedule.spec"),
        timestampDate(
          requireMessage(schedule.createdAt, "Schedule.created_at"),
          "Schedule.created_at"),
        ctx.workStorageLimits.maxMissedRunGraceMilliseconds);
      const count = (scheduleCountBySpace.get(item.spaceUid) ?? 0) + 1;
      scheduleCountBySpace.set(item.spaceUid, count);
      if (count > ctx.workStorageLimits.maxSchedulesPerSpace) {
        throw new DurableWorkCapacityError(
          "max_schedules_per_space",
          ctx.workStorageLimits.maxSchedulesPerSpace,
          item.spaceUid);
      }
    }
    const claimRows = ctx.database.query(
      `SELECT schedule_uid, scheduled_seconds, scheduled_nanos,
              work_attempt_uid, claimed_at
       FROM work_schedule_occurrence_claims
       ORDER BY schedule_uid, scheduled_seconds, scheduled_nanos`).all() as Array<{
      schedule_uid: string;
      scheduled_seconds: number;
      scheduled_nanos: number;
      work_attempt_uid: string;
      claimed_at: SQLiteBlob;
    }>;
    const scheduledAttempts = [...attempts.values()].filter(
      (attempt) => attempt.trigger !== WorkAttemptTrigger.MANUAL);
    if (claimRows.length !== scheduledAttempts.length) {
      throw new DurableLedgerInvariantError(
        "Work Schedule claims do not cover scheduled attempts");
    }
    for (const claim of claimRows) {
      const attempt = attempts.get(claim.work_attempt_uid);
      const scheduledAt = attempt?.scheduledAt;
      decodeStoredCanonical(
        TimestampSchema,
        claim.claimed_at,
        "stored Work Schedule claim time is invalid");
      if (
        attempt === undefined ||
        attempt.trigger === WorkAttemptTrigger.MANUAL ||
        scheduledAt === undefined ||
        attempt.scheduleUid !== claim.schedule_uid ||
        Number(scheduledAt.seconds) !== claim.scheduled_seconds ||
        scheduledAt.nanos !== claim.scheduled_nanos
      ) {
        throw new DurableLedgerInvariantError(
          "Work Schedule occurrence claim is invalid");
      }
    }
    const bindingTriggerRows = ctx.database.query(
      `SELECT name, sql FROM sqlite_master
       WHERE type = 'trigger' AND name LIKE 'work_dispatch_%'
         AND (
           name LIKE '%_update' OR
           name LIKE '%_delete'
         )
       ORDER BY name`).all() as Array<{ name: string; sql: string | null }>;
    if (
      bindingTriggerRows.length !== WORK_IMMUTABLE_TRIGGER_SQL.size ||
      bindingTriggerRows.some((row) =>
        canonicalSql(row.sql) !==
          WORK_IMMUTABLE_TRIGGER_SQL.get(row.name)
      )
    ) {
      throw new DurableLedgerInvariantError(
        "Work Dispatch binding immutability triggers are missing or invalid");
    }
    const bindingRows = ctx.database.query(
      `SELECT work_attempt_uid, work_item_uid, space_uid, dispatch_uid,
              method, idempotency_key, work_item, work_item_sha256,
              request, request_sha256,
              authority_policy_revision_sha256, authority_binding_sha256,
              binding_sha256, conversation_seq, board_seq, bound_at, row_sha256
       FROM work_dispatch_bindings ORDER BY work_attempt_uid`).all() as Array<WorkDispatchBindingRow & {
      readonly work_attempt_uid: string;
    }>;
    const dispatchBoundAttempts = [...attempts.values()].filter(
      (attempt) => attempt.dispatchUid !== undefined);
    if (bindingRows.length !== dispatchBoundAttempts.length) {
      throw new DurableLedgerInvariantError(
        "Work Dispatch bindings do not cover every linked attempt");
    }
    for (const row of bindingRows) {
      const attempt = attempts.get(row.work_attempt_uid);
      const item = decodeStoredCanonical(
        WorkItemSchema,
        row.work_item,
        "stored Work Dispatch WorkItem snapshot is invalid");
      validateStoredFoundationWorkItem(item);
      if (
        attempt === undefined ||
        attempt.dispatchUid !== row.dispatch_uid ||
        attempt.workItemUid !== row.work_item_uid ||
        attempt.spaceUid !== row.space_uid ||
        row.method !== WORK_DISPATCH_METHOD
      ) {
        throw new DurableLedgerInvariantError(
          "Work Dispatch binding ownership is invalid");
      }
      const request = createWorkDispatchRequest(
        item,
        attempt.workAttemptUid);
      const requestBytes = canonicalCreateDispatchRequestBytes(request);
      const boundAt = decodeStoredCanonical(
        TimestampSchema,
        row.bound_at,
        "stored Work Dispatch bound_at is invalid");
      const expectedRowSha256 = workDispatchBindingRowSha256({
        workAttemptUid: row.work_attempt_uid,
        workItemUid: row.work_item_uid,
        spaceUid: row.space_uid,
        dispatchUid: row.dispatch_uid,
        method: row.method,
        idempotencyKey: row.idempotency_key,
        workItemSha256: row.work_item_sha256,
        requestSha256: row.request_sha256,
        authorityPolicyRevisionSha256:
          row.authority_policy_revision_sha256,
        authorityBindingSha256: row.authority_binding_sha256,
        bindingSha256: row.binding_sha256,
        conversationSeq: row.conversation_seq,
        boardSeq: row.board_seq,
        boundAt: row.bound_at,
      });
      if (
        item.workItemUid !== row.work_item_uid ||
        item.spaceUid !== row.space_uid ||
        item.state !== WorkItemState.RUNNING ||
        item.lastAttemptUid !== row.work_attempt_uid ||
        !bytesEqual(row.work_item_sha256, sha256(row.work_item)) ||
        row.idempotency_key !== request.idempotencyKey ||
        !bytesEqual(row.request, requestBytes) ||
        !bytesEqual(row.request_sha256, sha256(requestBytes)) ||
        row.authority_policy_revision_sha256.byteLength !== 32 ||
        row.authority_binding_sha256.byteLength !== 32 ||
        !bytesEqual(row.row_sha256, expectedRowSha256) ||
        !bytesEqual(
          row.binding_sha256,
          workDispatchBindingSha256(
            attempt.workAttemptUid,
            request,
            row.authority_policy_revision_sha256,
            row.authority_binding_sha256))
      ) {
        throw new DurableLedgerInvariantError(
          "Work Dispatch binding digest or request is invalid");
      }
      const idempotency = idempotencyRow(ctx.database, {
        principalUid: item.executionPrincipalUid,
        method: WORK_DISPATCH_METHOD,
        key: request.idempotencyKey,
        requestBytes,
      });
      if (
        idempotency === null ||
        !sameCreateDispatchRequest(idempotency.request, requestBytes) ||
        idempotency.result_type !== CreateDispatchResponseSchema.typeName
      ) {
        throw new DurableLedgerInvariantError(
          "Work Dispatch ordinary idempotency evidence is invalid");
      }
      const response = decodeStoredCanonical(
        CreateDispatchResponseSchema,
        idempotency.result,
        "stored Work Dispatch idempotency response is invalid");
      const dispatch = requireMessage(
        response.dispatch,
        "stored Work Dispatch response.dispatch");
      readRequired(ctx.database, 
        "dispatches",
        "dispatch_uid",
        row.dispatch_uid,
        DispatchSchema);
      const conversationSequence = decodeSequence(row.conversation_seq);
      const ledgerEnvelope = readLedgerEnvelopeAt(ctx.database, 
        row.space_uid,
        conversationSequence);
      const boardEnvelope = readBoardEnvelopeAt(ctx.database, 
        row.space_uid,
        decodeSequence(row.board_seq));
      const historicalWorkItem = workItemAtBoardSequence(ctx.database, 
        row.space_uid,
        row.work_item_uid,
        decodeSequence(row.board_seq));
      const ledgerEvent = ledgerEnvelope.event.case === "ledger"
        ? ledgerEnvelope.event.value.event
        : undefined;
      const boardEvent = boardEnvelope.event.case === "board"
        ? boardEnvelope.event.value.event
        : undefined;
      const created = ledgerEvent?.case === "dispatchCreated"
        ? ledgerEvent.value
        : undefined;
      const updated = boardEvent?.case === "workAttemptUpdated"
        ? boardEvent.value
        : undefined;
      const inputTurn = created?.inputTurn;
      const historicalAttempt = updated?.workAttempt;
      const admittedBlocked = dispatch.status === DispatchStatus.BLOCKED;
      const blockedItemEnvelope = admittedBlocked
        ? readBoardEnvelopeAt(ctx.database, 
          row.space_uid,
          decodeSequence(row.board_seq) + 1n)
        : undefined;
      const blockedItemEvent =
        blockedItemEnvelope?.event.case === "board" &&
          blockedItemEnvelope.event.value.event.case === "workItemUpdated"
          ? blockedItemEnvelope.event.value.event.value
          : undefined;
      const historicalConversation = lgcConversationAt(ctx, 
        row.space_uid,
        conversationSequence);
      const historicalDispatch = historicalConversation.dispatches.find(
        (candidate) => candidate.dispatch.dispatchUid === row.dispatch_uid)?.dispatch;
      const responseCreation = clone(DispatchSchema, dispatch);
      if (responseCreation.status === DispatchStatus.BLOCKED) {
        responseCreation.status = DispatchStatus.RUNNING;
        responseCreation.askUid = undefined;
      }
      const historicalTurns = new Map(
        historicalConversation.turns.map((candidate) => [
          candidate.view.turn!.turnUid,
          candidate.view.turn!,
        ]));
      if (
        historicalDispatch === undefined ||
        !equals(DispatchSchema, responseCreation, historicalDispatch) ||
        historicalWorkItem === undefined ||
        !equals(WorkItemSchema, historicalWorkItem, item) ||
        created?.dispatch === undefined ||
        !equals(DispatchSchema, created.dispatch, historicalDispatch) ||
        ledgerEnvelope.participantUid !== item.executionParticipantUid ||
        inputTurn === undefined ||
        !equals(
          TurnSchema,
          inputTurn,
          historicalTurns.get(inputTurn.turnUid)!) ||
        inputTurn.turnUid !== dispatch.inputTurnUid ||
        inputTurn.dispatchUid !== dispatch.dispatchUid ||
        inputTurn.spaceUid !== dispatch.spaceUid ||
        inputTurn.threadUid !== dispatch.threadUid ||
        inputTurn.participantUid !== item.executionParticipantUid ||
        inputTurn.rootTurnUid !== inputTurn.turnUid ||
        inputTurn.replyToTurnUid !== undefined ||
        inputTurn.status !== TurnStatus.COMPLETED ||
        inputTurn.createdAt === undefined ||
        inputTurn.completedAt === undefined ||
        !equals(TimestampSchema, inputTurn.createdAt, boundAt) ||
        !equals(TimestampSchema, inputTurn.completedAt, boundAt) ||
        inputTurn.parts.length !== request.parts.length ||
        inputTurn.parts.some((part, index) =>
          !equals(ContentPartSchema, part, request.parts[index]!)
        ) ||
        created!.targetTurns.length !== item.targetParticipantUids.length ||
        created!.targetTurns.some((turn, index) =>
          !equals(TurnSchema, turn, historicalTurns.get(turn.turnUid)!) ||
          turn.participantUid !== item.targetParticipantUids[index] ||
          turn.turnUid !== dispatch.targets[index]?.turnUid ||
          turn.dispatchUid !== dispatch.dispatchUid ||
          turn.spaceUid !== dispatch.spaceUid ||
          turn.threadUid !== dispatch.threadUid ||
          turn.rootTurnUid !== inputTurn.turnUid ||
          turn.replyToTurnUid !== inputTurn.turnUid ||
          turn.status !== TurnStatus.QUEUED ||
          turn.createdAt === undefined ||
          !equals(TimestampSchema, turn.createdAt, boundAt)
        ) ||
        historicalAttempt === undefined ||
        historicalAttempt.state !== (admittedBlocked
          ? WorkAttemptState.BLOCKED
          : WorkAttemptState.DISPATCHED) ||
        historicalAttempt.dispatchUid !== row.dispatch_uid ||
        historicalAttempt.workAttemptUid !== row.work_attempt_uid ||
        historicalAttempt.workItemUid !== row.work_item_uid ||
        historicalAttempt.spaceUid !== row.space_uid ||
        historicalAttempt.updatedAt === undefined ||
        !equals(TimestampSchema, historicalAttempt.updatedAt, boundAt) ||
        updated?.actor === undefined ||
        (
          admittedBlocked
            ? !updated.actor.hostSystem ||
              updated.actor.principalUid !== undefined ||
              updated.actor.participantUid !== undefined ||
              boardEnvelope.participantUid !== undefined
            : updated.actor.hostSystem ||
              updated.actor.principalUid === undefined ||
              updated.actor.participantUid === undefined ||
              boardEnvelope.participantUid !== updated.actor.participantUid
        ) ||
        (
          admittedBlocked &&
          (
            blockedItemEvent?.workItem?.workItemUid !== row.work_item_uid ||
            blockedItemEvent.workItem.state !== WorkItemState.BLOCKED ||
            blockedItemEvent.workItem.lastAttemptUid !==
              row.work_attempt_uid ||
            blockedItemEvent.actor?.hostSystem !== true ||
            blockedItemEvent.actor.principalUid !== undefined ||
            blockedItemEvent.actor.participantUid !== undefined ||
            blockedItemEnvelope?.participantUid !== undefined ||
            !equals(
              TimestampSchema,
              requireMessage(
                blockedItemEnvelope?.emittedAt,
                "blocked Work binding item emitted_at"),
              boundAt)
          )
        ) ||
        !equals(TimestampSchema, ledgerEnvelope.emittedAt!, boundAt) ||
        !equals(TimestampSchema, boardEnvelope.emittedAt!, boundAt)
      ) {
        throw new DurableLedgerInvariantError(
          "Work Dispatch cross-ledger evidence is invalid");
      }
    }
    const bindingByDispatchUid = new Map(
      bindingRows.map((row) => [row.dispatch_uid, row] as const));
    const stateFloorRows = ctx.database.query(
      `SELECT work_attempt_uid, work_item_uid, space_uid, dispatch_uid,
              conversation_floor_seq, dispatch_status, work_attempt_state,
              work_item_state, row_sha256
       FROM work_dispatch_state_floors ORDER BY work_attempt_uid`).all() as Array<WorkDispatchStateFloorRow & {
      readonly work_attempt_uid: string;
    }>;
    if (stateFloorRows.length !== bindingRows.length) {
      throw new DurableLedgerInvariantError(
        "Work Dispatch state floors do not cover every binding");
    }
    const stateFloorByAttemptUid = new Map(
      stateFloorRows.map((row) => [row.work_attempt_uid, row] as const));
    for (const row of stateFloorRows) {
      const binding = bindingByDispatchUid.get(row.dispatch_uid);
      const floorEnvelope = readLedgerEnvelopeAt(ctx.database, 
        row.space_uid,
        decodeSequence(row.conversation_floor_seq));
      const expectedRowSha256 = workDispatchStateFloorRowSha256({
        workAttemptUid: row.work_attempt_uid,
        workItemUid: row.work_item_uid,
        spaceUid: row.space_uid,
        dispatchUid: row.dispatch_uid,
        conversationFloorSeq: row.conversation_floor_seq,
        dispatchStatus: row.dispatch_status as DispatchStatus,
        workAttemptState: row.work_attempt_state as WorkAttemptState,
        workItemState: row.work_item_state as WorkItemState,
      });
      const floorStateValid =
        row.dispatch_status === DispatchStatus.RUNNING
          ? row.work_attempt_state === WorkAttemptState.DISPATCHED &&
            row.work_item_state === WorkItemState.RUNNING
          : row.dispatch_status === DispatchStatus.BLOCKED
          ? row.work_attempt_state === WorkAttemptState.BLOCKED &&
            row.work_item_state === WorkItemState.BLOCKED
          : row.dispatch_status === DispatchStatus.COMPLETED
          ? row.work_attempt_state === WorkAttemptState.SUCCEEDED &&
            row.work_item_state === WorkItemState.COMPLETED
          : (
            row.dispatch_status === DispatchStatus.FAILED ||
            row.dispatch_status === DispatchStatus.PARTIAL
          )
          ? (
            row.work_attempt_state === WorkAttemptState.FAILED ||
            row.work_attempt_state === WorkAttemptState.CANCELLED
          ) && row.work_item_state === WorkItemState.ACTIVE
          : false;
      if (
        binding === undefined ||
        binding.work_attempt_uid !== row.work_attempt_uid ||
        binding.work_item_uid !== row.work_item_uid ||
        binding.space_uid !== row.space_uid ||
        floorEnvelope.stream?.scopeUid !== row.space_uid ||
        floorEnvelope.stream.kind !== StreamKind.SPACE_LEDGER ||
        !floorStateValid ||
        (
          bytesEqual(
            row.conversation_floor_seq,
            binding.conversation_seq) &&
          (
            row.dispatch_status !== DispatchStatus.RUNNING ||
            row.work_attempt_state !== WorkAttemptState.DISPATCHED ||
            row.work_item_state !== WorkItemState.RUNNING
          )
        ) ||
        !bytesEqual(row.row_sha256, expectedRowSha256)
      ) {
        throw new DurableLedgerInvariantError(
          "stored Work Dispatch state floor is invalid");
      }
    }

    const stateTransitionRows = ctx.database.query(
      `SELECT work_attempt_uid, ordinal, work_item_uid, space_uid,
              dispatch_uid, ask_uid, from_dispatch_status,
              to_dispatch_status, override_allowance_set_sha256,
              from_attempt_state, to_attempt_state,
              from_item_state, to_item_state, conversation_seq,
              conversation_envelope_sha256, ask_evidence_seq,
              ask_evidence_envelope_sha256, attempt_board_seq,
              item_board_seq, work_attempt, work_attempt_sha256,
              work_item, work_item_sha256, projected_at, row_sha256
       FROM work_dispatch_state_transitions
       ORDER BY work_attempt_uid, ordinal`).all() as Array<WorkDispatchStateTransitionRow & {
      readonly work_attempt_uid: string;
    }>;
    const transitionConversationSequencesByAttemptUid =
      new Map<string, bigint[]>();
    let priorTransition:
      | (WorkDispatchStateTransitionRow & {
        readonly work_attempt_uid: string;
      })
      | undefined;
    for (const row of stateTransitionRows) {
      const binding = bindingByDispatchUid.get(row.dispatch_uid);
      const floor = stateFloorByAttemptUid.get(row.work_attempt_uid);
      const conversationSequence = decodeSequence(row.conversation_seq);
      const askEvidenceSequence = decodeSequence(row.ask_evidence_seq);
      const conversationEnvelope = readLedgerEnvelopeAt(ctx.database, 
        row.space_uid,
        conversationSequence);
      const askEvidenceEnvelope = readLedgerEnvelopeAt(ctx.database, 
        row.space_uid,
        askEvidenceSequence);
      const attemptEnvelope = readBoardEnvelopeAt(ctx.database, 
        row.space_uid,
        decodeSequence(row.attempt_board_seq));
      const itemEnvelope = readBoardEnvelopeAt(ctx.database, 
        row.space_uid,
        decodeSequence(row.item_board_seq));
      const attempt = decodeStoredCanonical(
        WorkAttemptSchema,
        row.work_attempt,
        "stored Work Dispatch state WorkAttempt snapshot is invalid");
      const item = decodeStoredCanonical(
        WorkItemSchema,
        row.work_item,
        "stored Work Dispatch state WorkItem snapshot is invalid");
      const projectedAt = decodeStoredCanonical(
        TimestampSchema,
        row.projected_at,
        "stored Work Dispatch state projected_at is invalid");
      const stateSnapshot =
        conversationEnvelope.event.case === "ledger" &&
          conversationEnvelope.event.value.event.case ===
            "dispatchStatusChanged"
          ? conversationEnvelope.event.value.event.value
          : undefined;
      const blocking = row.to_dispatch_status === DispatchStatus.BLOCKED;
      const askRaised =
        askEvidenceEnvelope.event.case === "ledger" &&
          askEvidenceEnvelope.event.value.event.case === "askRaised"
          ? askEvidenceEnvelope.event.value.event.value
          : undefined;
      const askResolved =
        askEvidenceEnvelope.event.case === "ledger" &&
          askEvidenceEnvelope.event.value.event.case === "askResolved"
          ? askEvidenceEnvelope.event.value.event.value
          : undefined;
      const answer = askResolved?.resolution?.outcome.case === "answer"
        ? askResolved.resolution.outcome.value
        : undefined;
      const attemptEvent =
        attemptEnvelope.event.case === "board" &&
          attemptEnvelope.event.value.event.case === "workAttemptUpdated"
          ? attemptEnvelope.event.value.event.value
          : undefined;
      const itemEvent =
        itemEnvelope.event.case === "board" &&
          itemEnvelope.event.value.event.case === "workItemUpdated"
          ? itemEnvelope.event.value.event.value
          : undefined;
      const expectedRowSha256 = workDispatchStateTransitionRowSha256({
        workAttemptUid: row.work_attempt_uid,
        ordinal: row.ordinal,
        workItemUid: row.work_item_uid,
        spaceUid: row.space_uid,
        dispatchUid: row.dispatch_uid,
        askUid: row.ask_uid,
        ...(row.override_allowance_set_sha256 === null
          ? {}
          : {
            overrideAllowanceSetSha256:
              row.override_allowance_set_sha256,
          }),
        fromDispatchStatus: row.from_dispatch_status as DispatchStatus,
        toDispatchStatus: row.to_dispatch_status as DispatchStatus,
        fromAttemptState: row.from_attempt_state as WorkAttemptState,
        toAttemptState: row.to_attempt_state as WorkAttemptState,
        fromItemState: row.from_item_state as WorkItemState,
        toItemState: row.to_item_state as WorkItemState,
        conversationSeq: row.conversation_seq,
        conversationEnvelopeSha256: row.conversation_envelope_sha256,
        askEvidenceSeq: row.ask_evidence_seq,
        askEvidenceEnvelopeSha256: row.ask_evidence_envelope_sha256,
        attemptBoardSeq: row.attempt_board_seq,
        itemBoardSeq: row.item_board_seq,
        workAttemptSha256: row.work_attempt_sha256,
        workItemSha256: row.work_item_sha256,
        projectedAt: row.projected_at,
      });
      const sameAttemptAsPrior =
        priorTransition?.work_attempt_uid === row.work_attempt_uid;
      const expectedOrdinal = sameAttemptAsPrior
        ? priorTransition!.ordinal + 1
        : 1;
      const expectedFromDispatch = blocking
        ? DispatchStatus.RUNNING
        : DispatchStatus.BLOCKED;
      const expectedFromAttempt = blocking
        ? WorkAttemptState.DISPATCHED
        : WorkAttemptState.BLOCKED;
      const expectedToAttempt = blocking
        ? WorkAttemptState.BLOCKED
        : WorkAttemptState.DISPATCHED;
      const expectedFromItem = blocking
        ? WorkItemState.RUNNING
        : WorkItemState.BLOCKED;
      const expectedToItem = blocking
        ? WorkItemState.BLOCKED
        : WorkItemState.RUNNING;
      if (
        binding === undefined ||
        floor === undefined ||
        binding.work_attempt_uid !== row.work_attempt_uid ||
        binding.work_item_uid !== row.work_item_uid ||
        binding.space_uid !== row.space_uid ||
        row.ordinal !== expectedOrdinal ||
        (
          sameAttemptAsPrior &&
          (
            priorTransition!.to_dispatch_status !==
              row.from_dispatch_status ||
            priorTransition!.to_attempt_state !== row.from_attempt_state ||
            priorTransition!.to_item_state !== row.from_item_state
          )
        ) ||
        row.from_dispatch_status !== expectedFromDispatch ||
        row.from_attempt_state !== expectedFromAttempt ||
        row.to_attempt_state !== expectedToAttempt ||
        row.from_item_state !== expectedFromItem ||
        row.to_item_state !== expectedToItem ||
        (
          blocking
            ? row.override_allowance_set_sha256 !== null
            : row.override_allowance_set_sha256 === null ||
              ctx.database.query(
                  `SELECT 1 FROM budget_dispatch_overrides
                   WHERE ask_uid = ? AND dispatch_uid = ?
                     AND allowance_set_sha256 = ? LIMIT 1`).get(
                  row.ask_uid,
                  row.dispatch_uid,
                  row.override_allowance_set_sha256) === null
        ) ||
        stateSnapshot?.dispatchUid !== row.dispatch_uid ||
        stateSnapshot.status !== row.to_dispatch_status ||
        stateSnapshot.askUid !== (blocking ? row.ask_uid : undefined) ||
        attempt.workAttemptUid !== row.work_attempt_uid ||
        attempt.workItemUid !== row.work_item_uid ||
        attempt.spaceUid !== row.space_uid ||
        attempt.dispatchUid !== row.dispatch_uid ||
        attempt.state !== row.to_attempt_state ||
        item.workItemUid !== row.work_item_uid ||
        item.spaceUid !== row.space_uid ||
        item.lastAttemptUid !== row.work_attempt_uid ||
        item.state !== row.to_item_state ||
        attempt.updatedAt === undefined ||
        item.updatedAt === undefined ||
        !equals(TimestampSchema, attempt.updatedAt, projectedAt) ||
        !equals(TimestampSchema, item.updatedAt, projectedAt) ||
        !bytesEqual(row.work_attempt_sha256, sha256(row.work_attempt)) ||
        !bytesEqual(row.work_item_sha256, sha256(row.work_item)) ||
        !bytesEqual(row.row_sha256, expectedRowSha256) ||
        !bytesEqual(
          row.conversation_envelope_sha256,
          sha256(canonicalProtoBytes(
            EventEnvelopeSchema,
            conversationEnvelope))) ||
        !bytesEqual(
          row.ask_evidence_envelope_sha256,
          sha256(canonicalProtoBytes(
            EventEnvelopeSchema,
            askEvidenceEnvelope))) ||
        decodeSequence(row.item_board_seq) !==
          decodeSequence(row.attempt_board_seq) + 1n ||
        attemptEvent?.workAttempt === undefined ||
        !equals(WorkAttemptSchema, attemptEvent.workAttempt, attempt) ||
        attemptEvent.actor?.hostSystem !== true ||
        attemptEnvelope.participantUid !== undefined ||
        itemEvent?.workItem === undefined ||
        !equals(WorkItemSchema, itemEvent.workItem, item) ||
        itemEvent.actor?.hostSystem !== true ||
        itemEnvelope.participantUid !== undefined ||
        !equals(TimestampSchema, conversationEnvelope.emittedAt!, projectedAt) ||
        !equals(TimestampSchema, attemptEnvelope.emittedAt!, projectedAt) ||
        !equals(TimestampSchema, itemEnvelope.emittedAt!, projectedAt) ||
        (
          blocking
            ? askRaised?.ask?.askUid !== row.ask_uid ||
              askRaised.ask.dispatchUid !== row.dispatch_uid
            : askResolved?.askUid !== row.ask_uid ||
              askResolved.state !== AskState.ANSWERED ||
              answer?.selectedOptionKey === undefined ||
              answer.selectedOptionKey === "deny" ||
              answer.committedMode !== AnswerCommitMode.FORK_RESUME ||
              answer.detail.case !== "budget" ||
              answer.detail.value.dispatchUid !== row.dispatch_uid ||
              askEvidenceSequence + 1n !== conversationSequence
        )
      ) {
        throw new DurableLedgerInvariantError(
          "Work Dispatch state transition cross-ledger evidence is invalid");
      }
      const sequences =
        transitionConversationSequencesByAttemptUid.get(
          row.work_attempt_uid) ?? [];
      sequences.push(conversationSequence);
      transitionConversationSequencesByAttemptUid.set(
        row.work_attempt_uid,
        sequences);
      priorTransition = row;
    }
    for (const binding of bindingRows) {
      const floor = stateFloorByAttemptUid.get(binding.work_attempt_uid)!;
      const floorSequence = decodeSequence(floor.conversation_floor_seq);
      const expectedSequences = ctx.database.query(
        `SELECT envelope FROM space_ledger
         WHERE space_uid = ? AND seq > ? ORDER BY seq`).all(binding.space_uid, floor.conversation_floor_seq)
        .flatMap((candidate) => {
          const envelope = decodeStoredCanonical(
            EventEnvelopeSchema,
            (candidate as { envelope: SQLiteBlob }).envelope,
            "stored Work Dispatch state coverage envelope is invalid");
          if (
            envelope.event.case !== "ledger" ||
            envelope.event.value.event.case !== "dispatchStatusChanged" ||
            envelope.event.value.event.value.dispatchUid !==
              binding.dispatch_uid ||
            (
              envelope.event.value.event.value.status !==
                DispatchStatus.BLOCKED &&
              envelope.event.value.event.value.status !==
                DispatchStatus.RUNNING
            )
          ) {
            return [];
          }
          return [envelope.seq];
        });
      const actualSequences = (
        transitionConversationSequencesByAttemptUid.get(
          binding.work_attempt_uid) ?? []
      ).filter((sequence) => sequence > floorSequence);
      if (
        expectedSequences.length !== actualSequences.length ||
        expectedSequences.some(
          (sequence, index) => sequence !== actualSequences[index])
      ) {
        throw new DurableLedgerInvariantError(
          "Work Dispatch state transition coverage is incomplete");
      }
      const dispatch = readRequired(ctx.database, 
        "dispatches",
        "dispatch_uid",
        binding.dispatch_uid,
        DispatchSchema);
      const attempt = attempts.get(binding.work_attempt_uid)!;
      const item = latestItems.get(binding.work_item_uid)!;
      if (
        !terminalDispatch(dispatch.status) &&
        (
          dispatch.status === DispatchStatus.BLOCKED
            ? attempt.state !== WorkAttemptState.BLOCKED ||
              item.state !== WorkItemState.BLOCKED
            : dispatch.status === DispatchStatus.RUNNING
            ? attempt.state !== WorkAttemptState.DISPATCHED ||
              item.state !== WorkItemState.RUNNING
            : true
        )
      ) {
        throw new DurableLedgerInvariantError(
          "Work Dispatch current state differs from its active owner");
      }
    }
    const cancellationRows = ctx.database.query(
      `SELECT dispatch_uid, space_uid, actor_principal_uid,
              actor_participant_uid, accepted_at, target_set_sha256, row_sha256
       FROM work_dispatch_cancellation_intents ORDER BY dispatch_uid`).all() as Array<WorkDispatchCancellationIntentRow & {
      readonly dispatch_uid: string;
    }>;
    const cancellationByDispatchUid = new Map(
      cancellationRows.map((row) => [row.dispatch_uid, row] as const));
    for (const row of cancellationRows) {
      const binding = bindingByDispatchUid.get(row.dispatch_uid);
      const dispatch = readRequired(ctx.database, 
        "dispatches",
        "dispatch_uid",
        row.dispatch_uid,
        DispatchSchema);
      const actor = lgcParticipantInSpace(ctx, 
        row.space_uid,
        row.actor_participant_uid);
      decodeStoredCanonical(
        TimestampSchema,
        row.accepted_at,
        "stored Work Dispatch cancellation accepted_at is invalid");
      const expectedRowSha256 =
        workDispatchCancellationIntentRowSha256({
          dispatchUid: row.dispatch_uid,
          workAttemptUid: binding?.work_attempt_uid ?? "",
          spaceUid: row.space_uid,
          actorPrincipalUid: row.actor_principal_uid,
          actorParticipantUid: row.actor_participant_uid,
          acceptedAt: row.accepted_at,
          targetSetSha256: row.target_set_sha256,
        });
      if (
        binding === undefined ||
        binding.space_uid !== row.space_uid ||
        dispatch.spaceUid !== row.space_uid ||
        actor?.principalUid !== row.actor_principal_uid ||
        !bytesEqual(
          row.target_set_sha256,
          workDispatchCancellationTargetSetSha256(dispatch)) ||
        !bytesEqual(row.row_sha256, expectedRowSha256)
      ) {
        throw new DurableLedgerInvariantError(
          "stored Work Dispatch cancellation intent is invalid");
      }
    }

    const terminalRows = ctx.database.query(
      `SELECT work_attempt_uid, work_item_uid, space_uid, dispatch_uid,
              outcome, conversation_seq, conversation_envelope_sha256,
              attempt_board_seq, item_board_seq,
              cancellation_intent_sha256,
              work_attempt, work_attempt_sha256,
              work_item, work_item_sha256, projected_at, row_sha256
       FROM work_dispatch_terminal_bindings ORDER BY work_attempt_uid`).all() as Array<WorkDispatchTerminalBindingRow & {
      readonly work_attempt_uid: string;
    }>;
    const terminalDispatchBindings = bindingRows.filter((binding) =>
      terminalDispatch(
        readRequired(ctx.database, 
          "dispatches",
          "dispatch_uid",
          binding.dispatch_uid,
          DispatchSchema).status)
    );
    if (terminalRows.length !== terminalDispatchBindings.length) {
      throw new DurableLedgerInvariantError(
        "Work Dispatch terminal bindings do not cover terminal Dispatches");
    }
    for (const row of terminalRows) {
      const binding = bindingByDispatchUid.get(row.dispatch_uid);
      const cancellation = cancellationByDispatchUid.get(row.dispatch_uid);
      const dispatch = readRequired(ctx.database, 
        "dispatches",
        "dispatch_uid",
        row.dispatch_uid,
        DispatchSchema);
      const attempt = decodeStoredCanonical(
        WorkAttemptSchema,
        row.work_attempt,
        "stored terminal WorkAttempt snapshot is invalid");
      const item = decodeStoredCanonical(
        WorkItemSchema,
        row.work_item,
        "stored terminal WorkItem snapshot is invalid");
      validateStoredFoundationWorkAttempt(attempt);
      validateStoredFoundationWorkItem(item);
      const projectedAt = decodeStoredCanonical(
        TimestampSchema,
        row.projected_at,
        "stored Work Dispatch projected_at is invalid");
      const conversationEnvelope = readLedgerEnvelopeAt(ctx.database, 
        row.space_uid,
        decodeSequence(row.conversation_seq));
      const terminalSnapshot = conversationEnvelope.event.case === "ledger"
        ? terminalDispatchSnapshot(conversationEnvelope.event.value)
        : undefined;
      const attemptEnvelope = readBoardEnvelopeAt(ctx.database, 
        row.space_uid,
        decodeSequence(row.attempt_board_seq));
      const itemEnvelope = readBoardEnvelopeAt(ctx.database, 
        row.space_uid,
        decodeSequence(row.item_board_seq));
      const attemptEvent = attemptEnvelope.event.case === "board" &&
          attemptEnvelope.event.value.event.case === "workAttemptUpdated"
        ? attemptEnvelope.event.value.event.value
        : undefined;
      const itemEvent = itemEnvelope.event.case === "board" &&
          itemEnvelope.event.value.event.case === "workItemUpdated"
        ? itemEnvelope.event.value.event.value
        : undefined;
      const expectedOutcome = dispatch.status === DispatchStatus.COMPLETED
        ? item.verification === undefined
          ? WorkAttemptState.SUCCEEDED
          : WorkAttemptState.VERIFYING
        : cancellation === undefined
        ? WorkAttemptState.FAILED
        : WorkAttemptState.CANCELLED;
      const expectedRowSha256 = workDispatchTerminalBindingRowSha256({
        workAttemptUid: row.work_attempt_uid,
        workItemUid: row.work_item_uid,
        spaceUid: row.space_uid,
        dispatchUid: row.dispatch_uid,
        outcome: row.outcome as WorkAttemptState,
        conversationSeq: row.conversation_seq,
        conversationEnvelopeSha256: row.conversation_envelope_sha256,
        attemptBoardSeq: row.attempt_board_seq,
        itemBoardSeq: row.item_board_seq,
        ...(row.cancellation_intent_sha256 === null
          ? {}
          : {
            cancellationIntentSha256: row.cancellation_intent_sha256,
          }),
        workAttemptSha256: row.work_attempt_sha256,
        workItemSha256: row.work_item_sha256,
        projectedAt: row.projected_at,
      });
      if (
        binding === undefined ||
        binding.work_attempt_uid !== row.work_attempt_uid ||
        binding.work_item_uid !== row.work_item_uid ||
        binding.space_uid !== row.space_uid ||
        row.outcome !== expectedOutcome ||
        attempt.workAttemptUid !== row.work_attempt_uid ||
        attempt.workItemUid !== row.work_item_uid ||
        attempt.spaceUid !== row.space_uid ||
        attempt.dispatchUid !== row.dispatch_uid ||
        attempt.state !== expectedOutcome ||
        attempt.updatedAt === undefined ||
        !equals(TimestampSchema, attempt.updatedAt, projectedAt) ||
        (
          expectedOutcome === WorkAttemptState.VERIFYING
            ? attempt.terminalAt !== undefined
            : attempt.terminalAt === undefined ||
              !equals(TimestampSchema, attempt.terminalAt, projectedAt)
        ) ||
        item.workItemUid !== row.work_item_uid ||
        item.spaceUid !== row.space_uid ||
        item.lastAttemptUid !== row.work_attempt_uid ||
        item.state !== (expectedOutcome === WorkAttemptState.VERIFYING
          ? WorkItemState.RUNNING
          : expectedOutcome === WorkAttemptState.SUCCEEDED
          ? WorkItemState.COMPLETED
          : WorkItemState.ACTIVE) ||
        item.updatedAt === undefined ||
        !equals(TimestampSchema, item.updatedAt, projectedAt) ||
        !bytesEqual(row.work_attempt_sha256, sha256(row.work_attempt)) ||
        !bytesEqual(row.work_item_sha256, sha256(row.work_item)) ||
        !bytesEqual(row.row_sha256, expectedRowSha256) ||
        !bytesEqual(
          row.conversation_envelope_sha256,
          sha256(canonicalProtoBytes(
            EventEnvelopeSchema,
            conversationEnvelope))) ||
        terminalSnapshot?.dispatchUid !== row.dispatch_uid ||
        terminalSnapshot.status !== dispatch.status ||
        terminalSnapshot.completedAt === undefined ||
        !equals(TimestampSchema, terminalSnapshot.completedAt, projectedAt) ||
        dispatch.completedAt === undefined ||
        !equals(TimestampSchema, dispatch.completedAt, projectedAt) ||
        decodeSequence(row.item_board_seq) !==
          decodeSequence(row.attempt_board_seq) + 1n ||
        attemptEvent?.workAttempt === undefined ||
        !equals(WorkAttemptSchema, attemptEvent.workAttempt, attempt) ||
        attemptEvent.actor?.hostSystem !== true ||
        attemptEnvelope.participantUid !== undefined ||
        itemEvent?.workItem === undefined ||
        !equals(WorkItemSchema, itemEvent.workItem, item) ||
        itemEvent.actor?.hostSystem !== true ||
        itemEnvelope.participantUid !== undefined ||
        !equals(TimestampSchema, attemptEnvelope.emittedAt!, projectedAt) ||
        !equals(TimestampSchema, itemEnvelope.emittedAt!, projectedAt) ||
        (
          expectedOutcome === WorkAttemptState.CANCELLED
            ? cancellation === undefined ||
              row.cancellation_intent_sha256 === null ||
              !bytesEqual(
                row.cancellation_intent_sha256,
                cancellation.row_sha256) ||
              attempt.cancelReason !== WorkCancelReason.DISPATCH_CANCELLED
            : row.cancellation_intent_sha256 !== null ||
              attempt.cancelReason !== undefined
        )
      ) {
        throw new DurableLedgerInvariantError(
          "Work Dispatch terminal cross-ledger evidence is invalid");
      }
    }
  }
