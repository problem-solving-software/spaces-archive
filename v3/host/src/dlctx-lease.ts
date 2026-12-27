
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

import {
  DispatchStatus,
  DispatchSchema,
  TurnSchema,
  TurnStatus,
  TurnUsageSchema,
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
  CompleteExecutionLeaseRequest,
  CompleteExecutionLeaseResponse,
  ExecutionLeaseInterruption,
  RevokeExecutionLeaseRequest,
  AcknowledgeExecutionLeaseInterruptionResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  AcknowledgeExecutionLeaseInterruptionResponseSchema,
  ExecutionLeaseInterruptionSchema,
  ExecutionInterruptionCleanupDisposition,
  RevokeExecutionLeaseRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";

import {
  UsageAttributionRevisionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  bytesEqual,
  compareTimestamps,
  decodeSequence,
  decodeStoredCanonical,
  normalizeSQLiteError,
  requireExactRecoverySuccessor,
  requireInterruptionReason,
  requireNarrowedRecoverySuccessor,
  requireUID,
  samePricingBasis,
  timestamp,
  usageAttributionMatchesExecution,
  validInterruptionGrace,
  validateAgentTurnLeaseShape,
  validateUsageAttributionForAccounting,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import {
  interruptionOwnsRetiredAgentTurnAsk,
  matchingRetiredAgentTurnAskUidForInterruption,
  executionLeaseRow,
  agentTurnExecutionRow,
  validateExecutionLeaseBudgetBindingsInsideTransaction,
  insertExecutionLeasePricingBinding,
  readExecutionLeasePricingBinding,
  isPreconsumeBudgetReplacement,
  insertAutonomyLeaseAuthorityInsideTransaction,
  insertExecutionLeaseGrantProjectionInsideTransaction,
  requireExecutionLeaseGrantProjectionInsideTransaction,
} from "./durable-space-ledger-validators.ts";

import {
  insertExecutionLeaseBudgetBindingsInsideTransaction,
  validateStoredPreconsumeBudgetReplacementInsideTransaction,
  validateDispatchAggregates,
} from "./durable-ledger-ops.ts";
import {
  ledgerFindExecutionLease,
  ledgerFindExecutionLeaseCompletion,
} from "./durable-ledger-api.ts";

import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";

import {
  lgcRequireCurrentAutonomyLeaseAuthorityInsideTransaction,
  lgcValidateAutonomyLeaseAuthority,
} from "./dlctx-autonomy.ts";
import {
  lgcFindBudgetConsumedLeaseSupersession,
  lgcValidateExecutionLeaseBudgetAdmission,
  lgcValidatePreconsumeBudgetReplacementInsideTransaction,
} from "./dlctx-budget.ts";
import { lgcResolveExecutionLeaseBudgetSuccessorAdmission } from "./dlctx-budget-rollover.ts";
import {
  lgcFindAgentTurnProviderBinding,
} from "./dlctx-group8.ts";
import {
  lgcParticipantInSpace,
} from "./dlctx-group9.ts";
import {
  type lgcCtx,
} from "./dlctx-misc.ts";

export function lgcIssueCompatibleAgentTurnSuccessorLease(
  ctx: lgcCtx,
  lease: ExecutionLease,
): ExecutionLease {
    return lgcIssueAgentTurnSuccessorLease(ctx, lease, false);
  }

export function lgcIssueNarrowedAgentTurnSuccessorLease(
  ctx: lgcCtx,
  lease: ExecutionLease,
): ExecutionLease {
    return lgcIssueAgentTurnSuccessorLease(ctx, lease, true);
}

export function lgcIssueNarrowedAgentTurnReplacementLease(
  ctx: lgcCtx,
  lease: ExecutionLease,
): ExecutionLease {
    validateAgentTurnLeaseShape(lease);
    const predecessorUid = lease.predecessorExecutionLeaseUid;
    if (predecessorUid === undefined) {
      throw new DurableLedgerInvariantError(
        "pre-consume replacement must name its predecessor");
    }
    requireUID(predecessorUid, "predecessor_execution_lease_uid");
    const trustedNow = ctx.clock();
    const now = timestamp(trustedNow);
    if (
      lease.issuedAt === undefined ||
      lease.expiresAt === undefined ||
      compareTimestamps(lease.issuedAt, now) > 0 ||
      compareTimestamps(lease.expiresAt, lease.issuedAt) <= 0 ||
      compareTimestamps(lease.expiresAt, now) <= 0
    ) {
      throw new DurableLedgerInvariantError(
        "replacement issuance cannot be in the future and expiry must follow it");
    }
    const leaseBytes = canonicalProtoBytes(ExecutionLeaseSchema, lease);
    const transaction = ctx.database.transaction(() => {
      const execution = agentTurnExecutionRow(ctx.database, lease.turnUid!);
      const existing = ctx.database.query(
        `SELECT state, message FROM execution_leases
         WHERE execution_lease_uid = ?`).get(lease.executionLeaseUid) as {
        state: number;
        message: SQLiteBlob;
      } | null;
      const predecessor = decodeStoredCanonical(
        ExecutionLeaseSchema,
        executionLeaseRow(ctx.database, predecessorUid).message,
        "stored pre-consume replacement predecessor is invalid");
      if (existing !== null) {
        if (
          (existing.state !== ExecutionLeaseState.ISSUED &&
            existing.state !== ExecutionLeaseState.CONSUMED) ||
          execution.current_execution_lease_uid !==
            lease.executionLeaseUid ||
          !bytesEqual(existing.message, leaseBytes)
        ) {
          throw new DurableLedgerInvariantError(
            "pre-consume replacement issuance conflicts");
        }
        validateStoredPreconsumeBudgetReplacementInsideTransaction(ctx.database, 
          predecessor,
          lease);
        lgcRequireCurrentAutonomyLeaseAuthorityInsideTransaction(ctx, 
          lease,
          readRequired(ctx.database, 
            "agent_sessions",
            "agent_session_uid",
            lease.agentSessionUid!,
            AgentSessionSchema),
          readRequired(ctx.database, "turns", "turn_uid", lease.turnUid!, TurnSchema),
          readRequired(ctx.database, 
            "dispatches",
            "dispatch_uid",
            lease.dispatchUid!,
            DispatchSchema),
          trustedNow);
        requireExecutionLeaseGrantProjectionInsideTransaction(ctx.database, lease);
        return clone(ExecutionLeaseSchema, lease);
      }
      const validated =
        lgcValidatePreconsumeBudgetReplacementInsideTransaction(ctx, 
          predecessor,
          lease,
          predecessorUid);
      const autonomyAuthority = lgcValidateAutonomyLeaseAuthority(ctx, 
        lease,
        validated.session,
        readRequired(ctx.database, "turns", "turn_uid", lease.turnUid!, TurnSchema),
        readRequired(ctx.database, 
          "dispatches",
          "dispatch_uid",
          lease.dispatchUid!,
          DispatchSchema),
        trustedNow);
      ctx.database.query(
        `INSERT INTO execution_leases(
           execution_lease_uid, agent_session_uid, space_uid, dispatch_uid,
           turn_uid, worker_ref, nonce, host_signature, expires_at, state,
           message, pricing_resolved, pricing_basis_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        lease.executionLeaseUid,
        lease.agentSessionUid!,
        validated.session.spaceUid,
        lease.dispatchUid!,
        lease.turnUid!,
        lease.workerRef,
        lease.nonce,
        lease.hostSignature,
        toBinary(TimestampSchema, lease.expiresAt!),
        ExecutionLeaseState.ISSUED,
        toBinary(ExecutionLeaseSchema, lease, {
          writeUnknownFields: false,
        }),
        1,
        validated.pricingBasis?.sha256 ?? null);
      insertExecutionLeaseGrantProjectionInsideTransaction(ctx.database, lease);
      if (autonomyAuthority !== undefined) {
        insertAutonomyLeaseAuthorityInsideTransaction(ctx.database, 
          lease.executionLeaseUid,
          autonomyAuthority);
      }
      if (validated.pricingBasis !== undefined) {
        insertExecutionLeasePricingBinding(ctx.database, 
          lease.executionLeaseUid,
          validated.pricingBasis,
          now);
      }
      insertExecutionLeaseBudgetBindingsInsideTransaction(ctx.database, 
        lease.executionLeaseUid,
        lease.turnUid!,
        validated.admission);
      const changed = ctx.database.query(
        `UPDATE agent_turn_executions
         SET current_execution_lease_uid = ?
         WHERE turn_uid = ? AND current_execution_lease_uid = ?`).run(
        lease.executionLeaseUid,
        lease.turnUid!,
        predecessorUid);
      if (changed.changes !== 1) {
        throw new DurableLedgerInvariantError(
          "pre-consume replacement current-lease CAS lost");
      }
      return clone(ExecutionLeaseSchema, lease);
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function lgcIssueAgentTurnSuccessorLease(
  ctx: lgcCtx,
  lease: ExecutionLease,
  allowNarrowedUsageAuthority: boolean,
): ExecutionLease {
    validateAgentTurnLeaseShape(lease);
    const predecessorUid = lease.predecessorExecutionLeaseUid;
    if (predecessorUid === undefined) {
      throw new DurableLedgerInvariantError("recovery successor must name its predecessor");
    }
    requireUID(predecessorUid, "predecessor_execution_lease_uid");
    const trustedNow = ctx.clock();
    const now = timestamp(trustedNow);
    if (
      lease.issuedAt === undefined ||
      lease.expiresAt === undefined ||
      compareTimestamps(lease.issuedAt, now) > 0 ||
      compareTimestamps(lease.expiresAt, lease.issuedAt) <= 0 ||
      compareTimestamps(lease.expiresAt, now) <= 0
    ) {
      throw new DurableLedgerInvariantError(
        "successor issuance cannot be in the future and expiry must follow it");
    }
    const leaseBytes = canonicalProtoBytes(ExecutionLeaseSchema, lease);
    const transaction = ctx.database.transaction(() => {
      const execution = agentTurnExecutionRow(ctx.database, lease.turnUid!);
      const existing = ctx.database.query(
        "SELECT state, message FROM execution_leases WHERE execution_lease_uid = ?").get(lease.executionLeaseUid) as { state: number; message: SQLiteBlob } | null;
      if (existing !== null) {
        if (
          existing.state === ExecutionLeaseState.ISSUED &&
          execution.current_execution_lease_uid === lease.executionLeaseUid &&
          bytesEqual(existing.message, leaseBytes)
        ) {
          const replaySession = readRequired(ctx.database, 
            "agent_sessions",
            "agent_session_uid",
            lease.agentSessionUid!,
            AgentSessionSchema);
          const predecessor = fromBinary(
            ExecutionLeaseSchema,
            executionLeaseRow(ctx.database, predecessorUid).message);
          if (allowNarrowedUsageAuthority) {
            requireNarrowedRecoverySuccessor(predecessor, lease);
            const consumedBudgetInvalidation = ctx.database.query(
              `SELECT 1 FROM execution_lease_budget_invalidations
               WHERE execution_lease_uid = ? AND prior_lease_state = ?
               LIMIT 1`).get(
              predecessor.executionLeaseUid,
              ExecutionLeaseState.CONSUMED);
            if (
              consumedBudgetInvalidation !== null &&
              lgcFindBudgetConsumedLeaseSupersession(ctx, 
                  predecessor.executionLeaseUid)?.finalization === undefined
            ) {
              throw new DurableLedgerInvariantError(
                "narrowed recovery successor lost finalized Budget supersession");
            }
          } else {
            requireExactRecoverySuccessor(predecessor, lease);
          }
          const predecessorPricing = readExecutionLeasePricingBinding(ctx.database, 
            predecessor,
            replaySession);
          const replayPricing = readExecutionLeasePricingBinding(ctx.database, 
            lease,
            replaySession);
          if (!samePricingBasis(predecessorPricing, replayPricing)) {
            throw new DurableLedgerInvariantError(
              "recovery successor pricing binding conflicts");
          }
          const replayAdmission =
            lgcValidateExecutionLeaseBudgetAdmission(ctx, 
              lease,
              replaySession);
          if (
            allowNarrowedUsageAuthority &&
            replayAdmission.bindings.length === 0 &&
            replayAdmission.aggregateBindings.length === 0
          ) {
            throw new DurableLedgerInvariantError(
              "narrowed recovery successor requires a live usage binding");
          }
          validateExecutionLeaseBudgetBindingsInsideTransaction(ctx.database, 
            lease.executionLeaseUid,
            lease.turnUid!,
            replayAdmission);
          lgcRequireCurrentAutonomyLeaseAuthorityInsideTransaction(ctx, 
            lease,
            replaySession,
            readRequired(ctx.database, 
              "turns",
              "turn_uid",
              lease.turnUid!,
              TurnSchema),
            readRequired(ctx.database, 
              "dispatches",
              "dispatch_uid",
              lease.dispatchUid!,
              DispatchSchema),
            trustedNow);
          requireExecutionLeaseGrantProjectionInsideTransaction(ctx.database, lease);
          return clone(ExecutionLeaseSchema, lease);
        }
        throw new DurableLedgerInvariantError("recovery successor issuance conflicts");
      }
      if (execution.current_execution_lease_uid !== predecessorUid) {
        throw new DurableLedgerInvariantError("recovery predecessor is not the current Turn lease");
      }
      const predecessorRow = executionLeaseRow(ctx.database, predecessorUid);
      const predecessor = fromBinary(ExecutionLeaseSchema, predecessorRow.message);
      if (predecessorRow.state !== ExecutionLeaseState.REVOKED) {
        throw new DurableLedgerInvariantError("recovery predecessor is not REVOKED");
      }
      if (allowNarrowedUsageAuthority) {
        requireNarrowedRecoverySuccessor(predecessor, lease);
      } else {
        requireExactRecoverySuccessor(predecessor, lease);
      }
      const consumedBudgetInvalidation = ctx.database.query(
        `SELECT 1 FROM execution_lease_budget_invalidations
         WHERE execution_lease_uid = ? AND prior_lease_state = ?
         LIMIT 1`).get(
        predecessor.executionLeaseUid,
        ExecutionLeaseState.CONSUMED);
      if (
        consumedBudgetInvalidation !== null &&
        lgcFindBudgetConsumedLeaseSupersession(ctx, 
            predecessor.executionLeaseUid)?.finalization === undefined
      ) {
        throw new DurableLedgerInvariantError(
          "narrowed recovery successor requires finalized Budget supersession");
      }
      const session = readRequired(ctx.database, 
        "agent_sessions",
        "agent_session_uid",
        lease.agentSessionUid!,
        AgentSessionSchema);
      const turn = readRequired(ctx.database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
      const dispatch = readRequired(ctx.database, 
        "dispatches",
        "dispatch_uid",
        lease.dispatchUid!,
        DispatchSchema);
      const binding = ctx.database.query(
        `SELECT provider_session_ref, provider_session_persistence, provider_state_ref
         FROM agent_session_provider_bindings WHERE agent_session_uid = ?`).get(session.agentSessionUid) as {
        provider_session_ref: string;
        provider_session_persistence: number;
        provider_state_ref: string | null;
      } | null;
      const providerTurnBinding = lgcFindAgentTurnProviderBinding(ctx, lease.turnUid!);
      if (
        session.state !== AgentSessionState.DISCONNECTED ||
        session.providerSessionRef === undefined ||
        binding?.provider_session_ref !== session.providerSessionRef ||
        binding.provider_session_persistence !==
          AgentProviderSessionPersistence.PERSISTENT ||
        binding.provider_state_ref === null ||
        binding.provider_state_ref.length === 0 ||
        session.providerSessionPersistence !== AgentProviderSessionPersistence.PERSISTENT ||
        session.providerStateRef !== binding.provider_state_ref ||
        providerTurnBinding === undefined ||
        providerTurnBinding.agentSessionUid !== session.agentSessionUid ||
        providerTurnBinding.providerSessionRef !== session.providerSessionRef ||
        providerTurnBinding.providerSessionPersistence !==
          AgentProviderSessionPersistence.PERSISTENT ||
        providerTurnBinding.providerStateRef !== session.providerStateRef ||
        turn.status !== TurnStatus.RUNNING ||
        turn.dispatchUid !== lease.dispatchUid ||
        turn.participantUid !== lease.participantUid ||
        dispatch.status !== DispatchStatus.RUNNING ||
        !dispatch.targets.some((target) =>
          target.turnUid === turn.turnUid &&
          target.participantUid === lease.participantUid &&
          target.turnStatus === TurnStatus.RUNNING
        )
      ) {
        throw new DurableLedgerInvariantError("recovery successor lost its bound running Turn");
      }
      if (
        !bytesEqual(execution.materialized_context_sha256, lease.materializedContextSha256!)
      ) {
        throw new DurableLedgerInvariantError("recovery successor changed materialized context");
      }
      const predecessorPricing = readExecutionLeasePricingBinding(ctx.database, 
        predecessor,
        session);
      if (
        !allowNarrowedUsageAuthority &&
        ctx.database.query(
          `SELECT 1
           FROM budget_charge_entries AS charge
           JOIN execution_lease_budget_bindings AS binding
             ON binding.execution_lease_uid = charge.execution_lease_uid
            AND binding.budget_uid = charge.budget_uid
           WHERE charge.execution_lease_uid = ?
           LIMIT 1`).get(predecessorUid) !== null
      ) {
        throw new DurableLedgerInvariantError(
          "Budget-bound recovery successor requires a narrowed remaining-cap contract");
      }
      if (
        !allowNarrowedUsageAuthority &&
        ctx.database.query(
          `SELECT 1 FROM dispatch_aggregate_charge_entries
           WHERE execution_lease_uid = ? LIMIT 1`).get(predecessorUid) !== null
      ) {
        throw new DurableLedgerInvariantError(
          "aggregate-bound recovery successor requires a narrowed remaining-cap contract");
      }
      if (
        predecessorPricing !== undefined &&
        (
          lease.issuedAt === undefined ||
          lease.expiresAt === undefined ||
          compareTimestamps(predecessorPricing.validFrom, lease.issuedAt) > 0 ||
          compareTimestamps(lease.expiresAt, predecessorPricing.validBefore) > 0
        )
      ) {
        throw new DurableLedgerInvariantError(
          "recovery successor outlives its immutable pricing binding");
      }
      const autonomyAuthority = lgcValidateAutonomyLeaseAuthority(ctx, 
        lease,
        session,
        turn,
        dispatch,
        trustedNow);
      const successorAdmission =
        lgcResolveExecutionLeaseBudgetSuccessorAdmission(
          ctx, lease, session, allowNarrowedUsageAuthority);
      ctx.database.query(
        `INSERT INTO execution_leases(
           execution_lease_uid, agent_session_uid, space_uid, dispatch_uid, turn_uid,
           worker_ref, nonce, host_signature, expires_at, state, message,
           pricing_resolved, pricing_basis_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        lease.executionLeaseUid,
        lease.agentSessionUid!,
        session.spaceUid,
        lease.dispatchUid!,
        lease.turnUid!,
        lease.workerRef,
        lease.nonce,
        lease.hostSignature,
        toBinary(TimestampSchema, lease.expiresAt!),
        ExecutionLeaseState.ISSUED,
        toBinary(ExecutionLeaseSchema, lease, { writeUnknownFields: false }),
        1,
        predecessorPricing?.sha256 ?? null);
      insertExecutionLeaseGrantProjectionInsideTransaction(ctx.database, lease);
      if (autonomyAuthority !== undefined) {
        insertAutonomyLeaseAuthorityInsideTransaction(ctx.database, 
          lease.executionLeaseUid,
          autonomyAuthority);
      }
      if (predecessorPricing !== undefined) {
        insertExecutionLeasePricingBinding(ctx.database, 
          lease.executionLeaseUid,
          predecessorPricing,
          now);
      }
      insertExecutionLeaseBudgetBindingsInsideTransaction(ctx.database, 
        lease.executionLeaseUid,
        lease.turnUid!,
        successorAdmission);
      const changed = ctx.database.query(
        `UPDATE agent_turn_executions SET current_execution_lease_uid = ?
         WHERE turn_uid = ? AND current_execution_lease_uid = ?`).run(lease.executionLeaseUid, lease.turnUid!, predecessorUid);
      if (changed.changes !== 1) {
        throw new DurableLedgerInvariantError("recovery successor current-lease CAS lost");
      }
      return clone(ExecutionLeaseSchema, lease);
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function lgcFindExecutionLease(
  ctx: lgcCtx,
  executionLeaseUid: string,
): {
    readonly lease: ExecutionLease;
    readonly state: ExecutionLeaseState;
  } | undefined {
    return ledgerFindExecutionLease(ctx.database, executionLeaseUid);
  }

export function lgcFindExecutionLeaseCompletion(
  ctx: lgcCtx,
  executionLeaseUid: string,
): {
    readonly request: CompleteExecutionLeaseRequest;
    readonly response: CompleteExecutionLeaseResponse;
  } | undefined {
    return ledgerFindExecutionLeaseCompletion(ctx.database, executionLeaseUid);
  }

export function lgcFindExecutionLeaseInterruption(
  ctx: lgcCtx,
  executionLeaseUid: string,
): {
    readonly request: RevokeExecutionLeaseRequest;
    readonly interruption: ExecutionLeaseInterruption;
    readonly interruptionSha256: Uint8Array;
    readonly requestingParticipantUid?: string;
    readonly retiredAgentTurnAskUid?: string;
  } | undefined {
    requireUID(executionLeaseUid, "execution_lease_uid");
    const row = ctx.database.query(
      `SELECT prior_state, state, reason_ref, requesting_participant_uid,
              revoke_request_sha256, revoke_request,
              worker_generation, force_at, requested_at,
              interruption, interruption_sha256,
              retired_agent_turn_ask_uid
       FROM execution_lease_interruptions WHERE execution_lease_uid = ?`).get(executionLeaseUid) as {
      prior_state: number;
      state: number;
      reason_ref: string;
      requesting_participant_uid: string | null;
      revoke_request_sha256: SQLiteBlob;
      revoke_request: SQLiteBlob;
      worker_generation: SQLiteBlob | null;
      force_at: SQLiteBlob | null;
      requested_at: SQLiteBlob;
      interruption: SQLiteBlob | null;
      interruption_sha256: SQLiteBlob | null;
      retired_agent_turn_ask_uid: string | null;
    } | null;
    if (row === null) return undefined;
    const request = decodeStoredCanonical(
      RevokeExecutionLeaseRequestSchema,
      row.revoke_request,
      "stored RevokeExecutionLeaseRequest is invalid");
    const requestDigest = createHash("sha256").update(row.revoke_request).digest();
    const leaseRow = executionLeaseRow(ctx.database, executionLeaseUid);
    const lease = decodeStoredCanonical(
      ExecutionLeaseSchema,
      leaseRow.message,
      "stored ExecutionLease is invalid");
    const leaseTurn = readRequired(ctx.database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
    if (
      row.requesting_participant_uid !== null &&
      lgcParticipantInSpace(ctx, 
          leaseTurn.spaceUid,
          row.requesting_participant_uid) === undefined
    ) {
      throw new DurableLedgerInvariantError(
        "stored interruption requesting participant is not admitted to the lease Space");
    }
    if (row.prior_state === ExecutionLeaseState.ISSUED) {
      const execution = agentTurnExecutionRow(ctx.database, lease.turnUid!);
      const turn = readRequired(ctx.database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
      const dispatch = readRequired(ctx.database, 
        "dispatches",
        "dispatch_uid",
        lease.dispatchUid!,
        DispatchSchema);
      const requestedAt = decodeStoredCanonical(
        TimestampSchema,
        row.requested_at,
        "stored issued ExecutionLease revocation timestamp is invalid");
      if (
        request.executionLeaseUid !== executionLeaseUid ||
        request.reasonRef !== row.reason_ref ||
        !bytesEqual(row.revoke_request_sha256, requestDigest) ||
        leaseRow.state !== row.state ||
        row.worker_generation !== null || row.force_at !== null ||
        row.interruption !== null || row.interruption_sha256 !== null ||
        row.retired_agent_turn_ask_uid !== null ||
        (lease.predecessorExecutionLeaseUid !== undefined &&
          !isPreconsumeBudgetReplacement(ctx.database, lease)) ||
        execution.current_execution_lease_uid !== lease.executionLeaseUid ||
        turn.status !== TurnStatus.CANCELLED || turn.parts.length !== 0 ||
        turn.providerRef !== undefined || turn.modelRef !== undefined ||
        turn.usage !== undefined || turn.error !== undefined ||
        turn.guardrail !== undefined || turn.startedAt !== undefined ||
        turn.completedAt === undefined ||
        !equals(TimestampSchema, turn.completedAt, requestedAt) ||
        turn.durationMs !== undefined ||
        !dispatch.targets.some((target) =>
          target.turnUid === turn.turnUid &&
          target.participantUid === turn.participantUid &&
          target.turnStatus === TurnStatus.CANCELLED
        )
      ) {
        throw new DurableLedgerInvariantError("stored issued ExecutionLease revocation is invalid");
      }
      requireInterruptionReason(
        row.state as ExecutionLeaseState.REVOKED | ExecutionLeaseState.EXPIRED,
        row.reason_ref);
      validateDispatchAggregates(ctx.database, turn.spaceUid);
      return undefined;
    }
    if (
      row.prior_state !== ExecutionLeaseState.CONSUMED ||
      row.worker_generation === null || row.force_at === null ||
      row.interruption === null || row.interruption_sha256 === null
    ) {
      throw new DurableLedgerInvariantError("stored ExecutionLeaseInterruption shape is invalid");
    }
    const interruption = decodeStoredCanonical(
      ExecutionLeaseInterruptionSchema,
      row.interruption,
      "stored ExecutionLeaseInterruption is invalid");
    const forceAt = decodeStoredCanonical(
      TimestampSchema,
      row.force_at,
      "stored ExecutionLeaseInterruption force_at is invalid");
    const requestedAt = decodeStoredCanonical(
      TimestampSchema,
      row.requested_at,
      "stored ExecutionLeaseInterruption requested_at is invalid");
    const digest = createHash("sha256").update(row.interruption).digest();
    const workerGeneration = decodeSequence(row.worker_generation);
    const cancellationReason = row.reason_ref === "turn_cancelled" ||
        row.reason_ref === "dispatch_cancelled"
      ? row.reason_ref
      : "agent_detached";
    const expectedRetiredAskUid =
      matchingRetiredAgentTurnAskUidForInterruption(ctx.database, 
        lease,
        workerGeneration,
        requestedAt,
        cancellationReason);
    if (
      request.executionLeaseUid !== executionLeaseUid ||
      request.reasonRef !== row.reason_ref ||
      !bytesEqual(row.revoke_request_sha256, requestDigest) ||
      interruption.lease === undefined ||
      !equals(ExecutionLeaseSchema, interruption.lease, lease) ||
      interruption.state !== row.state || interruption.state !== leaseRow.state ||
      interruption.reasonRef !== row.reason_ref ||
      interruption.workerGeneration !== workerGeneration ||
      interruption.forceAt === undefined || !equals(TimestampSchema, interruption.forceAt, forceAt) ||
      !validInterruptionGrace(requestedAt, forceAt) ||
      !bytesEqual(row.interruption_sha256, digest) ||
      ctx.database.query(
          `SELECT 1 FROM active_agent_turn_asks
           WHERE execution_lease_uid = ?`).get(executionLeaseUid) !== null ||
      row.retired_agent_turn_ask_uid !== expectedRetiredAskUid ||
      (
        expectedRetiredAskUid !== null &&
        !interruptionOwnsRetiredAgentTurnAsk(ctx.database, 
          executionLeaseUid,
          lease.agentSessionUid!,
          expectedRetiredAskUid,
          workerGeneration,
          requestedAt,
          cancellationReason)
      )
    ) {
      throw new DurableLedgerInvariantError("stored ExecutionLeaseInterruption binding is invalid");
    }
    return {
      request,
      interruption,
      interruptionSha256: digest,
      ...(row.requesting_participant_uid === null
        ? {}
        : { requestingParticipantUid: row.requesting_participant_uid }),
      ...(expectedRetiredAskUid === null
        ? {}
        : { retiredAgentTurnAskUid: expectedRetiredAskUid }),
    };
  }

export function lgcListPendingExecutionLeaseInterruptions(
  ctx: lgcCtx,

): readonly {
    readonly request: RevokeExecutionLeaseRequest;
    readonly interruption: ExecutionLeaseInterruption;
    readonly interruptionSha256: Uint8Array;
    readonly requestingParticipantUid?: string;
  }[] {
    const rows = ctx.database.query(
      `SELECT interruption.execution_lease_uid
       FROM execution_lease_interruptions AS interruption
       LEFT JOIN execution_lease_interruption_finalizations AS finalization
         ON finalization.execution_lease_uid = interruption.execution_lease_uid
       WHERE interruption.prior_state = ${ExecutionLeaseState.CONSUMED}
         AND interruption.reason_ref != 'budget_cap_decreased'
         AND interruption.reason_ref != 'accounting_cap_exceeded'
         AND finalization.execution_lease_uid IS NULL
       ORDER BY interruption.execution_lease_uid`).all() as { execution_lease_uid: string }[];
    return rows.map(({ execution_lease_uid }) => {
      const result = lgcFindExecutionLeaseInterruption(ctx, execution_lease_uid);
      if (result === undefined) {
        throw new DurableLedgerInvariantError(
          "pending ExecutionLeaseInterruption disappeared during validation");
      }
      return result;
    });
  }

export function lgcFindExecutionLeaseInterruptionFinalization(
  ctx: lgcCtx,
  executionLeaseUid: string,
): AcknowledgeExecutionLeaseInterruptionResponse | undefined {
    requireUID(executionLeaseUid, "execution_lease_uid");
    const interruption = lgcFindExecutionLeaseInterruption(ctx, executionLeaseUid);
    const row = ctx.database.query(
      `SELECT finalization.cleanup_disposition, finalization.idempotency_key,
              finalization.request_sha256, finalization.request,
              finalization.response, finalization.committed_space_ledger_seq,
              finalization.finalized_at, interruption.requested_at
       FROM execution_lease_interruption_finalizations AS finalization
       JOIN execution_lease_interruptions AS interruption
         ON interruption.execution_lease_uid = finalization.execution_lease_uid
       WHERE finalization.execution_lease_uid = ?`).get(executionLeaseUid) as {
      cleanup_disposition: number;
      idempotency_key: string;
      request_sha256: SQLiteBlob;
      request: SQLiteBlob;
      response: SQLiteBlob;
      committed_space_ledger_seq: SQLiteBlob;
      finalized_at: SQLiteBlob;
      requested_at: SQLiteBlob;
    } | null;
    if (row === null) return undefined;
    if (interruption === undefined) {
      throw new DurableLedgerInvariantError(
        "stored interruption finalization has no interruption");
    }
    const request = decodeStoredCanonical(
      AcknowledgeExecutionLeaseInterruptionRequestSchema,
      row.request,
      "stored interruption acknowledgement request is invalid");
    const response = decodeStoredCanonical(
      AcknowledgeExecutionLeaseInterruptionResponseSchema,
      row.response,
      "stored interruption acknowledgement response is invalid");
    const requestDigest = createHash("sha256").update(row.request).digest();
    const lease = interruption.interruption.lease!;
    const durableTurn = readRequired(ctx.database, "turns", "turn_uid", lease.turnUid!, TurnSchema);
    const responseSession = response.agentSession;
    const expectedSessionState = responseSession?.providerSessionRef === undefined ||
        row.cleanup_disposition ===
          ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED
      ? AgentSessionState.READY
      : AgentSessionState.DISCONNECTED;
    let terminalUsageValid = true;
    if (lease.authority?.obligations?.reportUsage === true) {
      const latest = ctx.database.query(
        `SELECT revision_count, message, occurred_at, accounted_at
         FROM usage_attribution_revisions
         WHERE turn_uid = ? ORDER BY revision_count DESC LIMIT 1`).get(durableTurn.turnUid) as {
        revision_count: number;
        message: SQLiteBlob;
        occurred_at: SQLiteBlob;
        accounted_at: SQLiteBlob;
      } | null;
      const usageState = ctx.database.query(
        `SELECT last_revision_count FROM execution_lease_usage_state
         WHERE execution_lease_uid = ?`).get(executionLeaseUid) as { last_revision_count: number } | null;
      const terminal = latest === null
        ? undefined
        : decodeStoredCanonical(
          UsageAttributionRevisionSchema,
          latest.message,
          "stored interrupted terminal usage attribution is invalid");
      if (terminal !== undefined) {
        validateUsageAttributionForAccounting(terminal);
      }
      const priorTerminalUsage = terminal === undefined ||
          terminal.usageRevisionCount === 1
        ? create(TurnUsageSchema)
        : (() => {
          const prior = ctx.database.query(
            `SELECT message FROM usage_attribution_revisions
             WHERE turn_uid = ? AND revision_count = ?`).get(
            durableTurn.turnUid,
            terminal.usageRevisionCount - 1) as { message: SQLiteBlob } | null;
          return prior === null
            ? undefined
            : decodeStoredCanonical(
              UsageAttributionRevisionSchema,
              prior.message,
              "stored interrupted prior usage attribution is invalid").cumulativeUsage;
        })();
      const priorLeaseAttribution = terminal === undefined
        ? null
        : ctx.database.query(
          `SELECT 1 AS present FROM usage_attribution_revisions
           WHERE execution_lease_uid = ? AND turn_uid = ?
             AND revision_count < ?
           LIMIT 1`).get(
          executionLeaseUid,
          durableTurn.turnUid,
          terminal.usageRevisionCount) as { present: number } | null;
      const finalizedAt = decodeStoredCanonical(
        TimestampSchema,
        row.finalized_at,
        "stored interruption finalization time is invalid");
      const cutoffAt = decodeStoredCanonical(
        TimestampSchema,
        row.requested_at,
        "stored interruption usage cutoff is invalid");
      terminalUsageValid =
        terminal !== undefined &&
        terminal.terminal &&
        responseSession !== undefined &&
        usageAttributionMatchesExecution(
          terminal,
          lease,
          responseSession,
          durableTurn) &&
        terminal.executionLeaseUid === executionLeaseUid &&
        terminal.usageRevisionCount === latest?.revision_count &&
        terminal.cumulativeUsage !== undefined &&
        durableTurn.usage !== undefined &&
        equals(TurnUsageSchema, terminal.cumulativeUsage, durableTurn.usage) &&
        terminal.occurredAt !== undefined &&
        equals(TimestampSchema, terminal.occurredAt, cutoffAt) &&
        terminal.accountedAt !== undefined &&
        equals(TimestampSchema, terminal.accountedAt, finalizedAt) &&
        bytesEqual(
          latest!.occurred_at,
          toBinary(TimestampSchema, cutoffAt, { writeUnknownFields: false })) &&
        bytesEqual(
          latest!.accounted_at,
          toBinary(TimestampSchema, finalizedAt, { writeUnknownFields: false })) &&
        (
          usageState?.last_revision_count === terminal.usageRevisionCount ||
          (
            usageState === null &&
            priorLeaseAttribution === null &&
            priorTerminalUsage !== undefined &&
            equals(
              TurnUsageSchema,
              priorTerminalUsage,
              terminal.cumulativeUsage)
          )
        );
    }
    if (
      request.executionLeaseUid !== executionLeaseUid ||
      !bytesEqual(request.interruptionSha256, interruption.interruptionSha256) ||
      request.cleanupDisposition !== row.cleanup_disposition ||
      request.idempotencyKey !== row.idempotency_key ||
      !bytesEqual(row.request_sha256, requestDigest) ||
      response.lease === undefined || !equals(ExecutionLeaseSchema, response.lease, lease) ||
      response.state !== interruption.interruption.state || response.turn === undefined ||
      !equals(TurnSchema, response.turn, durableTurn) || responseSession === undefined ||
      responseSession.agentSessionUid !== lease.agentSessionUid ||
      responseSession.participantUid !== lease.participantUid ||
      responseSession.spaceUid !== durableTurn.spaceUid ||
      responseSession.threadUid !== durableTurn.threadUid ||
      responseSession.state !== expectedSessionState ||
      response.committedSpaceLedgerSeq !== decodeSequence(row.committed_space_ledger_seq) ||
      !terminalUsageValid
    ) {
      throw new DurableLedgerInvariantError(
        "stored interruption finalization binding is invalid");
    }
    return response;
  }
