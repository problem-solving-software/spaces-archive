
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
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  createHash,
} from "node:crypto";
import type {
  RegenerateTurnResponse,
  TurnView,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  TurnViewSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";

import {
  AnnotationSchema,
  DispatchStatusChangedSchema,
  DispatchTargetSchema,
  DispatchSchema,
  SpaceLedgerEventSchema,
  TurnSchema,
  TurnStatus,
  TurnCancelledSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentProviderSessionPersistence,
  AgentSessionSchema,
  AgentSessionState,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  AgentTurnProviderBinding,
  AgentTurnProviderTerminalReceipt,
  BindAgentTurnProviderRequest,
  BindAgentTurnProviderResponse,
  RecordAgentTurnProviderTerminalResponse,
  RevokeExecutionLeaseRequest,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  AgentTurnProviderBindingSchema,
  AgentTurnProviderTerminalReceiptSchema,
  BindAgentTurnProviderRequestSchema,
  BindAgentTurnProviderResponseSchema,
  RecordAgentTurnProviderTerminalRequestSchema,
  RecordAgentTurnProviderTerminalResponseSchema,
  RevokeExecutionLeaseRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  verifyProviderTerminalEvidence,
  type VerifiedProviderTerminalEvidence,
} from "./provider-terminal-evidence.ts";

import {
  ProviderTerminalReceiptRow,
  aggregateDispatchStatus,
  bytesEqual,
  compareAnnotationOrder,
  compareTimestamps,
  decodeStoredCanonical,
  normalizeSQLiteError,
  requireUID,
  terminalDispatch,
  timestamp,
  validateAgentTurnLeaseShape,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readOptional,
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import {
  updateEntity,
  executionLeaseRow,
  agentTurnExecutionRow,
  isPreconsumeBudgetReplacement,
} from "./durable-space-ledger-validators.ts";

import {
  appendInsideTransaction,
  releaseBudgetReservationsForTurnInsideTransaction,
  validateDispatchAggregates,
} from "./durable-ledger-ops.ts";
import {
  ledgerFindAgentTurnProviderBinding,
  ledgerFindTurnSpaceUid,
  ledgerRegenerateTurnIdempotencyResult,
  ledgerStoredRegenerateTurnResult,
} from "./durable-ledger-api.ts";

import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  DurableAgentTurnExecution,
  DurableIdempotencyKey,
} from "./durable-space-ledger.ts";

import {
  lgcAdvanceAttentionSequenceInsideTransaction,
} from "./dlctx-group10.ts";
import {
  lgcFindSpace,
  lgcParticipantInSpace,
} from "./dlctx-group9.ts";
import {
  lgcFindExecutionLease,
} from "./dlctx-lease.ts";
import {
  lgcFindAgentSessionProviderBinding,
  type lgcCtx,
} from "./dlctx-misc.ts";

export function lgcRegenerateTurnIdempotencyResult(
  ctx: lgcCtx,
  idempotency: DurableIdempotencyKey,
): RegenerateTurnResponse | undefined {
    return ledgerRegenerateTurnIdempotencyResult(ctx.database, idempotency);
  }

export function lgcStoredRegenerateTurnResult(
  ctx: lgcCtx,
  idempotency: DurableIdempotencyKey,
): RegenerateTurnResponse | undefined {
    return ledgerStoredRegenerateTurnResult(ctx.database, idempotency);
  }

export function lgcBindAgentTurnProvider(
  ctx: lgcCtx,
  request: BindAgentTurnProviderRequest,
): BindAgentTurnProviderResponse {
    requireUID(request.executionLeaseUid, "execution_lease_uid");
    if (request.providerTurnRef.length === 0 || request.idempotencyKey.length === 0) {
      throw new DurableLedgerInvariantError(
        "Agent Turn provider binding requires a ref and idempotency key");
    }
    const requestBytes = canonicalProtoBytes(BindAgentTurnProviderRequestSchema, request);
    const requestSha256 = createHash("sha256").update(requestBytes).digest();
    const boundAt = timestamp(ctx.clock());
    const transaction = ctx.database.transaction(() => {
      const leaseRow = executionLeaseRow(ctx.database, request.executionLeaseUid);
      const lease = fromBinary(ExecutionLeaseSchema, leaseRow.message);
      validateAgentTurnLeaseShape(lease);
      const execution = agentTurnExecutionRow(ctx.database, lease.turnUid!);
      const existing = ctx.database.query(
        "SELECT request FROM agent_turn_provider_bindings WHERE turn_uid = ?").get(lease.turnUid!) as { request: SQLiteBlob } | null;
      if (existing !== null) {
        if (!bytesEqual(existing.request, requestBytes)) {
          throw new DurableLedgerInvariantError("Agent Turn provider binding conflicts");
        }
        const binding = lgcFindAgentTurnProviderBinding(ctx, lease.turnUid!);
        if (binding === undefined) {
          throw new DurableLedgerInvariantError(
            "Agent Turn provider binding disappeared");
        }
        return create(BindAgentTurnProviderResponseSchema, { binding });
      }
      if (
        leaseRow.state !== ExecutionLeaseState.CONSUMED ||
        execution.current_execution_lease_uid !== lease.executionLeaseUid
      ) {
        throw new DurableLedgerInvariantError(
          "Agent Turn provider binding requires the current consumed lease");
      }
      const session = readRequired(ctx.database, 
        "agent_sessions",
        "agent_session_uid",
        lease.agentSessionUid!,
        AgentSessionSchema);
      const turn = readRequired(ctx.database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
      const providerSessionBinding = lgcFindAgentSessionProviderBinding(ctx, 
        session.agentSessionUid)?.agentSession;
      if (
        session.state !== AgentSessionState.RUNNING ||
        session.providerSessionRef === undefined ||
        providerSessionBinding?.providerSessionRef !== session.providerSessionRef ||
        providerSessionBinding.providerSessionPersistence !==
          session.providerSessionPersistence ||
        providerSessionBinding.providerStateRef !== session.providerStateRef ||
        turn.status !== TurnStatus.RUNNING ||
        turn.dispatchUid !== lease.dispatchUid ||
        turn.participantUid !== lease.participantUid
      ) {
        throw new DurableLedgerInvariantError(
          "Agent Turn provider binding lost its running provider session");
      }
      const binding = create(AgentTurnProviderBindingSchema, {
        turnUid: lease.turnUid!,
        agentSessionUid: session.agentSessionUid,
        providerSessionRef: session.providerSessionRef,
        providerTurnRef: request.providerTurnRef,
        boundAt,
        establishingExecutionLeaseUid: lease.executionLeaseUid,
        providerSessionPersistence: session.providerSessionPersistence,
        ...(session.providerStateRef === undefined
          ? {}
          : { providerStateRef: session.providerStateRef }),
      });
      const response = create(BindAgentTurnProviderResponseSchema, { binding });
      const responseBytes = canonicalProtoBytes(BindAgentTurnProviderResponseSchema, response);
      ctx.database.query(
        `INSERT INTO agent_turn_provider_bindings(
           turn_uid, agent_session_uid, execution_lease_uid, harness_ref, provider_ref,
           provider_session_ref, provider_turn_ref, provider_session_persistence,
           provider_state_ref, idempotency_key, request_sha256, request, response, bound_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        lease.turnUid!,
        session.agentSessionUid,
        lease.executionLeaseUid,
        session.harnessRef,
        session.providerRef,
        session.providerSessionRef,
        request.providerTurnRef,
        session.providerSessionPersistence,
        session.providerStateRef ?? null,
        request.idempotencyKey,
        requestSha256,
        requestBytes,
        responseBytes,
        toBinary(TimestampSchema, boundAt, { writeUnknownFields: false }));
      return response;
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function lgcFindAgentTurnProviderBinding(
  ctx: lgcCtx,
  turnUid: string,
): AgentTurnProviderBinding | undefined {
    return ledgerFindAgentTurnProviderBinding(ctx.database, turnUid);
  }

export function lgcRecordAgentTurnProviderTerminal(
  ctx: lgcCtx,
  verifiedEvidence: VerifiedProviderTerminalEvidence,
): RecordAgentTurnProviderTerminalResponse {
    const binding = lgcFindAgentTurnProviderBinding(ctx, verifiedEvidence.binding.turnUid);
    if (binding === undefined || !equals(AgentTurnProviderBindingSchema, binding, verifiedEvidence.binding)) {
      throw new DurableLedgerInvariantError("provider terminal evidence binding is unavailable");
    }
    if (
      binding.providerSessionPersistence !== AgentProviderSessionPersistence.PERSISTENT ||
      binding.providerStateRef === undefined ||
      binding.providerStateRef.length === 0
    ) {
      throw new DurableLedgerInvariantError(
        "provider terminal evidence requires persistent provider state");
    }
    const session = readRequired(ctx.database, 
      "agent_sessions",
      "agent_session_uid",
      binding.agentSessionUid,
      AgentSessionSchema);
    if (
      session.harnessRef !== verifiedEvidence.harnessRef ||
      session.providerRef !== verifiedEvidence.providerRef ||
      session.providerSessionPersistence !== AgentProviderSessionPersistence.PERSISTENT ||
      session.providerStateRef !== binding.providerStateRef
    ) {
      throw new DurableLedgerInvariantError(
        "provider terminal evidence adapter does not own the bound AgentSession");
    }
    const verified = verifyProviderTerminalEvidence(
      verifiedEvidence.request,
      binding,
      verifiedEvidence.harnessRef,
      verifiedEvidence.providerRef,
      ctx.providerTerminalEvidenceValidators);
    const request = verified.request;
    const requestBytes = canonicalProtoBytes(RecordAgentTurnProviderTerminalRequestSchema, request);
    const requestSha256 = createHash("sha256").update(requestBytes).digest();
    const bindingBytes = canonicalProtoBytes(AgentTurnProviderBindingSchema, binding);
    const bindingSha256 = createHash("sha256").update(bindingBytes).digest();
    if (!bytesEqual(bindingSha256, request.providerTurnBindingSha256)) {
      throw new DurableLedgerInvariantError("provider terminal evidence changed its Turn binding");
    }
    const recordedAt = timestamp(ctx.clock());
    if (compareTimestamps(request.observedAt!, recordedAt) > 0) {
      throw new DurableLedgerInvariantError("provider terminal evidence observation is in the future");
    }
    const transaction = ctx.database.transaction(() => {
      const existing = ctx.database.query(
        "SELECT request FROM agent_turn_provider_terminal_receipts WHERE turn_uid = ?").get(binding.turnUid) as { request: SQLiteBlob } | null;
      if (existing !== null) {
        if (!bytesEqual(existing.request, requestBytes)) {
          throw new DurableLedgerInvariantError("provider terminal receipt conflicts");
        }
        const receipt = lgcFindAgentTurnProviderTerminalReceipt(ctx, binding.turnUid);
        if (receipt === undefined) {
          throw new DurableLedgerInvariantError("provider terminal receipt disappeared");
        }
        return create(RecordAgentTurnProviderTerminalResponseSchema, { receipt });
      }
      const predecessorRow = executionLeaseRow(ctx.database, request.predecessorExecutionLeaseUid);
      const predecessor = decodeStoredCanonical(
        ExecutionLeaseSchema,
        predecessorRow.message,
        "provider terminal predecessor lease is invalid");
      const turn = readRequired(ctx.database, "turns", "turn_uid", binding.turnUid, TurnSchema);
      if (
        predecessor.turnUid !== binding.turnUid ||
        predecessor.agentSessionUid !== binding.agentSessionUid ||
        (predecessorRow.state !== ExecutionLeaseState.CONSUMED &&
          predecessorRow.state !== ExecutionLeaseState.REVOKED) ||
        turn.status !== TurnStatus.RUNNING
      ) {
        throw new DurableLedgerInvariantError(
          "provider terminal receipt requires a live or revoked running predecessor");
      }
      const receipt = create(AgentTurnProviderTerminalReceiptSchema, {
        binding,
        providerTurnBindingSha256: bindingSha256,
        harnessRef: verified.harnessRef,
        providerRef: verified.providerRef,
        terminalSource: request.terminalSource,
        outcome: request.outcome,
        sessionDisposition: request.sessionDisposition,
        validatorRef: request.validatorRef,
        evidenceSchemaSha256: request.evidenceSchemaSha256,
        evidenceSha256: request.evidenceSha256,
        evidence: request.evidence,
        observedAt: request.observedAt,
        recordedAt,
        predecessorExecutionLeaseUid: request.predecessorExecutionLeaseUid,
      });
      const receiptBytes = canonicalProtoBytes(AgentTurnProviderTerminalReceiptSchema, receipt);
      const receiptSha256 = createHash("sha256").update(receiptBytes).digest();
      const response = create(RecordAgentTurnProviderTerminalResponseSchema, { receipt });
      const responseBytes = canonicalProtoBytes(
        RecordAgentTurnProviderTerminalResponseSchema,
        response);
      ctx.database.query(
        `INSERT INTO agent_turn_provider_terminal_receipts(
           turn_uid, agent_session_uid, predecessor_execution_lease_uid,
           harness_ref, provider_ref, provider_session_ref, provider_turn_ref,
           provider_turn_binding_sha256, terminal_source, terminal_outcome,
           session_disposition, validator_ref, evidence_schema_sha256, evidence_sha256,
           evidence, observed_at, recorded_at, idempotency_key, request_sha256,
           request, receipt_sha256, receipt, response
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        binding.turnUid,
        binding.agentSessionUid,
        request.predecessorExecutionLeaseUid,
        verified.harnessRef,
        verified.providerRef,
        binding.providerSessionRef,
        binding.providerTurnRef,
        bindingSha256,
        request.terminalSource,
        request.outcome,
        request.sessionDisposition,
        request.validatorRef,
        request.evidenceSchemaSha256,
        request.evidenceSha256,
        request.evidence,
        toBinary(TimestampSchema, request.observedAt!, { writeUnknownFields: false }),
        toBinary(TimestampSchema, recordedAt, { writeUnknownFields: false }),
        request.idempotencyKey,
        requestSha256,
        requestBytes,
        receiptSha256,
        receiptBytes,
        responseBytes);
      return response;
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function lgcFindAgentTurnProviderTerminalReceipt(
  ctx: lgcCtx,
  turnUid: string,
): AgentTurnProviderTerminalReceipt | undefined {
    requireUID(turnUid, "turn_uid");
    const row = ctx.database.query(
      `SELECT agent_session_uid, predecessor_execution_lease_uid,
              harness_ref, provider_ref, provider_session_ref, provider_turn_ref,
              provider_turn_binding_sha256, terminal_source, terminal_outcome,
              session_disposition, validator_ref, evidence_schema_sha256, evidence_sha256,
              evidence, observed_at, recorded_at, idempotency_key, request_sha256,
              request, receipt_sha256, receipt, response
       FROM agent_turn_provider_terminal_receipts WHERE turn_uid = ?`).get(turnUid) as ProviderTerminalReceiptRow | null;
    if (row === null) return undefined;
    const binding = lgcFindAgentTurnProviderBinding(ctx, turnUid);
    if (binding === undefined) {
      throw new DurableLedgerInvariantError("provider terminal receipt lost its binding");
    }
    const session = readRequired(ctx.database, 
      "agent_sessions",
      "agent_session_uid",
      binding.agentSessionUid,
      AgentSessionSchema);
    if (
      binding.providerSessionPersistence !== AgentProviderSessionPersistence.PERSISTENT ||
      binding.providerStateRef === undefined ||
      binding.providerStateRef.length === 0 ||
      session.providerSessionPersistence !== AgentProviderSessionPersistence.PERSISTENT ||
      session.providerStateRef !== binding.providerStateRef
    ) {
      throw new DurableLedgerInvariantError(
        "stored provider terminal receipt lacks persistent provider state");
    }
    const request = decodeStoredCanonical(
      RecordAgentTurnProviderTerminalRequestSchema,
      row.request,
      "stored provider terminal request is invalid");
    const receipt = decodeStoredCanonical(
      AgentTurnProviderTerminalReceiptSchema,
      row.receipt,
      "stored provider terminal receipt is invalid");
    const response = decodeStoredCanonical(
      RecordAgentTurnProviderTerminalResponseSchema,
      row.response,
      "stored provider terminal response is invalid");
    const observedAt = decodeStoredCanonical(
      TimestampSchema,
      row.observed_at,
      "stored provider terminal observation time is invalid");
    const recordedAt = decodeStoredCanonical(
      TimestampSchema,
      row.recorded_at,
      "stored provider terminal record time is invalid");
    verifyProviderTerminalEvidence(
      request,
      binding,
      row.harness_ref,
      row.provider_ref,
      ctx.providerTerminalEvidenceValidators);
    const bindingSha256 = createHash("sha256")
      .update(canonicalProtoBytes(AgentTurnProviderBindingSchema, binding))
      .digest();
    const predecessor = decodeStoredCanonical(
      ExecutionLeaseSchema,
      executionLeaseRow(ctx.database, row.predecessor_execution_lease_uid).message,
      "stored provider terminal predecessor lease is invalid");
    if (
      receipt.binding === undefined ||
      receipt.observedAt === undefined ||
      receipt.recordedAt === undefined ||
      response.receipt === undefined ||
      !equals(AgentTurnProviderBindingSchema, receipt.binding, binding) ||
      !equals(AgentTurnProviderTerminalReceiptSchema, response.receipt, receipt) ||
      predecessor.turnUid !== turnUid ||
      predecessor.agentSessionUid !== binding.agentSessionUid ||
      row.agent_session_uid !== binding.agentSessionUid ||
      row.harness_ref !== session.harnessRef ||
      row.provider_ref !== session.providerRef ||
      row.provider_session_ref !== binding.providerSessionRef ||
      row.provider_turn_ref !== binding.providerTurnRef ||
      request.predecessorExecutionLeaseUid !== row.predecessor_execution_lease_uid ||
      request.idempotencyKey !== row.idempotency_key ||
      !bytesEqual(request.providerTurnBindingSha256, bindingSha256) ||
      !bytesEqual(row.provider_turn_binding_sha256, bindingSha256) ||
      !bytesEqual(receipt.providerTurnBindingSha256, bindingSha256) ||
      row.terminal_source !== request.terminalSource ||
      row.terminal_outcome !== request.outcome ||
      row.session_disposition !== request.sessionDisposition ||
      row.validator_ref !== request.validatorRef ||
      !bytesEqual(row.evidence_schema_sha256, request.evidenceSchemaSha256) ||
      !bytesEqual(row.evidence_sha256, request.evidenceSha256) ||
      !bytesEqual(row.evidence, request.evidence) ||
      !equals(TimestampSchema, observedAt, request.observedAt!) ||
      !equals(TimestampSchema, receipt.observedAt, observedAt) ||
      !equals(TimestampSchema, receipt.recordedAt, recordedAt) ||
      compareTimestamps(observedAt, recordedAt) > 0 ||
      !bytesEqual(row.request_sha256, createHash("sha256").update(row.request).digest()) ||
      !bytesEqual(row.receipt_sha256, createHash("sha256").update(row.receipt).digest()) ||
      receipt.predecessorExecutionLeaseUid !== row.predecessor_execution_lease_uid ||
      receipt.harnessRef !== row.harness_ref ||
      receipt.providerRef !== row.provider_ref ||
      receipt.terminalSource !== row.terminal_source ||
      receipt.outcome !== row.terminal_outcome ||
      receipt.sessionDisposition !== row.session_disposition ||
      receipt.validatorRef !== row.validator_ref ||
      !bytesEqual(receipt.evidenceSchemaSha256, row.evidence_schema_sha256) ||
      !bytesEqual(receipt.evidenceSha256, row.evidence_sha256) ||
      !bytesEqual(receipt.evidence, row.evidence)
    ) {
      throw new DurableLedgerInvariantError("stored provider terminal receipt is inconsistent");
    }
    return receipt;
  }

export function lgcFindAgentTurnProviderTerminalResponse(
  ctx: lgcCtx,
  turnUid: string,
  predecessorExecutionLeaseUid: string,
  idempotencyKey: string,
): RecordAgentTurnProviderTerminalResponse | undefined {
    requireUID(turnUid, "turn_uid");
    requireUID(predecessorExecutionLeaseUid, "predecessor_execution_lease_uid");
    if (idempotencyKey.length === 0) {
      throw new DurableLedgerInvariantError(
        "provider terminal replay requires an idempotency key");
    }
    const row = ctx.database.query(
      `SELECT predecessor_execution_lease_uid, idempotency_key, response
       FROM agent_turn_provider_terminal_receipts WHERE turn_uid = ?`).get(turnUid) as {
      predecessor_execution_lease_uid: string;
      idempotency_key: string;
      response: SQLiteBlob;
    } | null;
    if (row === null) return undefined;
    if (
      row.predecessor_execution_lease_uid !== predecessorExecutionLeaseUid ||
      row.idempotency_key !== idempotencyKey
    ) {
      throw new DurableLedgerInvariantError("provider terminal receipt replay conflicts");
    }
    const receipt = lgcFindAgentTurnProviderTerminalReceipt(ctx, turnUid);
    if (receipt === undefined) {
      throw new DurableLedgerInvariantError("provider terminal receipt disappeared");
    }
    const response = decodeStoredCanonical(
      RecordAgentTurnProviderTerminalResponseSchema,
      row.response,
      "stored provider terminal response is invalid");
    if (
      response.receipt === undefined ||
      !equals(AgentTurnProviderTerminalReceiptSchema, response.receipt, receipt)
    ) {
      throw new DurableLedgerInvariantError(
        "stored provider terminal response is inconsistent");
    }
    return response;
  }

export function lgcFindAgentTurnExecution(
  ctx: lgcCtx,
  turnUid: string,
): DurableAgentTurnExecution | undefined {
    requireUID(turnUid, "turn_uid");
    const transaction = ctx.database.transaction(() => {
      const turn = readOptional(ctx.database, "turns", "turn_uid", turnUid, TurnSchema);
      if (turn === undefined || lgcFindSpace(ctx, turn.spaceUid) === undefined) return undefined;
      if (turn.dispatchUid === undefined) return undefined;
      const dispatch = readRequired(ctx.database, 
        "dispatches",
        "dispatch_uid",
        turn.dispatchUid,
        DispatchSchema);
      const target = dispatch.targets.find((candidate) => candidate.turnUid === turn.turnUid);
      if (target === undefined) return undefined;
      if (
        target.participantUid !== turn.participantUid ||
        target.turnStatus !== turn.status ||
        dispatch.spaceUid !== turn.spaceUid ||
        dispatch.threadUid !== turn.threadUid
      ) {
        throw new DurableLedgerInvariantError(
          "agent Turn execution has inconsistent Dispatch topology");
      }
      const participant = readRequired(ctx.database, 
        "participants",
        "participant_uid",
        turn.participantUid,
        ParticipantSchema);
      if (
        participant.kind !== ParticipantKind.HOSTED_AGENT ||
        lgcParticipantInSpace(ctx, turn.spaceUid, turn.participantUid) === undefined
      ) {
        throw new DurableLedgerInvariantError(
          "agent Turn execution target is not an admitted hosted agent");
      }
      const execution = ctx.database.query(
        `SELECT current_execution_lease_uid
         FROM agent_turn_executions WHERE turn_uid = ?`).get(turnUid) as { current_execution_lease_uid: string } | null;
      if (execution === null) {
        return {
          turn: clone(TurnSchema, turn),
          dispatch: clone(DispatchSchema, dispatch),
        };
      }
      const current = lgcFindExecutionLease(ctx, execution.current_execution_lease_uid);
      if (
        current === undefined ||
        current.lease.turnUid !== turn.turnUid ||
        current.lease.dispatchUid !== dispatch.dispatchUid ||
        current.lease.participantUid !== turn.participantUid
      ) {
        throw new DurableLedgerInvariantError(
          "agent Turn execution has inconsistent current lease");
      }
      return {
        turn: clone(TurnSchema, turn),
        dispatch: clone(DispatchSchema, dispatch),
        currentExecutionLease: {
          lease: clone(ExecutionLeaseSchema, current.lease),
          state: current.state,
        },
      };
    });
    return transaction.deferred();
  }

export function lgcFindTurnView(
  ctx: lgcCtx,
  turnUid: string,
): TurnView | undefined {
    const transaction = ctx.database.transaction(() => {
      const turn = readOptional(ctx.database, "turns", "turn_uid", turnUid, TurnSchema);
      if (turn === undefined) return undefined;
      if (lgcFindSpace(ctx, turn.spaceUid) === undefined) return undefined;
      const rows = ctx.database
        .query(
          "SELECT message FROM annotations WHERE turn_uid = ? ORDER BY kind, participant_uid, reaction_key")
        .all(turnUid) as Array<{ message: SQLiteBlob }>;
      return create(TurnViewSchema, {
        turn,
        annotations: rows.map(({ message }) =>
          fromBinary(AnnotationSchema, message)
        ).sort(compareAnnotationOrder),
      });
    });
    return transaction.deferred();
  }

export function lgcFindTurnSpaceUid(
  ctx: lgcCtx,
  turnUid: string,
): string | undefined {
    return ledgerFindTurnSpaceUid(ctx.database, turnUid);
  }

export function lgcRevokeInitialIssuedAgentTurnInsideTransaction(
  ctx: lgcCtx,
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
    const execution = agentTurnExecutionRow(ctx.database, lease.turnUid!);
    const turn = readRequired(ctx.database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
    let session = readRequired(ctx.database, 
      "agent_sessions",
      "agent_session_uid",
      lease.agentSessionUid!,
      AgentSessionSchema);
    const dispatch = readRequired(ctx.database, 
      "dispatches",
      "dispatch_uid",
      lease.dispatchUid!,
      DispatchSchema);
    if (
      execution.current_execution_lease_uid !== lease.executionLeaseUid ||
      (lease.predecessorExecutionLeaseUid !== undefined &&
        !isPreconsumeBudgetReplacement(ctx.database, lease)) ||
      turn.dispatchUid !== lease.dispatchUid ||
      turn.participantUid !== lease.participantUid ||
      turn.status !== TurnStatus.QUEUED || turn.parts.length !== 0 ||
      turn.providerRef !== undefined || turn.modelRef !== undefined ||
      turn.usage !== undefined || turn.error !== undefined ||
      turn.guardrail !== undefined || turn.startedAt !== undefined ||
      turn.completedAt !== undefined || turn.durationMs !== undefined ||
      (session.state !== AgentSessionState.READY &&
        session.state !== AgentSessionState.STARTING) ||
      !dispatch.targets.some((target) =>
        target.turnUid === turn.turnUid &&
        target.participantUid === turn.participantUid &&
        target.turnStatus === turn.status
      )
    ) {
      throw new DurableLedgerInvariantError(
        "issued ExecutionLease lost its pre-consume Turn binding");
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
      ...(terminalDispatch(dispatchStatus) ? { completedAt: requestedAt } : {}),
    });
    const changed = ctx.database.query(
      `UPDATE execution_leases SET state = ?
       WHERE execution_lease_uid = ? AND state = ?`).run(state, lease.executionLeaseUid, ExecutionLeaseState.ISSUED);
    if (changed.changes !== 1) {
      throw new DurableLedgerInvariantError("issued ExecutionLease revocation CAS lost");
    }
    const requestBytes = canonicalProtoBytes(RevokeExecutionLeaseRequestSchema, request);
    const requestSha256 = createHash("sha256").update(requestBytes).digest();
    ctx.database.query(
      `INSERT INTO execution_lease_interruptions(
         execution_lease_uid, prior_state, state, reason_ref, requesting_participant_uid,
         revoke_request_sha256, revoke_request, worker_generation, force_at,
         interruption_sha256, interruption, requested_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?)`).run(
      lease.executionLeaseUid,
      ExecutionLeaseState.ISSUED,
      state,
      request.reasonRef,
      requestingParticipantUid ?? null,
      requestSha256,
      requestBytes,
      toBinary(TimestampSchema, requestedAt, { writeUnknownFields: false }));
    const envelope = appendInsideTransaction(ctx.database, ctx.askStorageLimits, ctx.boardEventMaxFrameBytes, ctx.clock, session.spaceUid, {
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "turnCancelled",
          value: create(TurnCancelledSchema, {
            turnUid: turn.turnUid,
            completedAt: requestedAt,
            dispatchStatusChanged: dispatchSnapshot,
          }),
        },
      }),
      ...(
        state === ExecutionLeaseState.EXPIRED &&
          request.reasonRef === "lease_expired" &&
          requestingParticipantUid === undefined
          ? {}
          : {
            participantUid:
              requestingParticipantUid ?? lease.participantUid,
          }
      ),
      emittedAt: at,
    });
    releaseBudgetReservationsForTurnInsideTransaction(ctx.database, 
      turn.turnUid,
      requestedAt);
    let attentionSequence: bigint | undefined;
    if (session.state === AgentSessionState.STARTING) {
      session = clone(AgentSessionSchema, session);
      session.state = AgentSessionState.DISCONNECTED;
      session.lastError = create(ErrorSchema, {
        code: ErrorCode.CANCELLED,
        message: "execution cancelled before provider readiness was confirmed",
        retryable: true,
      });
      session.updatedAt = clone(TimestampSchema, requestedAt);
      updateEntity(ctx.database, 
        "agent_sessions",
        "agent_session_uid",
        session.agentSessionUid,
        AgentSessionSchema,
        session);
      attentionSequence =
        lgcAdvanceAttentionSequenceInsideTransaction(ctx);
    }
    validateDispatchAggregates(ctx.database, session.spaceUid);
    return {
      envelope,
      spaceUid: session.spaceUid,
      ...(attentionSequence === undefined ? {} : { attentionSequence }),
    };
  }
