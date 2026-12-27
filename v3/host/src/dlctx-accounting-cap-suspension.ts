import { clone, create, type MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";
import {
  BudgetLimitKind, BudgetViolationSchema, TurnSchema, TurnStatus, type Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentSessionSchema, AgentSessionState, ExecutionLeaseSchema,
  ExecutionLeaseState, type ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ExecutionLeaseInterruptionSchema, RevokeExecutionLeaseRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { DispatchAggregateUsageCapViolationSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import type { UsageAttributionRevision } from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  accountingCapSiblingSuspensionDigest, accountingCapSiblingSuspensionSetDigest,
  compareUtf8, decodeStoredCanonical, encodeSequence,
  requireText, timestamp, timestampDate,
} from "./durable-space-ledger-support.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import {
  budgetPreconsumeGenerationTeardownIdentityInsideTransaction, updateEntity,
} from "./durable-space-ledger-validators.ts";
import { insertPreconsumeGenerationTeardownRequestInsideTransaction } from "./durable-ledger-ops.ts";
import { lgcRetireAgentTurnAskForInterruptionInsideTransaction } from "./dlctx-group7.ts";
import { lgcAdvanceAttentionSequenceInsideTransaction } from "./dlctx-group10.ts";
import { lgcFindExecutionLeaseWorkerGeneration } from "./dlctx-work.ts";
import type { lgcCtx } from "./dlctx-misc.ts";
import type { SQLiteBlob } from "./durable-host-security-utils.ts";
import type { RetiredAgentTurnAskCommit } from "./w-dltypes-group0-group0.ts";
import {
  accountingCapIntelligenceSiblingSuspensionDigest,
  accountingCapIntelligenceSiblingSuspensionSetDigest,
  suspendAccountingCapIntelligenceTargetsInsideTransaction,
} from "./dlctx-accounting-cap-intelligence-targets.ts";
export type AccountingCapSuspensionTrigger =
  | { readonly lease: ExecutionLease }
  | { readonly intelligenceTurn: Turn };
export interface AccountingCapSuspensionInput {
  readonly trigger: AccountingCapSuspensionTrigger;
  readonly triggerIdempotencyKey: string;
  readonly attribution: UsageAttributionRevision;
  readonly responseBytes: Uint8Array;
  readonly budgetViolations: readonly MessageShape<typeof BudgetViolationSchema>[];
  readonly aggregateViolations: readonly MessageShape<typeof DispatchAggregateUsageCapViolationSchema>[];
  readonly requestedAt: MessageShape<typeof TimestampSchema>;
  readonly retiredAskCommits: RetiredAgentTurnAskCommit[];
  readonly attentionSequences: bigint[];
}
interface TriggerIdentity { readonly intelligenceLane: 0 | 1;
  readonly executionLeaseUid?: string;
  readonly intelligenceTurnUid?: string; readonly dispatchUid: string;
}
function triggerIdentity(input: AccountingCapSuspensionInput): TriggerIdentity {
  if ("lease" in input.trigger) {
    return {
      intelligenceLane: 0,
      executionLeaseUid: input.trigger.lease.executionLeaseUid,
      dispatchUid: requireText(input.trigger.lease.dispatchUid, "accounting suspension Dispatch uid"),
    };
  }
  return {
    intelligenceLane: 1,
    intelligenceTurnUid: input.trigger.intelligenceTurn.turnUid,
    dispatchUid: requireText(input.trigger.intelligenceTurn.dispatchUid, "accounting suspension Dispatch uid"),
  };
}
function budgetSiblingUids(ctx: lgcCtx, input: AccountingCapSuspensionInput,
  budgetUid: string, identity: TriggerIdentity): string[] {
  if ("lease" in input.trigger) {
    return (ctx.database.query(
      `SELECT sibling.execution_lease_uid
         FROM execution_lease_budget_bindings AS reporter
         JOIN execution_lease_budget_bindings AS sibling
           ON sibling.budget_uid = reporter.budget_uid
          AND sibling.window_key = reporter.window_key
         JOIN execution_leases AS lease
           ON lease.execution_lease_uid = sibling.execution_lease_uid
         JOIN turns AS turn ON turn.turn_uid = lease.turn_uid
         JOIN agent_turn_executions AS execution
           ON execution.turn_uid = turn.turn_uid
          AND execution.current_execution_lease_uid =
            lease.execution_lease_uid
         WHERE reporter.execution_lease_uid = ?
           AND reporter.budget_uid = ?
           AND sibling.execution_lease_uid != ?
           AND lease.dispatch_uid = ?
           AND lease.state IN (?, ?)
         ORDER BY sibling.execution_lease_uid`,
    ).all(
      input.trigger.lease.executionLeaseUid,
      budgetUid,
      input.trigger.lease.executionLeaseUid,
      identity.dispatchUid,
      ExecutionLeaseState.ISSUED,
      ExecutionLeaseState.CONSUMED,
    ) as Array<{ execution_lease_uid: string }>).map(
      ({ execution_lease_uid }) => execution_lease_uid);
  }
  return (ctx.database.query(
    `SELECT sibling.execution_lease_uid
     FROM intelligence_turn_budget_bindings AS reporter
     JOIN execution_lease_budget_bindings AS sibling
       ON sibling.budget_uid = reporter.budget_uid AND sibling.window_key = reporter.window_key
     JOIN execution_leases AS lease ON lease.execution_lease_uid = sibling.execution_lease_uid
     JOIN turns AS turn ON turn.turn_uid = lease.turn_uid
     JOIN agent_turn_executions AS execution ON execution.turn_uid = turn.turn_uid
      AND execution.current_execution_lease_uid = lease.execution_lease_uid
     WHERE reporter.turn_uid = ?
       AND reporter.budget_uid = ?
       AND lease.dispatch_uid = ?
       AND lease.state IN (?, ?)
     ORDER BY sibling.execution_lease_uid`,
  ).all(
    input.trigger.intelligenceTurn.turnUid, budgetUid, identity.dispatchUid,
    ExecutionLeaseState.ISSUED, ExecutionLeaseState.CONSUMED,
  ) as Array<{ execution_lease_uid: string }>).map(
    ({ execution_lease_uid }) => execution_lease_uid);
}
function aggregateSiblingUids(ctx: lgcCtx, input: AccountingCapSuspensionInput,
  limitKind: BudgetLimitKind.TOKEN_COUNT | BudgetLimitKind.COST,
  identity: TriggerIdentity): string[] {
  if ("lease" in input.trigger) {
    return (ctx.database.query(
      `SELECT sibling.execution_lease_uid
         FROM execution_lease_aggregate_bindings AS reporter
         JOIN execution_lease_aggregate_bindings AS sibling
           ON sibling.dispatch_uid = reporter.dispatch_uid
          AND sibling.limit_kind = reporter.limit_kind
          AND sibling.aggregate_reservation_sha256 =
            reporter.aggregate_reservation_sha256
         JOIN execution_leases AS lease
           ON lease.execution_lease_uid = sibling.execution_lease_uid
         JOIN agent_turn_executions AS execution
           ON execution.turn_uid = lease.turn_uid
          AND execution.current_execution_lease_uid =
            lease.execution_lease_uid
         WHERE reporter.execution_lease_uid = ?
           AND reporter.limit_kind = ?
           AND sibling.execution_lease_uid != ?
           AND reporter.dispatch_uid = ?
           AND lease.state IN (?, ?)
         ORDER BY sibling.execution_lease_uid`,
    ).all(
      input.trigger.lease.executionLeaseUid,
      limitKind,
      input.trigger.lease.executionLeaseUid,
      identity.dispatchUid,
      ExecutionLeaseState.ISSUED,
      ExecutionLeaseState.CONSUMED,
    ) as Array<{ execution_lease_uid: string }>).map(
      ({ execution_lease_uid }) => execution_lease_uid);
  }
  return (ctx.database.query(
    `SELECT sibling.execution_lease_uid
     FROM intelligence_turn_aggregate_bindings AS reporter
     JOIN execution_lease_aggregate_bindings AS sibling
       ON sibling.dispatch_uid = reporter.dispatch_uid AND sibling.limit_kind = reporter.limit_kind
      AND sibling.aggregate_reservation_sha256 = reporter.aggregate_reservation_sha256
     JOIN execution_leases AS lease ON lease.execution_lease_uid = sibling.execution_lease_uid
     JOIN agent_turn_executions AS execution ON execution.turn_uid = lease.turn_uid
      AND execution.current_execution_lease_uid = lease.execution_lease_uid
     WHERE reporter.turn_uid = ?
       AND reporter.limit_kind = ?
       AND reporter.dispatch_uid = ?
       AND lease.state IN (?, ?)
     ORDER BY sibling.execution_lease_uid`,
  ).all(
    input.trigger.intelligenceTurn.turnUid, limitKind, identity.dispatchUid,
    ExecutionLeaseState.ISSUED, ExecutionLeaseState.CONSUMED,
  ) as Array<{ execution_lease_uid: string }>).map(
    ({ execution_lease_uid }) => execution_lease_uid);
}
export function suspendAccountingCapSiblingsInsideTransaction(
  ctx: lgcCtx, input: AccountingCapSuspensionInput): void {
  const identity = triggerIdentity(input);
  const affected = new Set<string>();
  for (const violation of input.budgetViolations) {
    for (const uid of budgetSiblingUids(ctx, input, violation.budgetUid, identity)) {
      affected.add(uid);
    }
  }
  for (const violation of input.aggregateViolations) {
    const limitKind = violation.charged?.quantity.case === "tokenCount"
      ? BudgetLimitKind.TOKEN_COUNT
      : violation.charged?.quantity.case === "cost"
      ? BudgetLimitKind.COST
      : undefined;
    if (limitKind === undefined) {
      throw new DurableLedgerInvariantError(
        "aggregate suspension trigger lost its quantity kind",
      );
    }
    for (const uid of aggregateSiblingUids(ctx, input, limitKind, identity)) {
      affected.add(uid);
    }
  }
  const responseSha256 = createHash("sha256").update(input.responseBytes).digest();
  const forceAt = timestamp(new Date(
    timestampDate(input.requestedAt, "accounting suspension cutoff").getTime() + 5_000,
  ));
  const suspensionDigests = suspendAccountingCapIntelligenceTargetsInsideTransaction({
    database: ctx.database, trigger: input.trigger, triggerIdempotencyKey: input.triggerIdempotencyKey,
    triggerRevisionCount: input.attribution.usageRevisionCount, triggerResponseSha256: responseSha256,
    budgetViolations: input.budgetViolations, aggregateViolations: input.aggregateViolations,
    requestedAt: input.requestedAt,
  }).map(({ suspensionSha256 }) => suspensionSha256);
  let directAttentionChanged = false;
  for (const executionLeaseUid of [...affected].sort(compareUtf8)) {
    const row = ctx.database.query(
      `SELECT lease.state, lease.message, turn.message AS turn_message,
              session.message AS session_message
       FROM execution_leases AS lease
       JOIN turns AS turn ON turn.turn_uid = lease.turn_uid
       JOIN agent_sessions AS session
         ON session.agent_session_uid = lease.agent_session_uid
       WHERE lease.execution_lease_uid = ?`,
    ).get(executionLeaseUid) as {
      state: number;
      message: SQLiteBlob;
      turn_message: SQLiteBlob;
      session_message: SQLiteBlob;
    } | null;
    if (row === null || (row.state !== ExecutionLeaseState.ISSUED &&
      row.state !== ExecutionLeaseState.CONSUMED)) {
      throw new DurableLedgerInvariantError(
        "accounting suspension lost an affected sibling lease",
      );
    }
    const priorLeaseState = row.state as
      | ExecutionLeaseState.ISSUED
      | ExecutionLeaseState.CONSUMED;
    const lease = decodeStoredCanonical(
      ExecutionLeaseSchema,
      row.message,
      "stored accounting suspension ExecutionLease is invalid",
    );
    const turn = decodeStoredCanonical(
      TurnSchema,
      row.turn_message,
      "stored accounting suspension Turn is invalid",
    );
    const session = decodeStoredCanonical(
      AgentSessionSchema,
      row.session_message,
      "stored accounting suspension AgentSession is invalid",
    );
    if (lease.dispatchUid !== identity.dispatchUid ||
      turn.dispatchUid !== identity.dispatchUid ||
      lease.turnUid !== turn.turnUid ||
      (priorLeaseState === ExecutionLeaseState.ISSUED
        ? turn.status !== TurnStatus.QUEUED ||
          (session.state !== AgentSessionState.READY &&
            session.state !== AgentSessionState.STARTING)
        : turn.status !== TurnStatus.RUNNING ||
          (session.state !== AgentSessionState.RUNNING &&
            session.state !== AgentSessionState.WAITING_ASK))) {
      throw new DurableLedgerInvariantError(
        "accounting suspension sibling state is inconsistent",
      );
    }
    let workerGeneration: bigint | undefined;
    let interruptionSha256: Uint8Array | undefined;
    const allocatedWorkerGeneration = lgcFindExecutionLeaseWorkerGeneration(
      ctx,
      executionLeaseUid,
    );
    if (priorLeaseState === ExecutionLeaseState.CONSUMED) {
      workerGeneration = allocatedWorkerGeneration;
      if (workerGeneration === undefined) {
        throw new DurableLedgerInvariantError(
          "accounting suspension consumed sibling lacks Worker generation",
        );
      }
      const revokeRequest = create(RevokeExecutionLeaseRequestSchema, {
        executionLeaseUid,
        reasonRef: "accounting_cap_exceeded",
      });
      const revokeRequestBytes = canonicalProtoBytes(
        RevokeExecutionLeaseRequestSchema,
        revokeRequest,
      );
      const interruption = create(ExecutionLeaseInterruptionSchema, {
        lease,
        state: ExecutionLeaseState.REVOKED,
        reasonRef: "accounting_cap_exceeded",
        workerGeneration,
        forceAt,
      });
      const interruptionBytes = canonicalProtoBytes(
        ExecutionLeaseInterruptionSchema,
        interruption,
      );
      interruptionSha256 = createHash("sha256").update(interruptionBytes).digest();
      const retiredAsk = lgcRetireAgentTurnAskForInterruptionInsideTransaction(
        ctx,
        lease,
        session,
        workerGeneration,
        "accounting_cap_exceeded",
        undefined,
        input.requestedAt,
        timestampDate(input.requestedAt, "accounting suspension cutoff"),
        AgentSessionState.RUNNING,
      );
      if (retiredAsk.envelope !== undefined &&
        retiredAsk.attentionSequence !== undefined) {
        input.retiredAskCommits.push({
          spaceUid: session.spaceUid,
          envelope: retiredAsk.envelope,
          attentionSequence: retiredAsk.attentionSequence,
        });
      }
      ctx.database.query(
        `INSERT INTO execution_lease_interruptions(
           execution_lease_uid, prior_state, state, reason_ref,
           requesting_participant_uid, revoke_request_sha256,
           revoke_request, worker_generation, force_at,
           interruption_sha256, interruption, requested_at,
           retired_agent_turn_ask_uid
         ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        executionLeaseUid,
        ExecutionLeaseState.CONSUMED,
        ExecutionLeaseState.REVOKED,
        "accounting_cap_exceeded",
        createHash("sha256").update(revokeRequestBytes).digest(),
        revokeRequestBytes,
        encodeSequence(workerGeneration),
        canonicalProtoBytes(TimestampSchema, forceAt),
        interruptionSha256,
        interruptionBytes,
        canonicalProtoBytes(TimestampSchema, input.requestedAt),
        retiredAsk.askUid ?? null,
      );
    } else {
      session.state = AgentSessionState.DISCONNECTED;
      session.lastError = create(ErrorSchema, {
        code: ErrorCode.FAILED_PRECONDITION,
        message: "execution suspended after shared accounting cap exhaustion",
        retryable: true,
      });
      session.updatedAt = clone(TimestampSchema, input.requestedAt);
      directAttentionChanged = updateEntity(
        ctx.database,
        "agent_sessions",
        "agent_session_uid",
        session.agentSessionUid,
        AgentSessionSchema,
        session,
      ) || directAttentionChanged;
    }
    const suspensionSha256 = identity.intelligenceLane === 0
      ? accountingCapSiblingSuspensionDigest({
          executionLeaseUid,
          triggerExecutionLeaseUid: identity.executionLeaseUid!,
          triggerIdempotencyKey: input.triggerIdempotencyKey,
          triggerTurnUid: input.attribution.turnUid,
          triggerRevisionCount: input.attribution.usageRevisionCount,
          triggerResponseSha256: responseSha256,
          dispatchUid: identity.dispatchUid,
          priorLeaseState,
          ...(workerGeneration === undefined ? {} : { workerGeneration }),
          ...(interruptionSha256 === undefined ? {} : { interruptionSha256 }),
          requestedAt: input.requestedAt,
        })
      : accountingCapIntelligenceSiblingSuspensionDigest({
          executionLeaseUid,
          triggerIntelligenceTurnUid: identity.intelligenceTurnUid!,
          triggerIdempotencyKey: input.triggerIdempotencyKey,
          triggerRevisionCount: input.attribution.usageRevisionCount,
          triggerResponseSha256: responseSha256,
          dispatchUid: identity.dispatchUid,
          priorLeaseState,
          ...(workerGeneration === undefined ? {} : { workerGeneration }),
          ...(interruptionSha256 === undefined ? {} : { interruptionSha256 }),
          requestedAt: input.requestedAt,
        });
    suspensionDigests.push(suspensionSha256);
    ctx.database.query(
      `INSERT INTO accounting_cap_sibling_suspensions(
         execution_lease_uid, suspended_execution_lease_uid, suspended_intelligence_turn_uid,
         suspended_intelligence_lane, trigger_execution_lease_uid,
         trigger_intelligence_turn_uid, intelligence_lane,
         trigger_idempotency_key, trigger_turn_uid,
         trigger_revision_count, dispatch_uid, prior_lease_state,
         worker_generation, interruption_sha256, requested_at,
         suspension_sha256
       ) VALUES (?, ?, NULL, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      executionLeaseUid,
      executionLeaseUid,
      identity.executionLeaseUid ?? null,
      identity.intelligenceTurnUid ?? null,
      identity.intelligenceLane,
      input.triggerIdempotencyKey,
      input.attribution.turnUid,
      input.attribution.usageRevisionCount,
      identity.dispatchUid,
      priorLeaseState,
      workerGeneration === undefined ? null : encodeSequence(workerGeneration),
      interruptionSha256 ?? null,
      canonicalProtoBytes(TimestampSchema, input.requestedAt),
      suspensionSha256,
    );
    const revoked = ctx.database.query(
      `UPDATE execution_leases SET state = ?
       WHERE execution_lease_uid = ? AND state = ?`,
    ).run(ExecutionLeaseState.REVOKED, executionLeaseUid, priorLeaseState);
    if (revoked.changes !== 1) {
      throw new DurableLedgerInvariantError(
        "accounting suspension lost its sibling lease CAS",
      );
    }
    if (priorLeaseState === ExecutionLeaseState.ISSUED &&
      allocatedWorkerGeneration !== undefined) {
      const teardownIdentity =
        budgetPreconsumeGenerationTeardownIdentityInsideTransaction(
          ctx.database,
          executionLeaseUid,
          true,
        );
      insertPreconsumeGenerationTeardownRequestInsideTransaction(
        ctx.database,
        teardownIdentity,
        `accounting-cap-${Buffer.from(suspensionSha256).toString("hex")}`,
        input.requestedAt,
      );
    }
  }
  if (directAttentionChanged && input.retiredAskCommits.length === 0) {
    input.attentionSequences.push(
      lgcAdvanceAttentionSequenceInsideTransaction(ctx),
    );
  }
  const suspensionSetSha256 = identity.intelligenceLane === 0
    ? accountingCapSiblingSuspensionSetDigest({
        triggerExecutionLeaseUid: identity.executionLeaseUid!,
        triggerIdempotencyKey: input.triggerIdempotencyKey,
        triggerResponseSha256: responseSha256,
        suspensionDigests,
      })
    : accountingCapIntelligenceSiblingSuspensionSetDigest({
        triggerIntelligenceTurnUid: identity.intelligenceTurnUid!,
        triggerIdempotencyKey: input.triggerIdempotencyKey,
        triggerResponseSha256: responseSha256,
        suspensionDigests,
      });
  ctx.database.query(
    `INSERT INTO accounting_cap_sibling_suspension_sets(
       trigger_execution_lease_uid, trigger_intelligence_turn_uid,
       intelligence_lane, trigger_idempotency_key,
       trigger_response_sha256, sibling_count, suspension_set_sha256
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    identity.executionLeaseUid ?? null,
    identity.intelligenceTurnUid ?? null,
    identity.intelligenceLane,
    input.triggerIdempotencyKey,
    responseSha256,
    suspensionDigests.length,
    suspensionSetSha256,
  );
}
