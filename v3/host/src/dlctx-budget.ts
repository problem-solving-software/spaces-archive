
import {
  clone,
  create,
  equals,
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

import {
  BudgetExceededSchema,
  DispatchStatus,
  DispatchSchema,
  MonetaryAmountSchema,
  TurnSchema,
  TurnStatus,
  UsageCapsSchema,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  AgentSession,
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentSessionSchema,
  AgentSessionState,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  ExecutionLeaseInterruption,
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
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import type {
  ArchiveBudgetRequest,
  ArchiveBudgetResponse,
  BudgetDraft,
  CreateBudgetRequest,
  CreateBudgetResponse,
  PreflightBudgetRequest,
  PreflightBudgetResponse,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  ArchiveBudgetRequestSchema,
  ArchiveBudgetResponseSchema,
  CreateBudgetRequestSchema,
  CreateBudgetResponseSchema,
  PreflightBudgetResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BudgetSchema,
  BudgetScopeSchema,
  BudgetState,
  BudgetWindowKind,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  Budget,
  BudgetView,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  type VerifiedWorkerGenerationTeardown,
} from "./native-host-worker-relay.ts";
import {
  intersectHostUsageCaps,
  validateHostUsageCaps,
  type ConcreteBudgetWindow,
} from "./host-budget-policy.ts";
import {
  type HostUsagePricingBasis,
} from "./host-usage-pricing.ts";
import * as intelligenceReplan from "./dlctx-budget-intelligence-replan.ts";
import {
  BudgetReservationPlan,
  DispatchTargetAdmissionPlanRow,
  ExecutionLeaseBudgetAdmission,
  ExecutionLeaseBudgetBinding,
  ExecutionLeaseBudgetReservationRow,
  bigintMinimum,
  budgetAdmissionPlanDigest,
  budgetCapReplanDigest,
  budgetConsumedLeaseSupersessionDigest,
  budgetConsumedLeaseSupersessionFinalizationDigest,
  budgetOrderKey,
  budgetOverrideComponentAdjustmentDigest,
  budgetReplanChildSetDigest,
  budgetReservationAdjustmentDigest,
  budgetReservationDigest,
  budgetWindowDigest,
  bytesEqual,
  cloneBudgetDraft,
  compareBudgetOrderKey,
  compareBudgetViolations,
  compareTimestamps,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  errorMessage,
  executionLeaseBudgetInvalidationDigest,
  normalizeSQLiteError,
  requireMessage,
  requireNarrowedRecoverySuccessor,
  requireNoWiderUsageCaps,
  requireTypedUID,
  requireUID,
  rollingConcreteWindowAt,
  signedEntryValue,
  timestamp,
  timestampDate,
  timestampScalar,
  usageCapsStrictlyDecrease,
  validInterruptionGrace,
  validateAgentTurnLeaseShape,
  validateBudgetConsumedLeaseSupersessionControl,
  validateBudgetReservationCaps,
  validateBudgetRuntimePlan,
  validateDurableBudgetDraft,
  validateStoredBudgetShape,
} from "./durable-space-ledger-support.ts";
import * as br from "./dlo-budget-rollover.ts";
import {
  DurableLedgerInvariantError,
  DurableBudgetConsumedControlUnavailableError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import {
  readExecutionLeaseBudgetBindingIdentitySetInsideTransaction,
  readExecutionLeaseAggregateBindingIdentitySetInsideTransaction,
  executionLeaseRow,
  agentTurnExecutionRow,
  validateExecutionLeaseAggregateAdmission,
  readExecutionLeasePricingBinding,
  budgetUsageForAdmission,
  budgetRequestReplay,
  insertBudgetRequestJournalInsideTransaction,
  nextBudgetChangeSequenceInsideTransaction,
  insertBudgetRevisionInsideTransaction,
  validateStoredBudgetMirrors,
  budgetHasLiveReservations,
  executionLeaseHasBudgetInvalidation,
  budgetOverrideFundingStateBeforeInsideTransaction,
} from "./durable-space-ledger-validators.ts";

import {
  matchingBudgetsForAdmission,
  validateStoredPreconsumeBudgetReplacementInsideTransaction,
  evaluateBudgetTargetAdmission,
  requireBudgetCreateCapacityInsideTransaction,
  budgetViewInsideTransaction,
  budgetOverrideAllowanceConsumedInsideTransaction,
  readBudget,
  budgetViewAtSnapshotInsideTransaction,
  requireBudgetThresholdCapacity,
  priceLeaseUsage,
} from "./durable-ledger-ops.ts";
import {
  ledgerBeginBudgetPreconsumeGenerationTeardown,
  ledgerBudgetAdmissionRuntimeAvailable,
  ledgerBudgetStorageLimits,
  ledgerConfirmBudgetPreconsumeGenerationTeardown,
  ledgerFindBudgetAuthorizationScope,
  ledgerFindBudgetAuthorizationScopeAtRevision,
  ledgerFindBudgetPreconsumeGenerationTeardown,
  ledgerListPendingBudgetPreconsumeGenerationTeardowns,
} from "./durable-ledger-api.ts";

import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  BudgetAdmissionRuntimePlan,
  BudgetConsumedLeaseSupersessionControl,
  BudgetPreconsumeGenerationTeardown,
  BudgetPreconsumeGenerationTeardownReceipt,
  BudgetPreconsumeGenerationTeardownRequest,
  BudgetStorageLimits,
} from "./durable-space-ledger.ts";
import {
  BUDGET_REPLAN_POLICY_V36_SHA256,
  BUDGET_SNAPSHOT_SCHEMA_V31_SHA256,
  MAX_ASSIGNABLE_SEQUENCE,
  BUDGET_REPLAN_POLICY_V31_SHA256,
  BudgetConsumedLeaseSupersession,
  BUDGET_REPLAN_POLICY_V34_SHA256,
} from "./durable-space-ledger.ts";
import {
  BudgetAuthorizedView,
  BudgetPage,
  BudgetPageQuery,
  RetiredAgentTurnAskCommit,
} from "./durable-space-ledger.ts";

import {
  lgcRetireAgentTurnAskForInterruptionInsideTransaction,
} from "./dlctx-group7.ts";
import {
  lgcFindSpace,
  lgcParticipantInSpace,
} from "./dlctx-group9.ts";
import {
  lgcFindExecutionLeaseInterruption,
} from "./dlctx-lease.ts";
import {
  lgcTrustedNow,
  type lgcCtx,
} from "./dlctx-misc.ts";
import {
  lgcFindExecutionLeaseWorkerGeneration,
} from "./dlctx-work.ts";

export function lgcBudgetStorageLimits(
  ctx: lgcCtx,

): BudgetStorageLimits {
    return ledgerBudgetStorageLimits(ctx.database, ctx.budgetStorageLimits);
  }

export function lgcBudgetAdmissionRuntimeAvailable(
  ctx: lgcCtx,

): boolean {
    return ledgerBudgetAdmissionRuntimeAvailable(ctx.database, ctx.budgetAdmissionRuntimePolicy);
  }

export function lgcCreateBudget(
  ctx: lgcCtx,
  budgetUid: string,
  request: CreateBudgetRequest,
  principalUid: string,
): CreateBudgetResponse {
    requireTypedUID(budgetUid, "bgt", "budget_uid");
    requireUID(principalUid, "principal_uid");
    requireUID(request.idempotencyKey, "idempotency_key");
    const draft = requireMessage(request.budget, "CreateBudgetRequest.budget");
    validateDurableBudgetDraft(draft);
    const requestBytes = canonicalProtoBytes(CreateBudgetRequestSchema, request);
    const transaction = ctx.database.transaction(() => {
      const replay = budgetRequestReplay(ctx.database, 
        principalUid,
        CreateBudgetRequestSchema.typeName,
        request.idempotencyKey,
        requestBytes,
        CreateBudgetResponseSchema);
      if (replay !== undefined) return replay;
      requireBudgetThresholdCapacity(ctx.budgetStorageLimits, draft);
      if (
        ctx.database.query(
          "SELECT 1 FROM budgets WHERE budget_uid = ?").get(budgetUid) !== null
      ) {
        throw new DurableLedgerInvariantError("Budget uid already exists");
      }
      lgcValidateBudgetScopeTopology(ctx, draft);
      requireBudgetCreateCapacityInsideTransaction(ctx.database, ctx.budgetStorageLimits, draft);
      const now = lgcTrustedNow(ctx);
      const at = timestamp(now);
      const budget = create(BudgetSchema, {
        budgetUid,
        displayName: draft.displayName,
        scope: cloneBudgetDraft(draft).scope,
        window: cloneBudgetDraft(draft).window,
        caps: cloneBudgetDraft(draft).caps,
        warningThresholdPercents: [...draft.warningThresholdPercents],
        state: BudgetState.ACTIVE,
        revisionCount: 1,
        createdAt: at,
        updatedAt: clone(TimestampSchema, at),
        createdByPrincipalUid: principalUid,
        updatedByPrincipalUid: principalUid,
      });
      const changeSeq = nextBudgetChangeSequenceInsideTransaction(ctx.database);
      insertBudgetRevisionInsideTransaction(ctx.database, budget, changeSeq);
      const response = create(CreateBudgetResponseSchema, {
        budget: budgetViewInsideTransaction(ctx.database, budget, now),
      });
      insertBudgetRequestJournalInsideTransaction(ctx.database, 
        principalUid,
        CreateBudgetRequestSchema.typeName,
        request.idempotencyKey,
        requestBytes,
        CreateBudgetResponseSchema,
        response,
        budgetUid,
        budget.revisionCount,
        changeSeq);
      return response;
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function lgcArchiveBudget(
  ctx: lgcCtx,
  request: ArchiveBudgetRequest,
  principalUid: string,
): ArchiveBudgetResponse {
    requireTypedUID(request.budgetUid, "bgt", "budget_uid");
    requireUID(principalUid, "principal_uid");
    requireUID(request.idempotencyKey, "idempotency_key");
    if (request.expectedRevisionCount === 0) {
      throw new DurableLedgerInvariantError(
        "expected_revision_count must be positive");
    }
    const requestBytes = canonicalProtoBytes(ArchiveBudgetRequestSchema, request);
    const transaction = ctx.database.transaction(() => {
      const replay = budgetRequestReplay(ctx.database, 
        principalUid,
        ArchiveBudgetRequestSchema.typeName,
        request.idempotencyKey,
        requestBytes,
        ArchiveBudgetResponseSchema);
      if (replay !== undefined) return replay;
      const current = readBudget(ctx.database, request.budgetUid);
      if (
        current.state !== BudgetState.ACTIVE ||
        current.revisionCount !== request.expectedRevisionCount
      ) {
        throw new DurableLedgerInvariantError(
          "Budget revision/state precondition failed");
      }
      if (budgetHasLiveReservations(ctx.database, request.budgetUid)) {
        throw new DurableLedgerInvariantError(
          "Budget archival requires atomic reservation recomputation");
      }
      const now = lgcTrustedNow(ctx);
      const at = timestamp(now);
      const budget = clone(BudgetSchema, current);
      budget.state = BudgetState.ARCHIVED;
      budget.revisionCount += 1;
      budget.updatedAt = at;
      budget.archivedAt = clone(TimestampSchema, at);
      budget.updatedByPrincipalUid = principalUid;
      const changeSeq = nextBudgetChangeSequenceInsideTransaction(ctx.database);
      insertBudgetRevisionInsideTransaction(ctx.database, budget, changeSeq);
      const response = create(ArchiveBudgetResponseSchema, {
        budget: budgetViewInsideTransaction(ctx.database, budget, now),
      });
      insertBudgetRequestJournalInsideTransaction(ctx.database, 
        principalUid,
        ArchiveBudgetRequestSchema.typeName,
        request.idempotencyKey,
        requestBytes,
        ArchiveBudgetResponseSchema,
        response,
        budget.budgetUid,
        budget.revisionCount,
        changeSeq);
      return response;
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function lgcFindBudget(
  ctx: lgcCtx,
  budgetUid: string,
  at: Date = lgcTrustedNow(ctx),
): BudgetView | undefined {
    requireTypedUID(budgetUid, "bgt", "budget_uid");
    const row = ctx.database.query(
      "SELECT message FROM budgets WHERE budget_uid = ?").get(budgetUid) as { message: SQLiteBlob } | null;
    if (row === null) return undefined;
    const budget = decodeStoredCanonical(
      BudgetSchema,
      row.message,
      "stored Budget is invalid");
    validateStoredBudgetMirrors(ctx.database, budget);
    return budgetViewInsideTransaction(ctx.database, budget, at);
  }

export function lgcFindBudgetAuthorizedView(
  ctx: lgcCtx,
  budgetUid: string,
  at: Date = lgcTrustedNow(ctx),
): BudgetAuthorizedView | undefined {
    requireTypedUID(budgetUid, "bgt", "budget_uid");
    const transaction = ctx.database.transaction(() => {
      const row = ctx.database.query(
        "SELECT message FROM budgets WHERE budget_uid = ?").get(budgetUid) as { message: SQLiteBlob } | null;
      if (row === null) return undefined;
      const budget = decodeStoredCanonical(
        BudgetSchema,
        row.message,
        "stored Budget is invalid");
      validateStoredBudgetMirrors(ctx.database, budget);
      return {
        scope: clone(
          BudgetScopeSchema,
          requireMessage(budget.scope, "Budget.scope")),
        view: budgetViewInsideTransaction(ctx.database, budget, at),
      };
    });
    return transaction.deferred();
  }

export function lgcFindBudgetAuthorizationScope(
  ctx: lgcCtx,
  budgetUid: string,
): MessageShape<typeof BudgetScopeSchema> | undefined {
    return ledgerFindBudgetAuthorizationScope(ctx.database, budgetUid);
  }

export function lgcFindBudgetAuthorizationScopeAtRevision(
  ctx: lgcCtx,
  budgetUid: string,
  revisionCount: number,
): MessageShape<typeof BudgetScopeSchema> | undefined {
    return ledgerFindBudgetAuthorizationScopeAtRevision(ctx.database, budgetUid, revisionCount);
  }

export function lgcListBudgets(
  ctx: lgcCtx,
  at: Date = lgcTrustedNow(ctx),
): BudgetView[] {
    return (ctx.database.query(
      `SELECT message FROM budgets
       ORDER BY created_seconds, created_nanos, budget_uid`).all() as Array<{ message: SQLiteBlob }>).map(({ message }) => {
      const budget = decodeStoredCanonical(
        BudgetSchema,
        message,
        "stored Budget is invalid");
      validateStoredBudgetMirrors(ctx.database, budget);
      return budgetViewInsideTransaction(ctx.database, budget, at);
    });
  }

export function lgcPreflightBudget(
  ctx: lgcCtx,
  request: PreflightBudgetRequest,
): PreflightBudgetResponse {
    requireTypedUID(request.spaceUid, "spc", "space_uid");
    requireTypedUID(request.participantUid, "prt", "participant_uid");
    if (request.autonomySessionUid !== undefined) {
      requireTypedUID(
        request.autonomySessionUid,
        "aut",
        "autonomy_session_uid");
    }
    if (
      request.providerRef !== undefined &&
      request.providerRef.length === 0
    ) {
      throw new DurableLedgerInvariantError("provider_ref is invalid");
    }
    if (
      request.modelRef !== undefined &&
      (
        request.modelRef.length === 0 ||
        request.providerRef === undefined
      )
    ) {
      throw new DurableLedgerInvariantError(
        "model_ref requires provider_ref");
    }
    const requestedCaps = requireMessage(
      request.requestedCaps,
      "PreflightBudgetRequest.requested_caps");
    try {
      validateHostUsageCaps(requestedCaps, "Preflight requested caps");
    } catch (error) {
      throw new DurableLedgerInvariantError(errorMessage(error));
    }
    if (ctx.budgetAdmissionRuntimePolicy === undefined) {
      throw new DurableLedgerInvariantError(
        "Budget preflight requires a trusted Host runtime policy");
    }
    const transaction = ctx.database.transaction(() => {
      const space = readRequired(ctx.database, 
        "spaces",
        "space_uid",
        request.spaceUid,
        SpaceSchema);
      if (space.status !== SpaceStatus.ACTIVE) {
        throw new DurableLedgerInvariantError(
          "Budget preflight requires an active Space");
      }
      const participant = lgcParticipantInSpace(ctx, 
        request.spaceUid,
        request.participantUid);
      if (
        participant === undefined ||
        participant.deactivatedAt !== undefined
      ) {
        throw new DurableLedgerInvariantError(
          "Budget preflight target is not active in the Space");
      }
      const admittedAtDate = lgcTrustedNow(ctx);
      const admittedAt = timestamp(admittedAtDate);
      let runtime: BudgetAdmissionRuntimePlan;
      try {
        runtime = ctx.budgetAdmissionRuntimePolicy!.resolveTarget({
          participant,
          spaceUid: request.spaceUid,
          ...(request.autonomySessionUid === undefined
            ? {}
            : { autonomySessionUid: request.autonomySessionUid }),
          requestedTargetCaps: clone(UsageCapsSchema, requestedCaps),
          admittedAt: clone(TimestampSchema, admittedAt),
        });
      } catch (error) {
        throw new DurableLedgerInvariantError(
          `Budget runtime selection failed: ${errorMessage(error)}`);
      }
      validateBudgetRuntimePlan(
        runtime,
        ctx.budgetAdmissionRuntimePolicy!.revisionSha256,
        admittedAt);
      if (
        (request.providerRef !== undefined &&
          runtime.providerRef !== request.providerRef) ||
        (request.modelRef !== undefined &&
          runtime.modelRef !== request.modelRef)
      ) {
        throw new DurableLedgerInvariantError(
          "Budget preflight runtime differs from the proposed provider/model");
      }
      try {
        runtime = {
          ...runtime,
          finiteReservationCaps: intersectHostUsageCaps([
            runtime.finiteReservationCaps,
            requestedCaps,
          ]),
        };
      } catch (error) {
        throw new DurableLedgerInvariantError(
          `Preflight cap intersection failed: ${errorMessage(error)}`);
      }
      const matching = matchingBudgetsForAdmission(ctx.database, 
        {
          spaceUid: request.spaceUid,
          participantUid: participant.participantUid,
          ...(request.autonomySessionUid === undefined
            ? {}
            : { autonomySessionUid: request.autonomySessionUid }),
          providerRef: runtime.providerRef,
          modelRef: runtime.modelRef,
        },
        admittedAtDate);
      const evaluation = evaluateBudgetTargetAdmission(ctx.database, 
        "dsp_00000000000070008000000000000000",
        "trn_00000000000070008000000000000000",
        participant,
        runtime,
        matching,
        admittedAt,
        admittedAtDate,
        new Map());
      const violations = [...evaluation.violations]
        .sort(compareBudgetViolations);
      return create(PreflightBudgetResponseSchema, {
        allowed: violations.length === 0,
        applicableBudgetUids: matching.map((budget) => budget.budgetUid),
        ...(violations.length === 0
          ? {}
          : {
            exceeded: create(BudgetExceededSchema, { violations }),
          }),
      });
    });
    return transaction.deferred();
  }

export function lgcListBudgetPage(
  ctx: lgcCtx,
  query: BudgetPageQuery,
): BudgetPage {
    if (
      !Number.isSafeInteger(query.limit) ||
      query.limit <= 0 ||
      query.limit > ctx.budgetStorageLimits.maxBudgetPageSize
    ) {
      throw new DurableLedgerInvariantError(
        "Budget page limit is invalid");
    }
    if (
      query.states.length === 0 ||
      query.states.some((state) =>
        state !== BudgetState.ACTIVE && state !== BudgetState.ARCHIVED
      ) ||
      new Set(query.states).size !== query.states.length
    ) {
      throw new DurableLedgerInvariantError(
        "Budget page states must be nonempty, valid, and duplicate-free");
    }
    if (query.spaceUid !== undefined) {
      requireTypedUID(query.spaceUid, "spc", "space_uid");
    }
    if (
      query.snapshotSequence !== undefined &&
      (
        query.snapshotSequence < 0n ||
        query.snapshotSequence > MAX_ASSIGNABLE_SEQUENCE
      )
    ) {
      throw new DurableLedgerInvariantError(
        "Budget page snapshot sequence is invalid");
    }
    if (
      (query.snapshotSequence === undefined) !==
        (query.asOf === undefined) ||
      (query.after !== undefined && query.snapshotSequence === undefined)
    ) {
      throw new DurableLedgerInvariantError(
        "Budget page continuation is incomplete");
    }
    if (query.after !== undefined) {
      requireTypedUID(query.after.budgetUid, "bgt", "Budget page after uid");
      timestampScalar(create(TimestampSchema, {
        seconds: query.after.createdSeconds,
        nanos: query.after.createdNanos,
      }), "Budget page after created_at");
    }
    const state = ctx.database.query(
      `SELECT last_change_seq FROM budget_accounting_state
       WHERE singleton = 1`).get() as { last_change_seq: SQLiteBlob } | null;
    if (state === null) {
      throw new DurableLedgerInvariantError(
        "Budget accounting state is missing");
    }
    const currentSequence = decodeSequence(state.last_change_seq);
    const snapshotSequence = query.snapshotSequence ?? currentSequence;
    const snapshotSchema = ctx.database.query(
      `SELECT schema_sha256, minimum_snapshot_seq
       FROM budget_snapshot_schema_state WHERE singleton = 1`).get() as {
      schema_sha256: SQLiteBlob;
      minimum_snapshot_seq: SQLiteBlob;
    } | null;
    if (
      snapshotSchema === null ||
      !bytesEqual(
        snapshotSchema.schema_sha256,
        BUDGET_SNAPSHOT_SCHEMA_V31_SHA256)
    ) {
      throw new DurableLedgerInvariantError(
        "Budget snapshot schema state is invalid");
    }
    const minimumSnapshotSequence = decodeSequence(
      snapshotSchema.minimum_snapshot_seq);
    if (
      snapshotSequence < minimumSnapshotSequence ||
      snapshotSequence > currentSequence
    ) {
      throw new DurableLedgerInvariantError(
        "Budget page snapshot is outside the retained range");
    }
    const asOf = query.asOf === undefined
      ? timestamp(lgcTrustedNow(ctx))
      : clone(TimestampSchema, query.asOf);
    const asOfDate = timestampDate(asOf, "Budget page as_of");
    const statePlaceholders = query.states.map(() => "?").join(", ");
    const parameters: Array<Uint8Array | string | bigint | number> = [
      encodeSequence(snapshotSequence),
      ...query.states,
    ];
    const scopePredicate = query.spaceUid === undefined
      ? ""
      : "AND projection.container_kind = 2 AND projection.space_uid = ?";
    if (query.spaceUid !== undefined) parameters.push(query.spaceUid);
    const seekPredicate = query.after === undefined
      ? ""
      : `AND (
           projection.created_seconds > ? OR
           (
             projection.created_seconds = ? AND
             projection.created_nanos > ?
           ) OR
           (
             projection.created_seconds = ? AND
             projection.created_nanos = ? AND
             projection.budget_uid > ?
           )
         )`;
    if (query.after !== undefined) {
      parameters.push(
        query.after.createdSeconds,
        query.after.createdSeconds,
        query.after.createdNanos,
        query.after.createdSeconds,
        query.after.createdNanos,
        query.after.budgetUid);
    }
    parameters.push(query.limit + 1);
    const rows = ctx.database.query(
      `WITH latest AS (
         SELECT budget_uid, MAX(revision_count) AS revision_count
         FROM budget_revisions
         WHERE change_seq <= ?
         GROUP BY budget_uid
       )
       SELECT revision.message
       FROM latest
       JOIN budget_revisions AS revision
         ON revision.budget_uid = latest.budget_uid
        AND revision.revision_count = latest.revision_count
       JOIN budget_revision_projection AS projection
         ON projection.budget_uid = revision.budget_uid
        AND projection.revision_count = revision.revision_count
       WHERE projection.state IN (${statePlaceholders})
         ${scopePredicate}
         ${seekPredicate}
       ORDER BY projection.created_seconds, projection.created_nanos,
                projection.budget_uid
       LIMIT ?`).all(...parameters) as Array<{
      message: SQLiteBlob;
    }>;
    const states = new Set(query.states);
    const selected = rows.map(({ message }) => {
      const budget = decodeStoredCanonical(
        BudgetSchema,
        message,
        "stored Budget snapshot revision is invalid");
      validateStoredBudgetShape(budget);
      return budget;
    }).filter((budget) => {
      const scope = requireMessage(budget.scope, "Budget.scope");
      if (
        !states.has(budget.state) ||
        (query.spaceUid === undefined
          ? false
          : scope.container.case !== "spaceUid" ||
            scope.container.value !== query.spaceUid) ||
        (
          query.after !== undefined &&
          compareBudgetOrderKey(budgetOrderKey(budget), query.after) <= 0
        )
      ) {
        throw new DurableLedgerInvariantError(
          "Budget revision projection is inconsistent");
      }
      return budget;
    });
    const pageBudgets = selected.slice(0, query.limit);
    const hasMore = selected.length > query.limit;
    return {
      budgets: pageBudgets.map((budget) =>
        budgetViewAtSnapshotInsideTransaction(ctx.database, 
          budget,
          asOfDate,
          snapshotSequence)
      ),
      snapshotSequence,
      asOf,
      ...(hasMore
        ? { next: budgetOrderKey(pageBudgets.at(-1)!) }
        : {}),
    };
  }

export function lgcValidatePreconsumeBudgetReplacementInsideTransaction(
  ctx: lgcCtx,
  predecessor: ExecutionLease,
  successor: ExecutionLease,
  expectedCurrentExecutionLeaseUid: string,
): {
    readonly session: AgentSession;
    readonly pricingBasis: HostUsagePricingBasis | undefined;
    readonly admission: ExecutionLeaseBudgetAdmission;
  } {
    validateStoredPreconsumeBudgetReplacementInsideTransaction(ctx.database, 
      predecessor,
      successor);
    const predecessorRow = executionLeaseRow(ctx.database, 
      predecessor.executionLeaseUid);
    const execution = agentTurnExecutionRow(ctx.database, successor.turnUid!);
    const invalidations = ctx.database.query(
      `SELECT budget_uid, prior_lease_state
       FROM execution_lease_budget_invalidations
       WHERE execution_lease_uid = ?
       ORDER BY budget_uid, revision_count`).all(predecessor.executionLeaseUid) as Array<{
      budget_uid: string;
      prior_lease_state: number;
    }>;
    const session = readRequired(ctx.database, 
      "agent_sessions",
      "agent_session_uid",
      successor.agentSessionUid!,
      AgentSessionSchema);
    const turn = readRequired(ctx.database, 
      "turns",
      "turn_uid",
      successor.turnUid!,
      TurnSchema);
    const dispatch = readRequired(ctx.database, 
      "dispatches",
      "dispatch_uid",
      successor.dispatchUid!,
      DispatchSchema);
    const sessionBinding = ctx.database.query(
      `SELECT 1 FROM agent_session_provider_bindings
       WHERE agent_session_uid = ?`).get(session.agentSessionUid);
    const turnBinding = ctx.database.query(
      `SELECT 1 FROM agent_turn_provider_bindings
       WHERE turn_uid = ?`).get(turn.turnUid);
    if (
      predecessorRow.state !== ExecutionLeaseState.REVOKED ||
      invalidations.length === 0 ||
      invalidations.some(({ prior_lease_state }) =>
        prior_lease_state !== ExecutionLeaseState.ISSUED
      ) ||
      execution.current_execution_lease_uid !==
        expectedCurrentExecutionLeaseUid ||
      !bytesEqual(
        execution.materialized_context_sha256,
        successor.materializedContextSha256!) ||
      decodeSequence(execution.last_progress_seq) !== 0n ||
      (session.state !== AgentSessionState.READY &&
        session.state !== AgentSessionState.STARTING) ||
      session.providerSessionRef !== undefined ||
      sessionBinding !== null ||
      turnBinding !== null ||
      turn.status !== TurnStatus.QUEUED ||
      turn.parts.length !== 0 ||
      turn.startedAt !== undefined ||
      turn.completedAt !== undefined ||
      turn.providerRef !== undefined ||
      turn.modelRef !== undefined ||
      turn.usage !== undefined ||
      turn.error !== undefined ||
      turn.guardrail !== undefined ||
      turn.dispatchUid !== successor.dispatchUid ||
      turn.participantUid !== successor.participantUid ||
      dispatch.status !== DispatchStatus.RUNNING ||
      !dispatch.targets.some((target) =>
        target.turnUid === turn.turnUid &&
        target.participantUid === successor.participantUid &&
        target.turnStatus === TurnStatus.QUEUED
      )
    ) {
      throw new DurableLedgerInvariantError(
        "pre-consume replacement lost its pristine queued execution");
    }
    const pricingBasis = readExecutionLeasePricingBinding(ctx.database, 
      predecessor,
      session);
    if (
      pricingBasis !== undefined &&
      (
        successor.issuedAt === undefined ||
        successor.expiresAt === undefined ||
        compareTimestamps(pricingBasis.validFrom, successor.issuedAt) > 0 ||
        compareTimestamps(successor.expiresAt, pricingBasis.validBefore) > 0
      )
    ) {
      throw new DurableLedgerInvariantError(
        "pre-consume replacement outlives its immutable pricing binding");
    }
    const admission = lgcValidateExecutionLeaseBudgetAdmission(ctx, 
      successor,
      session);
    const boundBudgets = new Set(
      admission.bindings.map(({ budgetUid }) => budgetUid));
    const predecessorBindings =
      readExecutionLeaseBudgetBindingIdentitySetInsideTransaction(ctx.database, 
        predecessor.executionLeaseUid);
    const predecessorAggregateBindings =
      readExecutionLeaseAggregateBindingIdentitySetInsideTransaction(ctx.database, 
        predecessor.executionLeaseUid);
    if (
      admission.bindings.length === 0 ||
      admission.bindings.length !== predecessorBindings.length ||
      admission.bindings.some((binding, index) => {
        const previous = predecessorBindings[index];
        return previous === undefined ||
          binding.budgetUid !== previous.budgetUid ||
          binding.budgetRevisionCount !== previous.budgetRevisionCount ||
          !bytesEqual(binding.windowKey, previous.windowKey) ||
          !bytesEqual(binding.reservationSha256, previous.reservationSha256);
      }) ||
      admission.aggregateBindings.length !==
        predecessorAggregateBindings.length ||
      admission.aggregateBindings.some((binding, index) => {
        const previous = predecessorAggregateBindings[index];
        return previous === undefined ||
          binding.limitKind !== previous.limitKind ||
          binding.dispatchUid !== previous.dispatchUid ||
          !bytesEqual(
            binding.reservationSha256,
            previous.reservationSha256) ||
          !bytesEqual(
            binding.allocationSha256,
            previous.allocationSha256);
      }) ||
      invalidations.some(({ budget_uid }) => !boundBudgets.has(budget_uid))
    ) {
      throw new DurableLedgerInvariantError(
        "pre-consume replacement lost its adjusted Budget binding");
    }
    return { session, pricingBasis, admission };
  }

export function lgcBeginBudgetPreconsumeGenerationTeardown(
  ctx: lgcCtx,
  predecessorExecutionLeaseUid: string,
  idempotencyKey: string,
  at: Date = ctx.clock(),
): BudgetPreconsumeGenerationTeardownRequest {
    return ledgerBeginBudgetPreconsumeGenerationTeardown(ctx.database, ctx.clock, predecessorExecutionLeaseUid, idempotencyKey, at);
  }

export function lgcFindBudgetPreconsumeGenerationTeardown(
  ctx: lgcCtx,
  predecessorExecutionLeaseUid: string,
): BudgetPreconsumeGenerationTeardown | undefined {
    return ledgerFindBudgetPreconsumeGenerationTeardown(ctx.database, predecessorExecutionLeaseUid);
  }

export function lgcListPendingBudgetPreconsumeGenerationTeardowns(
  ctx: lgcCtx,

): readonly BudgetPreconsumeGenerationTeardownRequest[] {
    return ledgerListPendingBudgetPreconsumeGenerationTeardowns(ctx.database);
  }

export function lgcConfirmBudgetPreconsumeGenerationTeardown(
  ctx: lgcCtx,
  predecessorExecutionLeaseUid: string,
  teardown: VerifiedWorkerGenerationTeardown,
  at: Date = ctx.clock(),
): BudgetPreconsumeGenerationTeardownReceipt {
    return ledgerConfirmBudgetPreconsumeGenerationTeardown(ctx.database, ctx.clock, predecessorExecutionLeaseUid, teardown, at);
  }

export function lgcFindBudgetConsumedLeaseSupersession(
  ctx: lgcCtx,
  executionLeaseUid: string,
): BudgetConsumedLeaseSupersession | undefined {
    requireUID(executionLeaseUid, "execution_lease_uid");
    const interruption = lgcFindExecutionLeaseInterruption(ctx, 
      executionLeaseUid);
    const row = ctx.database.query(
      `SELECT supersession.budget_uid, supersession.revision_count,
              supersession.invalidation_sha256,
              supersession.worker_generation,
              supersession.interruption_sha256,
              supersession.requested_at,
              supersession.supersession_sha256,
              invalidation.invalidation_sha256 AS stored_invalidation_sha256,
              finalization.cleanup_disposition,
              finalization.idempotency_key,
              finalization.request_sha256,
              finalization.request,
              finalization.response_sha256,
              finalization.response,
              finalization.worker_generation AS final_worker_generation,
              finalization.interruption_sha256 AS final_interruption_sha256,
              finalization.finalized_at,
              finalization.finalization_sha256
       FROM budget_consumed_lease_supersessions AS supersession
       JOIN execution_lease_budget_invalidations AS invalidation
         ON invalidation.execution_lease_uid =
              supersession.execution_lease_uid
        AND invalidation.budget_uid = supersession.budget_uid
        AND invalidation.revision_count = supersession.revision_count
       LEFT JOIN budget_consumed_lease_supersession_finalizations
         AS finalization
         ON finalization.execution_lease_uid =
              supersession.execution_lease_uid
       WHERE supersession.execution_lease_uid = ?`).get(executionLeaseUid) as {
      budget_uid: string;
      revision_count: number;
      invalidation_sha256: SQLiteBlob;
      worker_generation: SQLiteBlob;
      interruption_sha256: SQLiteBlob;
      requested_at: SQLiteBlob;
      supersession_sha256: SQLiteBlob;
      stored_invalidation_sha256: SQLiteBlob;
      cleanup_disposition: number | null;
      idempotency_key: string | null;
      request_sha256: SQLiteBlob | null;
      request: SQLiteBlob | null;
      response_sha256: SQLiteBlob | null;
      response: SQLiteBlob | null;
      final_worker_generation: SQLiteBlob | null;
      final_interruption_sha256: SQLiteBlob | null;
      finalized_at: SQLiteBlob | null;
      finalization_sha256: SQLiteBlob | null;
    } | null;
    if (row === null) return undefined;
    if (
      interruption === undefined ||
      interruption.request.reasonRef !== "budget_cap_decreased" ||
      interruption.interruption.state !== ExecutionLeaseState.REVOKED
    ) {
      throw new DurableLedgerInvariantError(
        "stored Budget supersession lost its interruption");
    }
    const workerGeneration = decodeSequence(row.worker_generation);
    const requestedAt = decodeStoredCanonical(
      TimestampSchema,
      row.requested_at,
      "stored Budget supersession cutoff is invalid");
    if (
      !bytesEqual(row.invalidation_sha256, row.stored_invalidation_sha256) ||
      interruption.interruption.workerGeneration !== workerGeneration ||
      !bytesEqual(
        row.interruption_sha256,
        interruption.interruptionSha256) ||
      !bytesEqual(
        row.supersession_sha256,
        budgetConsumedLeaseSupersessionDigest({
          executionLeaseUid,
          budgetUid: row.budget_uid,
          revisionCount: row.revision_count,
          invalidationSha256: row.invalidation_sha256,
          workerGeneration,
          interruptionSha256: row.interruption_sha256,
          requestedAt,
        }))
    ) {
      throw new DurableLedgerInvariantError(
        "stored Budget supersession is inconsistent");
    }
    const finalColumns = [
      row.cleanup_disposition,
      row.idempotency_key,
      row.request_sha256,
      row.request,
      row.response_sha256,
      row.response,
      row.final_worker_generation,
      row.final_interruption_sha256,
      row.finalized_at,
      row.finalization_sha256,
    ];
    let finalization:
      | AcknowledgeExecutionLeaseInterruptionResponse
      | undefined;
    if (!finalColumns.every((value) => value === null)) {
      if (finalColumns.some((value) => value === null)) {
        throw new DurableLedgerInvariantError(
          "stored Budget supersession finalization is partial");
      }
      const request = decodeStoredCanonical(
        AcknowledgeExecutionLeaseInterruptionRequestSchema,
        row.request!,
        "stored Budget supersession acknowledgement is invalid");
      finalization = decodeStoredCanonical(
        AcknowledgeExecutionLeaseInterruptionResponseSchema,
        row.response!,
        "stored Budget supersession response is invalid");
      const finalizedAt = decodeStoredCanonical(
        TimestampSchema,
        row.finalized_at!,
        "stored Budget supersession finalization time is invalid");
      const requestSha256 = createHash("sha256")
        .update(row.request!)
        .digest();
      const responseSha256 = createHash("sha256")
        .update(row.response!)
        .digest();
      if (
        request.executionLeaseUid !== executionLeaseUid ||
        request.idempotencyKey !== row.idempotency_key ||
        !bytesEqual(request.interruptionSha256, row.interruption_sha256) ||
        !bytesEqual(requestSha256, row.request_sha256!) ||
        !bytesEqual(responseSha256, row.response_sha256!) ||
        decodeSequence(row.final_worker_generation!) !== workerGeneration ||
        !bytesEqual(
          row.final_interruption_sha256!,
          row.interruption_sha256) ||
        finalization.lease?.executionLeaseUid !== executionLeaseUid ||
        finalization.state !== ExecutionLeaseState.REVOKED ||
        finalization.turn?.status !== TurnStatus.RUNNING ||
        finalization.agentSession?.state !==
          AgentSessionState.DISCONNECTED ||
        !bytesEqual(
          row.finalization_sha256!,
          budgetConsumedLeaseSupersessionFinalizationDigest({
            executionLeaseUid,
            cleanupDisposition: row.cleanup_disposition! as
              ExecutionInterruptionCleanupDisposition,
            requestSha256,
            responseSha256,
            workerGeneration,
            interruptionSha256: row.interruption_sha256,
            finalizedAt,
          }))
      ) {
        throw new DurableLedgerInvariantError(
          "stored Budget supersession finalization is inconsistent");
      }
    }
    return {
      executionLeaseUid,
      budgetUid: row.budget_uid,
      revisionCount: row.revision_count,
      invalidationSha256: Uint8Array.from(row.invalidation_sha256),
      workerGeneration,
      interruption: clone(
        ExecutionLeaseInterruptionSchema,
        interruption.interruption),
      interruptionSha256: Uint8Array.from(row.interruption_sha256),
      requestedAt,
      supersessionSha256: Uint8Array.from(row.supersession_sha256),
      ...(finalization === undefined ? {} : { finalization }),
    };
  }

export function lgcListPendingBudgetConsumedLeaseSupersessions(
  ctx: lgcCtx,

): readonly BudgetConsumedLeaseSupersession[] {
    return (ctx.database.query(
      `SELECT supersession.execution_lease_uid
       FROM budget_consumed_lease_supersessions AS supersession
       LEFT JOIN budget_consumed_lease_supersession_finalizations
         AS finalization
         ON finalization.execution_lease_uid =
              supersession.execution_lease_uid
       WHERE finalization.execution_lease_uid IS NULL
       ORDER BY supersession.execution_lease_uid`).all() as Array<{ execution_lease_uid: string }>).map(
      ({ execution_lease_uid }) => {
        const supersession = lgcFindBudgetConsumedLeaseSupersession(ctx, 
          execution_lease_uid);
        if (supersession === undefined) {
          throw new DurableLedgerInvariantError(
            "pending Budget supersession disappeared");
        }
        return supersession;
      });
  }

export function lgcValidateExecutionLeaseBudgetAdmission(
  ctx: lgcCtx,
  lease: ExecutionLease,
  session: AgentSession,
): ExecutionLeaseBudgetAdmission {
    const planRow = ctx.database.query(
      `SELECT dispatch_uid, participant_uid, policy_revision_sha256,
              harness_ref, provider_ref, model_ref, reservation_caps,
              reservation_set_sha256, pricing_basis_sha256, valid_before,
              admitted_at, plan_sha256
       FROM dispatch_target_admission_plans WHERE turn_uid = ?`).get(lease.turnUid!) as DispatchTargetAdmissionPlanRow | null;
    if (planRow === null) {
      return { bindings: [], aggregateBindings: [] };
    }
    const caps = decodeStoredCanonical(
      UsageCapsSchema,
      planRow.reservation_caps,
      "stored Budget admission caps are invalid");
    validateBudgetReservationCaps(caps);
    const admittedAt = decodeStoredCanonical(
      TimestampSchema,
      planRow.admitted_at,
        "stored Budget admission time is invalid");
    const expected = br.expectedLiveReservationSetInsideTransaction(ctx.database, lease.turnUid!, planRow);
    const validBefore = planRow.valid_before === null
      ? undefined
      : decodeStoredCanonical(
        TimestampSchema,
        planRow.valid_before,
        "stored Budget admission validity is invalid");
    const expectedPlanDigest = budgetAdmissionPlanDigest({
      dispatchUid: planRow.dispatch_uid,
      turnUid: lease.turnUid!,
      participantUid: planRow.participant_uid,
      policyRevisionSha256: planRow.policy_revision_sha256,
      harnessRef: planRow.harness_ref,
      providerRef: planRow.provider_ref,
      modelRef: planRow.model_ref,
      capsBytes: planRow.reservation_caps,
      reservationSetSha256: planRow.reservation_set_sha256,
      ...(planRow.pricing_basis_sha256 === null
        ? {}
        : { pricingBasisSha256: planRow.pricing_basis_sha256 }),
      ...(validBefore === undefined ? {} : { validBefore }),
      admittedAt,
    });
    if (
      lease.dispatchUid !== planRow.dispatch_uid ||
      lease.participantUid !== planRow.participant_uid ||
      session.harnessRef !== planRow.harness_ref ||
      session.providerRef !== planRow.provider_ref ||
      session.modelRef !== planRow.model_ref ||
      !bytesEqual(expectedPlanDigest, planRow.plan_sha256) ||
      (planRow.pricing_basis_sha256 === null) !== (validBefore === undefined) ||
      (validBefore !== undefined &&
        (
          lease.expiresAt === undefined ||
          compareTimestamps(lease.expiresAt, validBefore) > 0
        ))
    ) {
      throw new DurableLedgerInvariantError(
        "ExecutionLease conflicts with its durable Budget admission plan");
    }
    requireNoWiderUsageCaps(
      requireMessage(
        lease.authority?.resources,
        "ExecutionLease.authority.resources"),
      caps,
      "Budget admission plan");
    const reservationRows = ctx.database.query(
      `SELECT reservation.budget_uid, reservation.budget_revision_count,
              reservation.window_key, reservation.admitted_at,
              reservation.total_token_count, reservation.remaining_token_count,
              reservation.cost_currency_ref, reservation.total_cost_micros,
              reservation.remaining_cost_micros,
              reservation.reservation_sha256,
              revision.message AS budget_message,
              current.message AS current_budget_message,
              window.kind, window.starts_at, window.ends_at
       FROM budget_reservations AS reservation
       JOIN budget_revisions AS revision
         ON revision.budget_uid = reservation.budget_uid
        AND revision.revision_count = reservation.budget_revision_count
       JOIN budgets AS current
         ON current.budget_uid = reservation.budget_uid
       JOIN budget_windows AS window
         ON window.budget_uid = reservation.budget_uid
        AND window.window_key = reservation.window_key
       WHERE reservation.turn_uid = ? AND reservation.released_at IS NULL
       ORDER BY reservation.budget_uid`).all(lease.turnUid!) as ExecutionLeaseBudgetReservationRow[];
    const bindings: ExecutionLeaseBudgetBinding[] = [];
    const validationAt = timestamp(lgcTrustedNow(ctx));
    for (const row of reservationRows) {
      const budget = decodeStoredCanonical(
        BudgetSchema,
        row.budget_message,
        "stored reservation Budget revision is invalid");
      const reservationCaps = create(UsageCapsSchema, {
        ...(row.total_token_count === null
          ? {}
          : {
            maximumTokenCount: decodeSequence(row.total_token_count),
          }),
        ...(row.total_cost_micros === null
          ? {}
          : {
            maximumCost: create(MonetaryAmountSchema, {
              currencyRef: row.cost_currency_ref!,
              amountMicros: decodeSequence(row.total_cost_micros),
            }),
          }),
      });
      const remainingCaps = create(UsageCapsSchema, {
        ...(row.remaining_token_count === null
          ? {}
          : {
            maximumTokenCount: decodeSequence(row.remaining_token_count),
          }),
        ...(row.remaining_cost_micros === null
          ? {}
          : {
            maximumCost: create(MonetaryAmountSchema, {
              currencyRef: row.cost_currency_ref!,
              amountMicros: decodeSequence(row.remaining_cost_micros),
            }),
          }),
      });
      const window: ConcreteBudgetWindow = {
        kind: row.kind as BudgetWindowKind,
        ...(row.starts_at === null
          ? {}
          : {
            startsAt: decodeStoredCanonical(
              TimestampSchema,
              row.starts_at,
              "stored reservation window start is invalid"),
          }),
        ...(row.ends_at === null
          ? {}
          : {
            endsAt: decodeStoredCanonical(
              TimestampSchema,
              row.ends_at,
              "stored reservation window end is invalid"),
          }),
      };
      const reservationPlan: BudgetReservationPlan = {
        budget,
        dispatchUid: planRow.dispatch_uid,
        turnUid: lease.turnUid!,
        window,
        windowKey: row.window_key,
        caps: reservationCaps,
      };
      const rowAdmittedAt = decodeStoredCanonical(
        TimestampSchema,
        row.admitted_at,
        "stored reservation admission time is invalid");
      br.requireUnrolledBudgetReservationWindow(validationAt, window);
      if (
        budget.revisionCount !== row.budget_revision_count ||
        !bytesEqual(
          budgetReservationDigest(reservationPlan, rowAdmittedAt),
          row.reservation_sha256) ||
        !bytesEqual(budgetWindowDigest(window), row.window_key) ||
        compareTimestamps(rowAdmittedAt, expected.admittedAtFor(row.budget_uid)) !== 0 ||
        (row.kind !== BudgetWindowKind.ROLLING &&
          window.endsAt !== undefined &&
          (
            lease.expiresAt === undefined ||
            compareTimestamps(lease.expiresAt, window.endsAt) > 0
          ))
      ) {
        throw new DurableLedgerInvariantError(
          "ExecutionLease Budget reservation binding is invalid");
      }
      requireNoWiderUsageCaps(
        requireMessage(
          lease.authority?.resources,
          "ExecutionLease.authority.resources"),
        remainingCaps,
        `Budget ${budget.budgetUid} reservation`);
      const currentBudget = decodeStoredCanonical(
        BudgetSchema,
        row.current_budget_message,
        "stored current Budget is invalid");
      const currentWindow = row.kind === BudgetWindowKind.ROLLING
        ? rollingConcreteWindowAt(currentBudget, validationAt)
        : window;
      const currentUsage = budgetUsageForAdmission(ctx.database, 
        currentBudget,
        budgetWindowDigest(currentWindow),
        currentWindow);
      const currentCaps = requireMessage(
        currentBudget.caps,
        "current Budget.caps");
      if (
        (
          currentCaps.maximumTokenCount !== undefined &&
          currentUsage.spentTokens + currentUsage.reservedTokens >
            currentCaps.maximumTokenCount
        ) ||
        (
          currentCaps.maximumCost !== undefined &&
          currentUsage.spentCostMicros + currentUsage.reservedCostMicros >
            currentCaps.maximumCost.amountMicros
        )
      ) {
        throw new DurableLedgerInvariantError(
          "Budget aggregate exceeds its current cap");
      }
      bindings.push({
        budgetUid: budget.budgetUid,
        budgetRevisionCount: budget.revisionCount,
        windowKey: Uint8Array.from(row.window_key),
        reservationSha256: Uint8Array.from(row.reservation_sha256),
      });
    }
    if (
      !bytesEqual(
        br.liveBudgetReservationSetDigestInsideTransaction(ctx.database, lease.turnUid!),
        expected.setSha256)
    ) {
      throw new DurableLedgerInvariantError(
        "ExecutionLease Budget reservation set is incomplete");
    }
    const aggregateBindings =
      validateExecutionLeaseAggregateAdmission(ctx.database, 
        lease,
        planRow,
        caps,
        admittedAt);
    return {
      bindings,
      aggregateBindings,
      ...(planRow.pricing_basis_sha256 === null
        ? {}
        : {
          pricingBasisSha256: Uint8Array.from(
            planRow.pricing_basis_sha256),
        }),
    };
  }

export function lgcValidateBudgetScopeTopology(
  ctx: lgcCtx,
  draft: BudgetDraft,
): void {
    const scope = requireMessage(draft.scope, "BudgetDraft.scope");
    if (scope.container.case === "spaceUid") {
      const space = lgcFindSpace(ctx, scope.container.value);
      if (space === undefined || space.status !== SpaceStatus.ACTIVE) {
        throw new DurableLedgerInvariantError(
          "Budget Space scope must name an active Space");
      }
    }
    if (scope.participantUid === undefined) return;
    const participantExists = scope.container.case === "spaceUid"
      ? ctx.database.query(
        `SELECT 1 FROM space_participants
         WHERE space_uid = ? AND participant_uid = ?`).get(scope.container.value, scope.participantUid) !== null
      : ctx.database.query(
        "SELECT 1 FROM participants WHERE participant_uid = ?").get(scope.participantUid) !== null;
    if (!participantExists) {
      throw new DurableLedgerInvariantError(
        "Budget participant is invalid for its scope");
    }
  }

export function lgcReplanLiveBudgetReservationsInsideTransaction(
  ctx: lgcCtx,
  previous: Budget,
  current: Budget,
  changeSeq: Uint8Array,
  replannedAt: MessageShape<typeof TimestampSchema>,
  consumedControls: Map<
      string,
      BudgetConsumedLeaseSupersessionControl
    >,
  resolveConsumedControl:
      | ((executionLeaseUid: string) =>
        BudgetConsumedLeaseSupersessionControl | undefined)
      | undefined,
  retiredAskCommits: RetiredAgentTurnAskCommit[],
): void {
    const rows = ctx.database.query(
      `SELECT reservation.turn_uid, reservation.dispatch_uid,
              reservation.budget_revision_count, reservation.window_key,
              reservation.reservation_sha256, reservation.admitted_at,
              reservation.total_token_count,
              reservation.remaining_token_count,
              reservation.cost_currency_ref,
              reservation.total_cost_micros,
              reservation.remaining_cost_micros,
              component.base_token_count,
              component.allowance_token_count,
              component.base_cost_micros,
              component.allowance_cost_micros,
              window.kind, window.spent_token_count,
              window.reserved_token_count, window.spent_cost_micros,
              window.reserved_cost_micros
       FROM budget_reservations AS reservation
       JOIN budget_windows AS window
         ON window.budget_uid = reservation.budget_uid
        AND window.window_key = reservation.window_key
       LEFT JOIN budget_override_reservation_components AS component
         ON component.budget_uid = reservation.budget_uid
        AND component.turn_uid = reservation.turn_uid
        AND component.budget_revision_count = reservation.budget_revision_count
        AND component.window_key = reservation.window_key
        AND component.reservation_sha256 = reservation.reservation_sha256
       WHERE reservation.budget_uid = ?
         AND reservation.released_at IS NULL
       ORDER BY reservation.window_key, reservation.admitted_at,
                reservation.dispatch_uid, reservation.turn_uid`).all(current.budgetUid) as Array<{
      turn_uid: string;
      dispatch_uid: string;
      budget_revision_count: number;
      window_key: SQLiteBlob;
      reservation_sha256: SQLiteBlob;
      admitted_at: SQLiteBlob;
      total_token_count: SQLiteBlob | null;
      remaining_token_count: SQLiteBlob | null;
      cost_currency_ref: string | null;
      total_cost_micros: SQLiteBlob | null;
      remaining_cost_micros: SQLiteBlob | null;
      base_token_count: SQLiteBlob | null;
      allowance_token_count: SQLiteBlob | null;
      base_cost_micros: SQLiteBlob | null;
      allowance_cost_micros: SQLiteBlob | null;
      kind: number;
      spent_token_count: SQLiteBlob;
      reserved_token_count: SQLiteBlob;
      spent_cost_micros: SQLiteBlob | null;
      reserved_cost_micros: SQLiteBlob | null;
    }>;
    if (rows.length === 0) {
      throw new DurableLedgerInvariantError(
        "Budget cap replan requires live reservations");
    }
    const componentAware = rows.some((row) =>
      row.base_token_count !== null || row.base_cost_micros !== null
    );
    const rolling = rows.every(
      ({ kind }) => kind === BudgetWindowKind.ROLLING);
    if (
      !rolling &&
      rows.some(({ kind }) => kind === BudgetWindowKind.ROLLING)
    ) {
      throw new DurableLedgerInvariantError(
        "Budget cap replan mixes rolling and concrete reservations");
    }
    if (rolling) {
      rows.sort((left, right) =>
        Buffer.compare(left.admitted_at, right.admitted_at) ||
        left.dispatch_uid.localeCompare(right.dispatch_uid) ||
        left.turn_uid.localeCompare(right.turn_uid)
      );
    }
    const currentCaps = requireMessage(current.caps, "current Budget.caps");
    if (
      !usageCapsStrictlyDecrease(
        requireMessage(previous.caps, "previous Budget.caps"),
        currentCaps)
    ) {
      throw new DurableLedgerInvariantError(
        "Budget cap replan is not a strict component-wise decrease");
    }
    const tokenPresent = currentCaps.maximumTokenCount !== undefined;
    const costPresent = currentCaps.maximumCost !== undefined;
    const currencyRef = currentCaps.maximumCost?.currencyRef;
    const rollingUsage = rolling
      ? (() => {
        const window = rollingConcreteWindowAt(current, replannedAt);
        return budgetUsageForAdmission(ctx.database, 
          current,
          budgetWindowDigest(window),
          window);
      })()
      : undefined;
    const rollingAllowanceSpent = rolling
      ? budgetOverrideAllowanceConsumedInsideTransaction(ctx.database, 
        current.budgetUid,
        {
          startsExclusive: requireMessage(
            rollingConcreteWindowAt(current, replannedAt).startsAt,
            "rolling Budget replan start"),
          endsInclusive: requireMessage(
            rollingConcreteWindowAt(current, replannedAt).endsAt,
            "rolling Budget replan end"),
          beforeChangeSeq: changeSeq,
        })
      : undefined;
    if (
      rolling &&
      (
        rollingAllowanceSpent!.tokens > rollingUsage!.spentTokens ||
        rollingAllowanceSpent!.cost > rollingUsage!.spentCostMicros
      )
    ) {
      throw new DurableLedgerInvariantError(
        "rolling Budget override consumption exceeds window spend");
    }
    const rollingBaseSpentTokens = !rolling
      ? undefined
      : rollingUsage!.spentTokens - rollingAllowanceSpent!.tokens;
    const rollingBaseSpentCost = !rolling
      ? undefined
      : rollingUsage!.spentCostMicros - rollingAllowanceSpent!.cost;
    let rollingBaseExcessTokens = !rolling || !tokenPresent
      ? 0n
      : rollingBaseSpentTokens! > currentCaps.maximumTokenCount!
      ? rollingBaseSpentTokens! - currentCaps.maximumTokenCount!
      : 0n;
    let rollingBaseExcessCost = !rolling || !costPresent
      ? 0n
      : rollingBaseSpentCost! > currentCaps.maximumCost!.amountMicros
      ? rollingBaseSpentCost! - currentCaps.maximumCost!.amountMicros
      : 0n;
    let rollingAvailableTokens = !rolling || !tokenPresent
      ? undefined
      : currentCaps.maximumTokenCount! > rollingBaseSpentTokens!
      ? currentCaps.maximumTokenCount! - rollingBaseSpentTokens!
      : 0n;
    let rollingAvailableCost = !rolling || !costPresent
      ? undefined
      : currentCaps.maximumCost!.amountMicros >
          rollingBaseSpentCost!
      ? currentCaps.maximumCost!.amountMicros -
        rollingBaseSpentCost!
      : 0n;
    const windows = new Map<string, {
      readonly windowKey: Uint8Array;
      readonly oldReservedTokens: bigint;
      readonly oldReservedCost: bigint | undefined;
      availableTokens: bigint | undefined;
      availableCost: bigint | undefined;
      baseExcessTokens: bigint;
      baseExcessCost: bigint;
      releasedTokens: bigint;
      releasedCost: bigint;
    }>();
    const reservationPlans: Array<{
      readonly row: typeof rows[number];
      readonly oldRemainingTokens: bigint | undefined;
      readonly newRemainingTokens: bigint | undefined;
      readonly releasedTokens: bigint;
      readonly oldRemainingCost: bigint | undefined;
      readonly newRemainingCost: bigint | undefined;
      readonly releasedCost: bigint;
      readonly oldBaseTokens: bigint;
      readonly newBaseTokens: bigint;
      readonly oldAllowanceTokens: bigint;
      readonly newAllowanceTokens: bigint;
      readonly oldBaseCost: bigint;
      readonly newBaseCost: bigint;
      readonly oldAllowanceCost: bigint;
      readonly newAllowanceCost: bigint;
      readonly overrideBacked: boolean;
      readonly adjustmentDigest?: Uint8Array;
    }> = [];
    for (const row of rows) {
      if (
        (row.remaining_token_count !== null) !== tokenPresent ||
        (row.remaining_cost_micros !== null) !== costPresent ||
        row.cost_currency_ref !== (currencyRef ?? null) ||
        (row.spent_cost_micros !== null) !== costPresent ||
        (row.reserved_cost_micros !== null) !== costPresent
      ) {
        throw new DurableLedgerInvariantError(
          "Budget cap replan reservation components are inconsistent");
      }
      const windowIdentity = Buffer.from(row.window_key).toString("hex");
      let window = windows.get(windowIdentity);
      if (window === undefined) {
        const spentTokens = decodeSequence(row.spent_token_count);
        const spentCost = row.spent_cost_micros === null
          ? undefined
          : decodeSequence(row.spent_cost_micros);
        const allowanceSpent = budgetOverrideAllowanceConsumedInsideTransaction(ctx.database, 
            current.budgetUid,
            { windowKey: row.window_key, beforeChangeSeq: changeSeq });
        if (
          allowanceSpent.tokens > spentTokens ||
          allowanceSpent.cost > (spentCost ?? 0n)
        ) {
          throw new DurableLedgerInvariantError(
            "Budget override consumption exceeds its window spend");
        }
        const baseSpentTokens = spentTokens - allowanceSpent.tokens;
        const baseSpentCost = spentCost === undefined
          ? undefined
          : spentCost - allowanceSpent.cost;
        window = {
          windowKey: Uint8Array.from(row.window_key),
          oldReservedTokens: decodeSequence(row.reserved_token_count),
          oldReservedCost: row.reserved_cost_micros === null
            ? undefined
            : decodeSequence(row.reserved_cost_micros),
          availableTokens: currentCaps.maximumTokenCount === undefined
            ? undefined
            : currentCaps.maximumTokenCount > baseSpentTokens
            ? currentCaps.maximumTokenCount - baseSpentTokens
            : 0n,
          availableCost: currentCaps.maximumCost === undefined
            ? undefined
            : currentCaps.maximumCost.amountMicros > baseSpentCost!
            ? currentCaps.maximumCost.amountMicros - baseSpentCost!
            : 0n,
          baseExcessTokens: currentCaps.maximumTokenCount === undefined ||
              baseSpentTokens <= currentCaps.maximumTokenCount
            ? 0n
            : baseSpentTokens - currentCaps.maximumTokenCount,
          baseExcessCost: currentCaps.maximumCost === undefined ||
              baseSpentCost! <= currentCaps.maximumCost.amountMicros
            ? 0n
            : baseSpentCost! - currentCaps.maximumCost.amountMicros,
          releasedTokens: 0n,
          releasedCost: 0n,
        };
        windows.set(windowIdentity, window);
      } else if (
        window.oldReservedTokens !== decodeSequence(row.reserved_token_count) ||
        window.oldReservedCost !== (
          row.reserved_cost_micros === null
            ? undefined
            : decodeSequence(row.reserved_cost_micros)
        )
      ) {
        throw new DurableLedgerInvariantError(
          "Budget cap replan window projection is inconsistent");
      }
      const oldRemainingTokens = row.remaining_token_count === null
        ? undefined
        : decodeSequence(row.remaining_token_count);
      const oldRemainingCost = row.remaining_cost_micros === null
        ? undefined
        : decodeSequence(row.remaining_cost_micros);
      const overrideFunding = budgetOverrideFundingStateBeforeInsideTransaction(ctx.database,
        current.budgetUid, row.turn_uid, row.budget_revision_count, row.window_key, row.reservation_sha256, changeSeq);
      const funding = overrideFunding === undefined
        ? {
          baseRemainingTokens: oldRemainingTokens ?? 0n,
          allowanceRemainingTokens: 0n,
          baseRemainingCost: oldRemainingCost ?? 0n,
          allowanceRemainingCost: 0n,
        }
        : {
          baseRemainingTokens: overrideFunding.baseTokens ?? 0n,
          allowanceRemainingTokens: overrideFunding.allowanceTokens ?? 0n,
          baseRemainingCost: overrideFunding.baseCost ?? 0n,
          allowanceRemainingCost: overrideFunding.allowanceCost ?? 0n,
        };
      if (
        (oldRemainingTokens ?? 0n) !==
          funding.baseRemainingTokens + funding.allowanceRemainingTokens ||
        (oldRemainingCost ?? 0n) !==
          funding.baseRemainingCost + funding.allowanceRemainingCost
      ) {
        throw new DurableLedgerInvariantError(
          "Budget override funding state conflicts with reservation remainder");
      }
      const availableTokens = rolling
        ? rollingAvailableTokens
        : window.availableTokens;
      const availableCost = rolling
        ? rollingAvailableCost
        : window.availableCost;
      const allowanceReductionTokens = bigintMinimum(
        funding.allowanceRemainingTokens,
        rolling ? rollingBaseExcessTokens : window.baseExcessTokens);
      const allowanceReductionCost = bigintMinimum(
        funding.allowanceRemainingCost,
        rolling ? rollingBaseExcessCost : window.baseExcessCost);
      if (rolling) {
        rollingBaseExcessTokens -= allowanceReductionTokens;
        rollingBaseExcessCost -= allowanceReductionCost;
      } else {
        window.baseExcessTokens -= allowanceReductionTokens;
        window.baseExcessCost -= allowanceReductionCost;
      }
      const retainedAllowanceTokens =
        funding.allowanceRemainingTokens - allowanceReductionTokens;
      const retainedAllowanceCost =
        funding.allowanceRemainingCost - allowanceReductionCost;
      const newRemainingTokens = oldRemainingTokens === undefined
        ? undefined
        : funding.baseRemainingTokens < availableTokens!
        ? funding.baseRemainingTokens + retainedAllowanceTokens
        : availableTokens! + retainedAllowanceTokens;
      const newRemainingCost = oldRemainingCost === undefined
        ? undefined
        : funding.baseRemainingCost < availableCost!
        ? funding.baseRemainingCost + retainedAllowanceCost
        : availableCost! + retainedAllowanceCost;
      const releasedTokens = oldRemainingTokens === undefined
        ? 0n
        : oldRemainingTokens - newRemainingTokens!;
      const releasedCost = oldRemainingCost === undefined
        ? 0n
        : oldRemainingCost - newRemainingCost!;
      if (newRemainingTokens !== undefined) {
        const retainedBase = newRemainingTokens -
          retainedAllowanceTokens;
        if (rolling) rollingAvailableTokens! -= retainedBase;
        else window.availableTokens! -= retainedBase;
      }
      if (newRemainingCost !== undefined) {
        const retainedBase = newRemainingCost -
          retainedAllowanceCost;
        if (rolling) rollingAvailableCost! -= retainedBase;
        else window.availableCost! -= retainedBase;
      }
      window.releasedTokens += releasedTokens;
      window.releasedCost += releasedCost;
      const adjustmentDigest =
        releasedTokens === 0n && releasedCost === 0n
          ? undefined
          : budgetReservationAdjustmentDigest({
            budgetUid: current.budgetUid,
            turnUid: row.turn_uid,
            revisionCount: current.revisionCount,
            changeSeq,
            budgetRevisionCount: row.budget_revision_count,
            windowKey: row.window_key,
            reservationSha256: row.reservation_sha256,
            ...(oldRemainingTokens === undefined
              ? {}
              : {
                oldRemainingTokens,
                newRemainingTokens: newRemainingTokens!,
                releasedTokens,
              }),
            ...(oldRemainingCost === undefined
              ? {}
              : {
                currencyRef: row.cost_currency_ref!,
                oldRemainingCost,
                newRemainingCost: newRemainingCost!,
                releasedCost,
              }),
          });
      reservationPlans.push({
        row,
        oldRemainingTokens,
        newRemainingTokens,
        releasedTokens,
        oldRemainingCost,
        newRemainingCost,
        releasedCost,
        oldBaseTokens: funding.baseRemainingTokens,
        newBaseTokens: (newRemainingTokens ?? 0n) - retainedAllowanceTokens,
        oldAllowanceTokens: funding.allowanceRemainingTokens,
        newAllowanceTokens: retainedAllowanceTokens,
        oldBaseCost: funding.baseRemainingCost,
        newBaseCost: (newRemainingCost ?? 0n) - retainedAllowanceCost,
        oldAllowanceCost: funding.allowanceRemainingCost,
        newAllowanceCost: retainedAllowanceCost,
        overrideBacked: overrideFunding !== undefined,
        ...(adjustmentDigest === undefined ? {} : { adjustmentDigest }),
      });
    }

    const invalidations: Array<{
      readonly executionLeaseUid: string;
      readonly plan: typeof reservationPlans[number];
      readonly priorLeaseState:
        | ExecutionLeaseState.ISSUED
        | ExecutionLeaseState.CONSUMED;
      readonly digest: Uint8Array;
      readonly supersession?: {
        readonly control: BudgetConsumedLeaseSupersessionControl;
        readonly lease: ExecutionLease;
        readonly interruption: ExecutionLeaseInterruption;
        readonly interruptionSha256: Uint8Array;
        readonly revokeRequestSha256: Uint8Array;
        readonly revokeRequestBytes: Uint8Array;
        readonly supersessionSha256: Uint8Array;
      };
    }> = [];
    for (const plan of reservationPlans) {
      const execution = ctx.database.query(
        `SELECT execution.current_execution_lease_uid,
                lease.state, lease.message,
                usage.cumulative_usage,
                binding.budget_revision_count,
                binding.window_key, binding.reservation_sha256
         FROM agent_turn_executions AS execution
         JOIN execution_leases AS lease
           ON lease.execution_lease_uid =
              execution.current_execution_lease_uid
         LEFT JOIN execution_lease_usage_state AS usage
           ON usage.execution_lease_uid = lease.execution_lease_uid
         LEFT JOIN execution_lease_budget_bindings AS binding
           ON binding.execution_lease_uid = lease.execution_lease_uid
          AND binding.budget_uid = ?
         WHERE execution.turn_uid = ?`).get(current.budgetUid, plan.row.turn_uid) as {
        current_execution_lease_uid: string;
        state: number;
        message: SQLiteBlob;
        cumulative_usage: SQLiteBlob | null;
        budget_revision_count: number | null;
        window_key: SQLiteBlob | null;
        reservation_sha256: SQLiteBlob | null;
      } | null;
      if (execution === null) continue;
      if (execution.state === ExecutionLeaseState.REVOKED) {
        if (!executionLeaseHasBudgetInvalidation(ctx.database, 
          execution.current_execution_lease_uid)) {
          throw new DurableLedgerInvariantError(
            "Budget cap replan found an unrelated revoked execution");
        }
        continue;
      }
      if (
        execution.state !== ExecutionLeaseState.ISSUED &&
        execution.state !== ExecutionLeaseState.CONSUMED
      ) {
        throw new DurableLedgerInvariantError(
          "Budget cap replan raced an active execution");
      }
      if (
        execution.budget_revision_count !==
          plan.row.budget_revision_count ||
        execution.window_key === null ||
        execution.reservation_sha256 === null ||
        !bytesEqual(execution.window_key, plan.row.window_key) ||
        !bytesEqual(
          execution.reservation_sha256,
          plan.row.reservation_sha256)
      ) {
        throw new DurableLedgerInvariantError(
          "Budget cap replan lost a current lease binding");
      }
      const lease = decodeStoredCanonical(
        ExecutionLeaseSchema,
        execution.message,
        "stored Budget replan ExecutionLease is invalid");
      validateAgentTurnLeaseShape(lease);
      const session = readRequired(ctx.database, 
        "agent_sessions",
        "agent_session_uid",
        lease.agentSessionUid!,
        AgentSessionSchema);
      const cumulative = execution.cumulative_usage === null
        ? create(TurnUsageSchema)
        : decodeStoredCanonical(
          TurnUsageSchema,
          execution.cumulative_usage,
          "stored Budget replan lease usage is invalid");
      const pricedCumulative = priceLeaseUsage(ctx.database, 
        lease,
        session,
        cumulative,
        true);
      const leaseTokens = lease.authority?.resources?.maximumTokenCount;
      const leaseCost = lease.authority?.resources?.maximumCost;
      const usedTokens =
        pricedCumulative.promptTokenCount +
        pricedCumulative.completionTokenCount;
      const remainingLeaseTokens = leaseTokens === undefined
        ? undefined
        : leaseTokens > usedTokens
        ? leaseTokens - usedTokens
        : 0n;
      const usedCost = pricedCumulative.cost?.amountMicros ?? 0n;
      const remainingLeaseCost = leaseCost === undefined
        ? undefined
        : leaseCost.amountMicros > usedCost
        ? leaseCost.amountMicros - usedCost
        : 0n;
      const widerTokens =
        plan.newRemainingTokens !== undefined &&
        remainingLeaseTokens !== undefined &&
        remainingLeaseTokens > plan.newRemainingTokens;
      const widerCost =
        plan.newRemainingCost !== undefined &&
        remainingLeaseCost !== undefined &&
        leaseCost !== undefined &&
        leaseCost.currencyRef === plan.row.cost_currency_ref &&
        remainingLeaseCost > plan.newRemainingCost;
      const consumedAtZeroAuthority =
        execution.state === ExecutionLeaseState.CONSUMED &&
        (
          (
            plan.newRemainingTokens !== undefined &&
            plan.newRemainingTokens === 0n
          ) ||
          (
            plan.newRemainingCost !== undefined &&
            plan.newRemainingCost === 0n
          )
        );
      if (!widerTokens && !widerCost && !consumedAtZeroAuthority) continue;
      const priorLeaseState = execution.state as
        | ExecutionLeaseState.ISSUED
        | ExecutionLeaseState.CONSUMED;
      const digest = executionLeaseBudgetInvalidationDigest({
        executionLeaseUid: execution.current_execution_lease_uid,
        budgetUid: current.budgetUid,
        revisionCount: current.revisionCount,
        changeSeq,
        turnUid: plan.row.turn_uid,
        budgetRevisionCount: plan.row.budget_revision_count,
        windowKey: plan.row.window_key,
        reservationSha256: plan.row.reservation_sha256,
        priorLeaseState,
        ...(plan.newRemainingTokens === undefined
          ? {}
          : { maximumAdditionalTokens: plan.newRemainingTokens }),
        ...(plan.newRemainingCost === undefined
          ? {}
          : {
            currencyRef: plan.row.cost_currency_ref!,
            maximumAdditionalCost: plan.newRemainingCost,
          }),
        invalidatedAt: replannedAt,
      });
      let supersession:
        | {
          readonly control: BudgetConsumedLeaseSupersessionControl;
          readonly lease: ExecutionLease;
          readonly interruption: ExecutionLeaseInterruption;
          readonly interruptionSha256: Uint8Array;
          readonly revokeRequestSha256: Uint8Array;
          readonly revokeRequestBytes: Uint8Array;
          readonly supersessionSha256: Uint8Array;
        }
        | undefined;
      if (priorLeaseState === ExecutionLeaseState.CONSUMED) {
        let control = consumedControls.get(
          execution.current_execution_lease_uid);
        if (control === undefined && resolveConsumedControl !== undefined) {
          try {
            control = resolveConsumedControl(
              execution.current_execution_lease_uid);
          } catch {
            throw new DurableBudgetConsumedControlUnavailableError(
              execution.current_execution_lease_uid);
          }
          if (control === undefined) {
            throw new DurableBudgetConsumedControlUnavailableError(
              execution.current_execution_lease_uid);
          }
          validateBudgetConsumedLeaseSupersessionControl(control);
          if (
            control.executionLeaseUid !==
              execution.current_execution_lease_uid
          ) {
            throw new DurableLedgerInvariantError(
              "resolved Budget supersession control names another lease");
          }
          consumedControls.set(control.executionLeaseUid, control);
        }
        if (
          control === undefined ||
          !validInterruptionGrace(replannedAt, control.forceAt)
        ) {
          throw new DurableLedgerInvariantError(
            "Budget cap replan consumed execution lacks exact control");
        }
        const generation = lgcFindExecutionLeaseWorkerGeneration(ctx, 
          execution.current_execution_lease_uid);
        if (generation !== control.workerGeneration) {
          throw new DurableLedgerInvariantError(
            "Budget cap replan consumed execution generation conflicts");
        }
        const turn = readRequired(ctx.database, 
          "turns",
          "turn_uid",
          lease.turnUid!,
          TurnSchema);
        if (
          turn.status !== TurnStatus.RUNNING ||
          (
            session.state !== AgentSessionState.RUNNING &&
            session.state !== AgentSessionState.WAITING_ASK
          )
        ) {
          throw new DurableLedgerInvariantError(
            "Budget cap replan consumed execution is not running");
        }
        const revokeRequest = create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: lease.executionLeaseUid,
          reasonRef: "budget_cap_decreased",
        });
        const revokeRequestBytes = canonicalProtoBytes(
          RevokeExecutionLeaseRequestSchema,
          revokeRequest);
        const revokeRequestSha256 = createHash("sha256")
          .update(revokeRequestBytes)
          .digest();
        const interruption = create(ExecutionLeaseInterruptionSchema, {
          lease,
          state: ExecutionLeaseState.REVOKED,
          reasonRef: "budget_cap_decreased",
          workerGeneration: control.workerGeneration,
          forceAt: clone(TimestampSchema, control.forceAt),
        });
        const interruptionBytes = canonicalProtoBytes(
          ExecutionLeaseInterruptionSchema,
          interruption);
        const interruptionSha256 = createHash("sha256")
          .update(interruptionBytes)
          .digest();
        supersession = {
          control,
          lease,
          interruption,
          interruptionSha256,
          revokeRequestSha256,
          revokeRequestBytes,
          supersessionSha256: budgetConsumedLeaseSupersessionDigest({
            executionLeaseUid: lease.executionLeaseUid,
            budgetUid: current.budgetUid,
            revisionCount: current.revisionCount,
            invalidationSha256: digest,
            workerGeneration: control.workerGeneration,
            interruptionSha256,
            requestedAt: replannedAt,
          }),
        };
      }
      invalidations.push({
        executionLeaseUid: execution.current_execution_lease_uid,
        plan,
        priorLeaseState,
        digest,
        ...(supersession === undefined ? {} : { supersession }),
      });
    }
    const consumedInvalidationUids = new Set(
      invalidations
        .filter(({ priorLeaseState }) =>
          priorLeaseState === ExecutionLeaseState.CONSUMED
        )
        .map(({ executionLeaseUid }) => executionLeaseUid));
    if (
      consumedInvalidationUids.size !== consumedControls.size ||
      [...consumedControls.keys()].some((executionLeaseUid) =>
        !consumedInvalidationUids.has(executionLeaseUid)
      )
    ) {
      throw new DurableLedgerInvariantError(
        "Budget cap replan consumed controls do not match affected leases");
    }
    const intelligenceChildren = intelligenceReplan.planChildren(ctx.database,
      current.budgetUid, current.revisionCount, changeSeq,
      replannedAt, reservationPlans);
    const adjustmentPlans = reservationPlans.filter(
      (plan): plan is typeof plan & { readonly adjustmentDigest: Uint8Array } =>
        plan.adjustmentDigest !== undefined);
    const adjustmentSetSha256 = budgetReplanChildSetDigest(
      "spaces.budget-replan-adjustment-set.v1",
      adjustmentPlans.map(({ adjustmentDigest }) => adjustmentDigest));
    const invalidationSetSha256 = intelligenceChildren.invalidationSetDigest(invalidations.map(({ digest }) => digest));
    const replanSha256 = budgetCapReplanDigest({
      budgetUid: current.budgetUid,
      previousRevisionCount: previous.revisionCount,
      revisionCount: current.revisionCount,
      changeSeq,
      policyRevisionSha256: componentAware
        ? BUDGET_REPLAN_POLICY_V36_SHA256
        : rolling
        ? BUDGET_REPLAN_POLICY_V34_SHA256
        : BUDGET_REPLAN_POLICY_V31_SHA256,
      adjustmentSetSha256,
      invalidationSetSha256,
      replannedAt,
    });
    ctx.database.query(
      `INSERT INTO budget_cap_replans(
         budget_uid, revision_count, previous_revision_count, change_seq,
         policy_revision_sha256, adjusted_reservation_set_sha256,
         invalidated_lease_set_sha256, replanned_at, replan_sha256
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      current.budgetUid,
      current.revisionCount,
      previous.revisionCount,
      changeSeq,
      componentAware
        ? BUDGET_REPLAN_POLICY_V36_SHA256
        : rolling
        ? BUDGET_REPLAN_POLICY_V34_SHA256
        : BUDGET_REPLAN_POLICY_V31_SHA256,
      adjustmentSetSha256,
      invalidationSetSha256,
      canonicalProtoBytes(TimestampSchema, replannedAt),
      replanSha256);
    intelligenceChildren.insert();
    for (const plan of adjustmentPlans) {
      ctx.database.query(
        `INSERT INTO budget_reservation_adjustments(
           budget_uid, turn_uid, revision_count, change_seq,
           budget_revision_count, window_key, reservation_sha256,
           old_remaining_token_count, new_remaining_token_count,
           released_token_count, cost_currency_ref,
           old_remaining_cost_micros, new_remaining_cost_micros,
           released_cost_micros, adjustment_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        current.budgetUid,
        plan.row.turn_uid,
        current.revisionCount,
        changeSeq,
        plan.row.budget_revision_count,
        plan.row.window_key,
        plan.row.reservation_sha256,
        plan.oldRemainingTokens === undefined
          ? null
          : encodeSequence(plan.oldRemainingTokens),
        plan.newRemainingTokens === undefined
          ? null
          : encodeSequence(plan.newRemainingTokens),
        encodeSequence(plan.releasedTokens),
        plan.row.cost_currency_ref,
        plan.oldRemainingCost === undefined
          ? null
          : encodeSequence(plan.oldRemainingCost),
        plan.newRemainingCost === undefined
          ? null
          : encodeSequence(plan.newRemainingCost),
        encodeSequence(plan.releasedCost),
        plan.adjustmentDigest);
      if (plan.overrideBacked) {
        const componentAdjustmentSha256 =
          budgetOverrideComponentAdjustmentDigest({
            budgetUid: current.budgetUid,
            turnUid: plan.row.turn_uid,
            revisionCount: current.revisionCount,
            changeSeq,
            ...(plan.oldRemainingTokens === undefined
              ? {}
              : {
                oldBaseTokens: plan.oldBaseTokens,
                newBaseTokens: plan.newBaseTokens,
                oldAllowanceTokens: plan.oldAllowanceTokens,
                newAllowanceTokens: plan.newAllowanceTokens,
              }),
            ...(plan.oldRemainingCost === undefined
              ? {}
              : {
                currencyRef: plan.row.cost_currency_ref!,
                oldBaseCost: plan.oldBaseCost,
                newBaseCost: plan.newBaseCost,
                oldAllowanceCost: plan.oldAllowanceCost,
                newAllowanceCost: plan.newAllowanceCost,
              }),
          });
        ctx.database.query(
          `INSERT INTO budget_override_component_adjustments(
             budget_uid, turn_uid, revision_count, change_seq,
             old_base_token_count, new_base_token_count,
             old_allowance_token_count, new_allowance_token_count,
             cost_currency_ref, old_base_cost_micros,
             new_base_cost_micros, old_allowance_cost_micros,
             new_allowance_cost_micros, adjustment_sha256
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          current.budgetUid,
          plan.row.turn_uid,
          current.revisionCount,
          changeSeq,
          plan.oldRemainingTokens === undefined
            ? null
            : encodeSequence(plan.oldBaseTokens),
          plan.newRemainingTokens === undefined
            ? null
            : encodeSequence(plan.newBaseTokens),
          plan.oldRemainingTokens === undefined
            ? null
            : encodeSequence(plan.oldAllowanceTokens),
          plan.newRemainingTokens === undefined
            ? null
            : encodeSequence(plan.newAllowanceTokens),
          plan.oldRemainingCost === undefined
            ? null
            : plan.row.cost_currency_ref,
          plan.oldRemainingCost === undefined
            ? null
            : encodeSequence(plan.oldBaseCost),
          plan.newRemainingCost === undefined
            ? null
            : encodeSequence(plan.newBaseCost),
          plan.oldRemainingCost === undefined
            ? null
            : encodeSequence(plan.oldAllowanceCost),
          plan.newRemainingCost === undefined
            ? null
            : encodeSequence(plan.newAllowanceCost),
          componentAdjustmentSha256);
      }
    }
    for (const invalidation of invalidations.sort((left, right) =>
      left.executionLeaseUid.localeCompare(right.executionLeaseUid)
    )) {
      const plan = invalidation.plan;
      ctx.database.query(
        `INSERT INTO execution_lease_budget_invalidations(
           execution_lease_uid, budget_uid, revision_count, change_seq,
           turn_uid, budget_revision_count, window_key, reservation_sha256,
           prior_lease_state, maximum_additional_token_count,
           cost_currency_ref, maximum_additional_cost_micros,
           invalidated_at, invalidation_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        invalidation.executionLeaseUid,
        current.budgetUid,
        current.revisionCount,
        changeSeq,
        plan.row.turn_uid,
        plan.row.budget_revision_count,
        plan.row.window_key,
        plan.row.reservation_sha256,
        invalidation.priorLeaseState,
        plan.newRemainingTokens === undefined
          ? null
          : encodeSequence(plan.newRemainingTokens),
        plan.row.cost_currency_ref,
        plan.newRemainingCost === undefined
          ? null
          : encodeSequence(plan.newRemainingCost),
        canonicalProtoBytes(TimestampSchema, replannedAt),
        invalidation.digest);
      if (invalidation.supersession !== undefined) {
        const supersession = invalidation.supersession;
        const session = readRequired(ctx.database, 
          "agent_sessions",
          "agent_session_uid",
          supersession.lease.agentSessionUid!,
          AgentSessionSchema);
        const retiredAsk =
          lgcRetireAgentTurnAskForInterruptionInsideTransaction(ctx, 
            supersession.lease,
            session,
            supersession.control.workerGeneration,
            "budget_cap_decreased",
            undefined,
            replannedAt,
            timestampDate(replannedAt, "Budget supersession cutoff"),
            AgentSessionState.RUNNING);
        if (
          retiredAsk.envelope !== undefined &&
          retiredAsk.attentionSequence !== undefined
        ) {
          retiredAskCommits.push({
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
           ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          invalidation.executionLeaseUid,
          ExecutionLeaseState.CONSUMED,
          ExecutionLeaseState.REVOKED,
          "budget_cap_decreased",
          supersession.revokeRequestSha256,
          supersession.revokeRequestBytes,
          encodeSequence(supersession.control.workerGeneration),
          canonicalProtoBytes(
            TimestampSchema,
            supersession.control.forceAt),
          supersession.interruptionSha256,
          canonicalProtoBytes(
            ExecutionLeaseInterruptionSchema,
            supersession.interruption),
          canonicalProtoBytes(TimestampSchema, replannedAt),
          retiredAsk.askUid ?? null);
        ctx.database.query(
          `INSERT INTO budget_consumed_lease_supersessions(
             execution_lease_uid, budget_uid, revision_count,
             invalidation_sha256, worker_generation,
             interruption_sha256, requested_at, supersession_sha256
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
          invalidation.executionLeaseUid,
          current.budgetUid,
          current.revisionCount,
          invalidation.digest,
          encodeSequence(supersession.control.workerGeneration),
          supersession.interruptionSha256,
          canonicalProtoBytes(TimestampSchema, replannedAt),
          supersession.supersessionSha256);
      }
      const revoked = ctx.database.query(
        `UPDATE execution_leases SET state = ?
         WHERE execution_lease_uid = ? AND state = ?`).run(
        ExecutionLeaseState.REVOKED,
        invalidation.executionLeaseUid,
        invalidation.priorLeaseState);
      if (revoked.changes !== 1) {
        throw new DurableLedgerInvariantError(
          "Budget cap replan lost an affected lease CAS");
      }
    }
    for (const plan of adjustmentPlans) {
      const changed = ctx.database.query(
        `UPDATE budget_reservations
         SET remaining_token_count = ?, remaining_cost_micros = ?
         WHERE budget_uid = ? AND turn_uid = ?
           AND remaining_token_count IS ?
           AND remaining_cost_micros IS ?
           AND released_at IS NULL`).run(
        plan.newRemainingTokens === undefined
          ? null
          : encodeSequence(plan.newRemainingTokens),
        plan.newRemainingCost === undefined
          ? null
          : encodeSequence(plan.newRemainingCost),
        current.budgetUid,
        plan.row.turn_uid,
        plan.oldRemainingTokens === undefined
          ? null
          : encodeSequence(plan.oldRemainingTokens),
        plan.oldRemainingCost === undefined
          ? null
          : encodeSequence(plan.oldRemainingCost));
      if (changed.changes !== 1) {
        throw new DurableLedgerInvariantError(
          "Budget cap replan lost a reservation projection CAS");
      }
    }
    for (const window of windows.values()) {
      if (window.releasedTokens === 0n && window.releasedCost === 0n) {
        continue;
      }
      if (
        window.releasedTokens > window.oldReservedTokens ||
        (
          window.oldReservedCost !== undefined &&
          window.releasedCost > window.oldReservedCost
        )
      ) {
        throw new DurableLedgerInvariantError(
          "Budget cap replan exceeds a window hold");
      }
      const changed = ctx.database.query(
        `UPDATE budget_windows
         SET reserved_token_count = ?, reserved_cost_micros = ?,
             updated_change_seq = ?
         WHERE budget_uid = ? AND window_key = ?
           AND reserved_token_count = ?
           AND reserved_cost_micros IS ?`).run(
        encodeSequence(
          window.oldReservedTokens - window.releasedTokens),
        window.oldReservedCost === undefined
          ? null
          : encodeSequence(window.oldReservedCost - window.releasedCost),
        changeSeq,
        current.budgetUid,
        window.windowKey,
        encodeSequence(window.oldReservedTokens),
        window.oldReservedCost === undefined
          ? null
          : encodeSequence(window.oldReservedCost));
      if (changed.changes !== 1) {
        throw new DurableLedgerInvariantError(
          "Budget cap replan lost a window projection CAS");
      }
    }
  }

export function lgcValidateBudgetCapReplansInsideTransaction(
  ctx: lgcCtx,
): void {
    const lifecycleState = ctx.database.query(
      `SELECT minimum_change_seq
       FROM budget_binding_lifecycle_schema_state
       WHERE singleton = 1`).get() as { minimum_change_seq: SQLiteBlob } | null;
    if (lifecycleState === null) {
      throw new DurableLedgerInvariantError(
        "Budget binding lifecycle schema state is missing");
    }
    const replans = ctx.database.query(
      `SELECT replan.budget_uid, replan.revision_count,
              replan.previous_revision_count, replan.change_seq,
              replan.policy_revision_sha256,
              replan.adjusted_reservation_set_sha256,
              replan.invalidated_lease_set_sha256,
              replan.replanned_at, replan.replan_sha256,
              current.change_seq AS revision_change_seq,
              current.message AS current_budget_message,
              previous.message AS previous_budget_message
       FROM budget_cap_replans AS replan
       JOIN budget_revisions AS current
         ON current.budget_uid = replan.budget_uid
        AND current.revision_count = replan.revision_count
       JOIN budget_revisions AS previous
         ON previous.budget_uid = replan.budget_uid
        AND previous.revision_count = replan.previous_revision_count
       ORDER BY replan.budget_uid, replan.revision_count`).all() as Array<{
      budget_uid: string;
      revision_count: number;
      previous_revision_count: number;
      change_seq: SQLiteBlob;
      policy_revision_sha256: SQLiteBlob;
      adjusted_reservation_set_sha256: SQLiteBlob;
      invalidated_lease_set_sha256: SQLiteBlob;
      replanned_at: SQLiteBlob;
      replan_sha256: SQLiteBlob;
      revision_change_seq: SQLiteBlob;
      current_budget_message: SQLiteBlob;
      previous_budget_message: SQLiteBlob;
    }>;
    for (const replan of replans) {
      const exactInvalidationPopulation =
        decodeSequence(replan.change_seq) >
          decodeSequence(lifecycleState.minimum_change_seq);
      const replannedAt = decodeStoredCanonical(
        TimestampSchema,
        replan.replanned_at,
        "stored Budget cap replan time is invalid");
      const previous = decodeStoredCanonical(
        BudgetSchema,
        replan.previous_budget_message,
        "stored Budget cap replan predecessor is invalid");
      const current = decodeStoredCanonical(
        BudgetSchema,
        replan.current_budget_message,
        "stored Budget cap replan revision is invalid");
      const previousCaps = requireMessage(
        previous.caps,
        "previous Budget replan caps");
      const currentCaps = requireMessage(
        current.caps,
        "current Budget replan caps");
      const rolling =
        current.window?.kind === BudgetWindowKind.ROLLING;
      const componentAwarePolicy = bytesEqual(
        replan.policy_revision_sha256,
        BUDGET_REPLAN_POLICY_V36_SHA256);
      if (
        replan.revision_count !== replan.previous_revision_count + 1 ||
        previous.revisionCount !== replan.previous_revision_count ||
        current.revisionCount !== replan.revision_count ||
        !bytesEqual(replan.change_seq, replan.revision_change_seq) ||
        !bytesEqual(
          replan.policy_revision_sha256,
          componentAwarePolicy
            ? BUDGET_REPLAN_POLICY_V36_SHA256
            : rolling
            ? BUDGET_REPLAN_POLICY_V34_SHA256
            : BUDGET_REPLAN_POLICY_V31_SHA256) ||
        !usageCapsStrictlyDecrease(previousCaps, currentCaps)
      ) {
        throw new DurableLedgerInvariantError(
          "stored Budget cap replan revision is inconsistent");
      }
      const historicalCharges = ctx.database.query(
        `SELECT window_key, occurred_seconds, occurred_nanos,
                token_delta, token_delta_negative,
                cost_currency_ref, cost_delta_micros, cost_delta_negative
         FROM budget_charge_entries
         WHERE budget_uid = ? AND change_seq < ?
         ORDER BY change_seq, turn_uid, revision_count`).all(replan.budget_uid, replan.change_seq) as Array<{
        window_key: SQLiteBlob;
        occurred_seconds: number;
        occurred_nanos: number;
        token_delta: SQLiteBlob;
        token_delta_negative: number;
        cost_currency_ref: string | null;
        cost_delta_micros: SQLiteBlob | null;
        cost_delta_negative: number;
      }>;
      const spentByWindow = new Map<string, {
        tokens: bigint;
        cost: bigint;
      }>();
      const rollingWindow = rolling
        ? rollingConcreteWindowAt(current, replannedAt)
        : undefined;
      const rollingStarts = rollingWindow?.startsAt === undefined
        ? undefined
        : timestampScalar(
          rollingWindow.startsAt,
          "rolling replan window starts_at");
      const rollingEnds = rollingWindow?.endsAt === undefined
        ? undefined
        : timestampScalar(
          rollingWindow.endsAt,
          "rolling replan window ends_at");
      for (const charge of historicalCharges) {
        const occurred = BigInt(charge.occurred_seconds) * 1_000_000_000n +
          BigInt(charge.occurred_nanos);
        if (
          rolling &&
          (occurred <= rollingStarts! || occurred > rollingEnds!)
        ) {
          continue;
        }
        const key = rolling
          ? "rolling"
          : Buffer.from(charge.window_key).toString("hex");
        const spent = spentByWindow.get(key) ?? {
          tokens: 0n,
          cost: 0n,
        };
        spent.tokens += signedEntryValue(
          charge.token_delta,
          charge.token_delta_negative);
        spent.cost += charge.cost_delta_micros === null
          ? 0n
          : signedEntryValue(
            charge.cost_delta_micros,
            charge.cost_delta_negative);
        spentByWindow.set(key, spent);
      }
      const historicalReservations = ctx.database.query(
        `SELECT reservation.turn_uid, reservation.dispatch_uid,
                reservation.budget_revision_count,
                reservation.window_key, reservation.reservation_sha256,
                reservation.admitted_at, reservation.total_token_count,
                reservation.cost_currency_ref,
                reservation.total_cost_micros,
                component.base_token_count,
                component.allowance_token_count,
                component.base_cost_micros,
                component.allowance_cost_micros
         FROM budget_reservations AS reservation
         LEFT JOIN budget_override_reservation_components AS component
           ON component.budget_uid = reservation.budget_uid AND component.turn_uid = reservation.turn_uid
          AND component.budget_revision_count = reservation.budget_revision_count AND component.window_key = reservation.window_key AND component.reservation_sha256 = reservation.reservation_sha256
         WHERE reservation.budget_uid = ?
           AND reservation.created_change_seq < ?
           AND (
             reservation.released_change_seq IS NULL
             OR reservation.released_change_seq > ?
           )
         ORDER BY reservation.window_key, reservation.admitted_at,
                  reservation.dispatch_uid, reservation.turn_uid`).all(
        replan.budget_uid,
        replan.change_seq,
        replan.change_seq) as Array<{
        turn_uid: string;
        dispatch_uid: string;
        budget_revision_count: number;
        window_key: SQLiteBlob;
        reservation_sha256: SQLiteBlob;
        admitted_at: SQLiteBlob;
        total_token_count: SQLiteBlob | null;
        cost_currency_ref: string | null;
        total_cost_micros: SQLiteBlob | null;
        base_token_count: SQLiteBlob | null;
        allowance_token_count: SQLiteBlob | null;
        base_cost_micros: SQLiteBlob | null;
        allowance_cost_micros: SQLiteBlob | null;
      }>;
      const historicalComponentAware = historicalReservations.some(
        (reservation) =>
          reservation.base_token_count !== null ||
          reservation.base_cost_micros !== null);
      if (componentAwarePolicy !== historicalComponentAware) {
        throw new DurableLedgerInvariantError(
          "stored Budget cap replan policy does not match override population");
      }
      if (rolling) {
        historicalReservations.sort((left, right) =>
          Buffer.compare(left.admitted_at, right.admitted_at) ||
          left.dispatch_uid.localeCompare(right.dispatch_uid) ||
          left.turn_uid.localeCompare(right.turn_uid)
        );
      }
      const expectedAdjustments = new Map<string, {
        oldTokens: bigint | undefined;
        newTokens: bigint | undefined;
        releasedTokens: bigint;
        oldCost: bigint | undefined;
        newCost: bigint | undefined;
        releasedCost: bigint;
        overrideFunding?: {
          oldBaseTokens: bigint;
          newBaseTokens: bigint;
          oldAllowanceTokens: bigint;
          newAllowanceTokens: bigint;
          oldBaseCost: bigint;
          newBaseCost: bigint;
          oldAllowanceCost: bigint;
          newAllowanceCost: bigint;
        };
      }>();
      const expectedReservationStates = new Map<string, {
        readonly reservation: typeof historicalReservations[number];
        readonly newTokens: bigint | undefined;
        readonly newCost: bigint | undefined;
      }>();
      const availableByWindow = new Map<string, {
        tokens: bigint | undefined;
        cost: bigint | undefined;
        excessTokens: bigint;
        excessCost: bigint;
      }>();
      for (const reservation of historicalReservations) {
        const key = rolling
          ? "rolling"
          : Buffer.from(reservation.window_key).toString("hex");
        let available = availableByWindow.get(key);
        if (available === undefined) {
          const spent = spentByWindow.get(key) ?? {
            tokens: 0n,
            cost: 0n,
          };
          const allowanceSpent = componentAwarePolicy
            ? budgetOverrideAllowanceConsumedInsideTransaction(ctx.database, 
              replan.budget_uid,
              rolling
                ? {
                  beforeChangeSeq: replan.change_seq,
                  startsExclusive: requireMessage(
                    rollingWindow?.startsAt,
                    "rolling replan allowance start"),
                  endsInclusive: requireMessage(
                    rollingWindow?.endsAt,
                    "rolling replan allowance end"),
                }
                : {
                  beforeChangeSeq: replan.change_seq,
                  windowKey: reservation.window_key,
                })
            : { tokens: 0n, cost: 0n };
          if (
            allowanceSpent.tokens > spent.tokens ||
            allowanceSpent.cost > spent.cost
          ) {
            throw new DurableLedgerInvariantError(
              "stored Budget replan allowance spend exceeds total spend");
          }
          const baseSpentTokens = spent.tokens - allowanceSpent.tokens;
          const baseSpentCost = spent.cost - allowanceSpent.cost;
          available = {
            tokens: currentCaps.maximumTokenCount === undefined
              ? undefined
              : currentCaps.maximumTokenCount > baseSpentTokens
              ? currentCaps.maximumTokenCount - baseSpentTokens
              : 0n,
            cost: currentCaps.maximumCost === undefined
              ? undefined
              : currentCaps.maximumCost.amountMicros > baseSpentCost
              ? currentCaps.maximumCost.amountMicros - baseSpentCost
              : 0n,
            excessTokens: currentCaps.maximumTokenCount === undefined ||
                baseSpentTokens <= currentCaps.maximumTokenCount
              ? 0n
              : baseSpentTokens - currentCaps.maximumTokenCount,
            excessCost: currentCaps.maximumCost === undefined ||
                baseSpentCost <= currentCaps.maximumCost.amountMicros
              ? 0n
              : baseSpentCost - currentCaps.maximumCost.amountMicros,
          };
          availableByWindow.set(key, available);
        }
        const priorCharges = ctx.database.query(
          `SELECT token_delta, token_delta_negative,
                  cost_delta_micros, cost_delta_negative
           FROM budget_charge_entries
           WHERE budget_uid = ? AND turn_uid = ? AND budget_revision_count = ?
             AND window_key = ? AND reservation_sha256 = ? AND change_seq < ?`).all(
          replan.budget_uid, reservation.turn_uid, reservation.budget_revision_count, reservation.window_key, reservation.reservation_sha256, replan.change_seq) as Array<{
          token_delta: SQLiteBlob;
          token_delta_negative: number;
          cost_delta_micros: SQLiteBlob | null;
          cost_delta_negative: number;
        }>;
        const priorAdjustments = ctx.database.query(
          `SELECT released_token_count, released_cost_micros
           FROM budget_reservation_adjustments
           WHERE budget_uid = ? AND turn_uid = ? AND budget_revision_count = ?
             AND window_key = ? AND reservation_sha256 = ? AND change_seq < ?`).all(
          replan.budget_uid, reservation.turn_uid, reservation.budget_revision_count, reservation.window_key, reservation.reservation_sha256, replan.change_seq) as Array<{
          released_token_count: SQLiteBlob;
          released_cost_micros: SQLiteBlob;
        }>;
        const unavailableTokens =
          priorCharges.reduce(
            (sum, row) =>
              sum +
              signedEntryValue(
                row.token_delta,
                row.token_delta_negative),
            0n) +
          priorAdjustments.reduce(
            (sum, row) =>
              sum + decodeSequence(row.released_token_count),
            0n);
        const unavailableCost =
          priorCharges.reduce(
            (sum, row) =>
              sum +
              (row.cost_delta_micros === null
                ? 0n
                : signedEntryValue(
                  row.cost_delta_micros,
                  row.cost_delta_negative)),
            0n) +
          priorAdjustments.reduce(
            (sum, row) =>
              sum + decodeSequence(row.released_cost_micros),
            0n);
        const totalTokens = reservation.total_token_count === null
          ? undefined
          : decodeSequence(reservation.total_token_count);
        const totalCost = reservation.total_cost_micros === null
          ? undefined
          : decodeSequence(reservation.total_cost_micros);
        const oldTokens = totalTokens === undefined
          ? undefined
          : totalTokens > unavailableTokens
          ? totalTokens - unavailableTokens
          : 0n;
        const oldCost = totalCost === undefined
          ? undefined
          : totalCost > unavailableCost
          ? totalCost - unavailableCost
          : 0n;
        const overrideFunding = componentAwarePolicy
          ? budgetOverrideFundingStateBeforeInsideTransaction(ctx.database,
            replan.budget_uid, reservation.turn_uid, reservation.budget_revision_count,
            reservation.window_key, reservation.reservation_sha256, replan.change_seq)
          : undefined;
        const oldBaseTokens = overrideFunding?.baseTokens ?? oldTokens ?? 0n;
        const oldAllowanceTokens =
          overrideFunding?.allowanceTokens ?? 0n;
        const oldBaseCost = overrideFunding?.baseCost ?? oldCost ?? 0n;
        const oldAllowanceCost = overrideFunding?.allowanceCost ?? 0n;
        if (
          (oldTokens ?? 0n) !== oldBaseTokens + oldAllowanceTokens ||
          (oldCost ?? 0n) !== oldBaseCost + oldAllowanceCost
        ) {
          throw new DurableLedgerInvariantError(
            "stored Budget replan override funding is inconsistent");
        }
        const allowanceReductionTokens = bigintMinimum(
          oldAllowanceTokens,
          available.excessTokens);
        const allowanceReductionCost = bigintMinimum(
          oldAllowanceCost,
          available.excessCost);
        available.excessTokens -= allowanceReductionTokens;
        available.excessCost -= allowanceReductionCost;
        const newAllowanceTokens =
          oldAllowanceTokens - allowanceReductionTokens;
        const newAllowanceCost = oldAllowanceCost - allowanceReductionCost;
        const newTokens = oldTokens === undefined
          ? undefined
          : oldBaseTokens < available.tokens!
          ? oldBaseTokens + newAllowanceTokens
          : available.tokens! + newAllowanceTokens;
        const newCost = oldCost === undefined
          ? undefined
          : oldBaseCost < available.cost!
          ? oldBaseCost + newAllowanceCost
          : available.cost! + newAllowanceCost;
        if (newTokens !== undefined) {
          available.tokens! -= newTokens - newAllowanceTokens;
        }
        if (newCost !== undefined) {
          available.cost! -= newCost - newAllowanceCost;
        }
        const releasedTokens = oldTokens === undefined
          ? 0n
          : oldTokens - newTokens!;
        const releasedCost = oldCost === undefined
          ? 0n
          : oldCost - newCost!;
        expectedReservationStates.set(reservation.turn_uid, {
          reservation,
          newTokens,
          newCost,
        });
        if (releasedTokens !== 0n || releasedCost !== 0n) {
          expectedAdjustments.set(reservation.turn_uid, {
            oldTokens,
            newTokens,
            releasedTokens,
            oldCost,
            newCost,
            releasedCost,
            ...(overrideFunding === undefined
              ? {}
              : {
                overrideFunding: {
                  oldBaseTokens,
                  newBaseTokens: (newTokens ?? 0n) - newAllowanceTokens,
                  oldAllowanceTokens,
                  newAllowanceTokens,
                  oldBaseCost,
                  newBaseCost: (newCost ?? 0n) - newAllowanceCost,
                  oldAllowanceCost,
                  newAllowanceCost,
                },
              }),
          });
        }
      }
      const adjustments = ctx.database.query(
        `SELECT turn_uid, budget_revision_count, window_key,
                reservation_sha256, old_remaining_token_count,
                new_remaining_token_count, released_token_count,
                cost_currency_ref, old_remaining_cost_micros,
                new_remaining_cost_micros, released_cost_micros,
                adjustment_sha256
         FROM budget_reservation_adjustments
         WHERE budget_uid = ? AND revision_count = ?
         ORDER BY turn_uid`).all(
        replan.budget_uid,
        replan.revision_count) as Array<{
        turn_uid: string;
        budget_revision_count: number;
        window_key: SQLiteBlob;
        reservation_sha256: SQLiteBlob;
        old_remaining_token_count: SQLiteBlob | null;
        new_remaining_token_count: SQLiteBlob | null;
        released_token_count: SQLiteBlob;
        cost_currency_ref: string | null;
        old_remaining_cost_micros: SQLiteBlob | null;
        new_remaining_cost_micros: SQLiteBlob | null;
        released_cost_micros: SQLiteBlob;
        adjustment_sha256: SQLiteBlob;
      }>;
      const adjustmentDigests: Uint8Array[] = [];
      for (const adjustment of adjustments) {
        if (
          (adjustment.old_remaining_token_count === null) !==
            (adjustment.new_remaining_token_count === null) ||
          (adjustment.old_remaining_cost_micros === null) !==
            (adjustment.new_remaining_cost_micros === null) ||
          (
            adjustment.old_remaining_cost_micros === null
              ? adjustment.cost_currency_ref !== null
              : adjustment.cost_currency_ref === null
          )
        ) {
          throw new DurableLedgerInvariantError(
            "stored Budget reservation adjustment lost component state");
        }
        const oldTokens = adjustment.old_remaining_token_count === null
          ? undefined
          : decodeSequence(adjustment.old_remaining_token_count);
        const newTokens = adjustment.new_remaining_token_count === null
          ? undefined
          : decodeSequence(adjustment.new_remaining_token_count);
        const releasedTokens = decodeSequence(
          adjustment.released_token_count);
        const oldCost = adjustment.old_remaining_cost_micros === null
          ? undefined
          : decodeSequence(adjustment.old_remaining_cost_micros);
        const newCost = adjustment.new_remaining_cost_micros === null
          ? undefined
          : decodeSequence(adjustment.new_remaining_cost_micros);
        const releasedCost = decodeSequence(
          adjustment.released_cost_micros);
        const expected = expectedAdjustments.get(adjustment.turn_uid);
        const digest = budgetReservationAdjustmentDigest({
          budgetUid: replan.budget_uid,
          turnUid: adjustment.turn_uid,
          revisionCount: replan.revision_count,
          changeSeq: replan.change_seq,
          budgetRevisionCount: adjustment.budget_revision_count,
          windowKey: adjustment.window_key,
          reservationSha256: adjustment.reservation_sha256,
          ...(oldTokens === undefined
            ? {}
            : {
              oldRemainingTokens: oldTokens,
              newRemainingTokens: newTokens!,
              releasedTokens,
            }),
          ...(oldCost === undefined
            ? {}
            : {
              currencyRef: adjustment.cost_currency_ref!,
              oldRemainingCost: oldCost,
              newRemainingCost: newCost!,
              releasedCost,
            }),
        });
        if (
          (oldTokens === undefined
            ? releasedTokens !== 0n
            : newTokens! > oldTokens ||
              oldTokens - newTokens! !== releasedTokens) ||
          (oldCost === undefined) !== (newCost === undefined) ||
          (
            oldCost !== undefined &&
            (
              newCost! > oldCost ||
              oldCost - newCost! !== releasedCost
            )
          ) ||
          (releasedTokens === 0n && releasedCost === 0n) ||
          expected === undefined ||
          expected.oldTokens !== oldTokens ||
          expected.newTokens !== newTokens ||
          expected.releasedTokens !== releasedTokens ||
          expected.oldCost !== oldCost ||
          expected.newCost !== newCost ||
          expected.releasedCost !== releasedCost ||
          !bytesEqual(digest, adjustment.adjustment_sha256)
        ) {
          throw new DurableLedgerInvariantError(
            "stored Budget reservation adjustment is inconsistent");
        }
        const split = ctx.database.query(
          `SELECT old_base_token_count, new_base_token_count,
                  old_allowance_token_count, new_allowance_token_count,
                  old_base_cost_micros, new_base_cost_micros,
                  old_allowance_cost_micros, new_allowance_cost_micros
           FROM budget_override_component_adjustments
           WHERE budget_uid = ? AND turn_uid = ? AND revision_count = ?`).get(
          replan.budget_uid,
          adjustment.turn_uid,
          replan.revision_count) as {
          old_base_token_count: SQLiteBlob | null;
          new_base_token_count: SQLiteBlob | null;
          old_allowance_token_count: SQLiteBlob | null;
          new_allowance_token_count: SQLiteBlob | null;
          old_base_cost_micros: SQLiteBlob | null;
          new_base_cost_micros: SQLiteBlob | null;
          old_allowance_cost_micros: SQLiteBlob | null;
          new_allowance_cost_micros: SQLiteBlob | null;
        } | null;
        const splitExpected = expected.overrideFunding;
        const splitValue = (
          value: SQLiteBlob | null | undefined) => value === null || value === undefined
          ? 0n
          : decodeSequence(value);
        if (
          (splitExpected === undefined) !== (split === null) ||
          (
            splitExpected !== undefined &&
            split !== null &&
            (
              splitValue(split.old_base_token_count) !==
                splitExpected.oldBaseTokens ||
              splitValue(split.new_base_token_count) !==
                splitExpected.newBaseTokens ||
              splitValue(split.old_allowance_token_count) !==
                splitExpected.oldAllowanceTokens ||
              splitValue(split.new_allowance_token_count) !==
                splitExpected.newAllowanceTokens ||
              splitValue(split.old_base_cost_micros) !==
                splitExpected.oldBaseCost ||
              splitValue(split.new_base_cost_micros) !==
                splitExpected.newBaseCost ||
              splitValue(split.old_allowance_cost_micros) !==
                splitExpected.oldAllowanceCost ||
              splitValue(split.new_allowance_cost_micros) !==
                splitExpected.newAllowanceCost
            )
          )
        ) {
          throw new DurableLedgerInvariantError(
            "stored Budget override component replan is inconsistent");
        }
        expectedAdjustments.delete(adjustment.turn_uid);
        adjustmentDigests.push(digest);
      }
      const expectedInvalidations = new Map<string, {
        readonly state:
          | ExecutionLeaseState.ISSUED
          | ExecutionLeaseState.CONSUMED;
        readonly reservation: typeof historicalReservations[number];
        readonly maximumAdditionalTokens: bigint | undefined;
        readonly maximumAdditionalCost: bigint | undefined;
      }>();
      for (
        const expected of exactInvalidationPopulation
          ? expectedReservationStates.values()
          : []
      ) {
        const reservation = expected.reservation;
        const candidates = ctx.database.query(
          `SELECT lease.execution_lease_uid, lease.message,
                  lease.consumed_at
           FROM execution_lease_budget_bindings AS binding
           JOIN execution_lease_budget_binding_lifecycle AS lifecycle
             ON lifecycle.execution_lease_uid =
                  binding.execution_lease_uid
            AND lifecycle.budget_uid = binding.budget_uid
           JOIN execution_leases AS lease
             ON lease.execution_lease_uid = binding.execution_lease_uid
           WHERE binding.budget_uid = ? AND binding.turn_uid = ?
             AND binding.budget_revision_count = ?
             AND binding.window_key = ?
             AND binding.reservation_sha256 = ?
             AND lifecycle.created_change_seq < ?
           ORDER BY lease.execution_lease_uid`).all(
          replan.budget_uid,
          reservation.turn_uid,
          reservation.budget_revision_count,
          reservation.window_key,
          reservation.reservation_sha256,
          replan.change_seq) as Array<{
          execution_lease_uid: string;
          message: SQLiteBlob;
          consumed_at: SQLiteBlob | null;
        }>;
        const eligible = candidates.flatMap((candidate) => {
          const lease = decodeStoredCanonical(
            ExecutionLeaseSchema,
            candidate.message,
            "stored replan population ExecutionLease is invalid");
          const issuedAt = requireMessage(
            lease.issuedAt,
            "replan population ExecutionLease.issued_at");
          return compareTimestamps(issuedAt, replannedAt) <= 0
            ? [{ candidate, lease, issuedAt }]
            : [];
        }).sort((left, right) =>
          compareTimestamps(right.issuedAt, left.issuedAt) ||
          right.lease.executionLeaseUid.localeCompare(
            left.lease.executionLeaseUid)
        );
        const leaves = eligible.filter(({ lease }) =>
          !eligible.some(({ lease: possibleSuccessor }) =>
            possibleSuccessor.predecessorExecutionLeaseUid ===
              lease.executionLeaseUid
          )
        );
        if (leaves.length > 1) {
          throw new DurableLedgerInvariantError(
            "stored replan population has competing lease lineages");
        }
        const active = leaves[0];
        if (active === undefined) continue;
        const priorInvalidations = ctx.database.query(
          `SELECT 1 AS present
           FROM execution_lease_budget_invalidations
           WHERE execution_lease_uid = ? AND change_seq < ?`).all(
          active.lease.executionLeaseUid,
          replan.change_seq) as Array<{ present: number }>;
        if (priorInvalidations.length !== 0) {
          continue;
        }
        const consumedAt = active.candidate.consumed_at === null
          ? undefined
          : decodeStoredCanonical(
            TimestampSchema,
            active.candidate.consumed_at,
            "stored replan population consume time is invalid");
        const priorLeaseState =
          consumedAt !== undefined &&
            compareTimestamps(consumedAt, replannedAt) <= 0
            ? ExecutionLeaseState.CONSUMED
            : ExecutionLeaseState.ISSUED;
        const charges = ctx.database.query(
          `SELECT token_delta, token_delta_negative,
                  cost_delta_micros, cost_delta_negative
           FROM budget_charge_entries
           WHERE budget_uid = ? AND execution_lease_uid = ?
             AND change_seq < ?`).all(
          replan.budget_uid,
          active.lease.executionLeaseUid,
          replan.change_seq) as Array<{
          token_delta: SQLiteBlob;
          token_delta_negative: number;
          cost_delta_micros: SQLiteBlob | null;
          cost_delta_negative: number;
        }>;
        const usedTokens = charges.reduce(
          (sum, charge) =>
            sum +
            signedEntryValue(
              charge.token_delta,
              charge.token_delta_negative),
          0n);
        const usedCost = charges.reduce(
          (sum, charge) =>
            sum +
            (charge.cost_delta_micros === null
              ? 0n
              : signedEntryValue(
                charge.cost_delta_micros,
                charge.cost_delta_negative)),
          0n);
        const resources = requireMessage(
          active.lease.authority?.resources,
          "replan population ExecutionLease resources");
        const remainingLeaseTokens =
          resources.maximumTokenCount === undefined
            ? undefined
            : resources.maximumTokenCount > usedTokens
            ? resources.maximumTokenCount - usedTokens
            : 0n;
        const remainingLeaseCost = resources.maximumCost === undefined
          ? undefined
          : resources.maximumCost.amountMicros > usedCost
          ? resources.maximumCost.amountMicros - usedCost
          : 0n;
        const widerTokens =
          expected.newTokens !== undefined &&
          remainingLeaseTokens !== undefined &&
          remainingLeaseTokens > expected.newTokens;
        const widerCost =
          expected.newCost !== undefined &&
          remainingLeaseCost !== undefined &&
          resources.maximumCost?.currencyRef ===
            reservation.cost_currency_ref &&
          remainingLeaseCost > expected.newCost;
        const consumedAtZeroAuthority =
          priorLeaseState === ExecutionLeaseState.CONSUMED &&
          (
            expected.newTokens === 0n ||
            expected.newCost === 0n
          );
        if (widerTokens || widerCost || consumedAtZeroAuthority) {
          expectedInvalidations.set(active.lease.executionLeaseUid, {
            state: priorLeaseState,
            reservation,
            maximumAdditionalTokens: expected.newTokens,
            maximumAdditionalCost: expected.newCost,
          });
        }
      }
      const invalidations = ctx.database.query(
        `SELECT invalidation.execution_lease_uid,
                invalidation.turn_uid,
                invalidation.budget_revision_count,
                invalidation.window_key,
                invalidation.reservation_sha256,
                invalidation.prior_lease_state,
                invalidation.maximum_additional_token_count,
                invalidation.cost_currency_ref,
                invalidation.maximum_additional_cost_micros,
                invalidation.invalidated_at,
                invalidation.invalidation_sha256,
                lease.state AS current_lease_state
         FROM execution_lease_budget_invalidations AS invalidation
         JOIN execution_leases AS lease
           ON lease.execution_lease_uid =
              invalidation.execution_lease_uid
         WHERE invalidation.budget_uid = ?
           AND invalidation.revision_count = ?
         ORDER BY invalidation.execution_lease_uid`).all(
        replan.budget_uid,
        replan.revision_count) as Array<{
        execution_lease_uid: string;
        turn_uid: string;
        budget_revision_count: number;
        window_key: SQLiteBlob;
        reservation_sha256: SQLiteBlob;
        prior_lease_state: number;
        maximum_additional_token_count: SQLiteBlob | null;
        cost_currency_ref: string | null;
        maximum_additional_cost_micros: SQLiteBlob | null;
        invalidated_at: SQLiteBlob;
        invalidation_sha256: SQLiteBlob;
        current_lease_state: number;
      }>;
      const invalidationDigests: Uint8Array[] = [];
      for (const invalidation of invalidations) {
        const expected = expectedInvalidations.get(
          invalidation.execution_lease_uid);
        const invalidatedAt = decodeStoredCanonical(
          TimestampSchema,
          invalidation.invalidated_at,
          "stored ExecutionLease Budget invalidation time is invalid");
        const digest = executionLeaseBudgetInvalidationDigest({
          executionLeaseUid: invalidation.execution_lease_uid,
          budgetUid: replan.budget_uid,
          revisionCount: replan.revision_count,
          changeSeq: replan.change_seq,
          turnUid: invalidation.turn_uid,
          budgetRevisionCount: invalidation.budget_revision_count,
          windowKey: invalidation.window_key,
          reservationSha256: invalidation.reservation_sha256,
          priorLeaseState:
            invalidation.prior_lease_state as ExecutionLeaseState,
          ...(invalidation.maximum_additional_token_count === null
            ? {}
            : {
              maximumAdditionalTokens: decodeSequence(
                invalidation.maximum_additional_token_count),
            }),
          ...(invalidation.maximum_additional_cost_micros === null
            ? {}
            : {
              currencyRef: invalidation.cost_currency_ref!,
              maximumAdditionalCost: decodeSequence(
                invalidation.maximum_additional_cost_micros),
            }),
          invalidatedAt,
        });
        const maximumAdditionalTokens =
          invalidation.maximum_additional_token_count === null
            ? undefined
            : decodeSequence(
              invalidation.maximum_additional_token_count);
        const maximumAdditionalCost =
          invalidation.maximum_additional_cost_micros === null
            ? undefined
            : decodeSequence(
              invalidation.maximum_additional_cost_micros);
        if (
          (
            invalidation.prior_lease_state !== ExecutionLeaseState.ISSUED &&
            invalidation.prior_lease_state !== ExecutionLeaseState.CONSUMED
          ) ||
          invalidation.current_lease_state !== ExecutionLeaseState.REVOKED ||
          (
            exactInvalidationPopulation &&
            (
              expected === undefined ||
              invalidation.turn_uid !== expected.reservation.turn_uid ||
              invalidation.budget_revision_count !==
                expected.reservation.budget_revision_count ||
              !bytesEqual(
                invalidation.window_key,
                expected.reservation.window_key) ||
              !bytesEqual(
                invalidation.reservation_sha256,
                expected.reservation.reservation_sha256) ||
              invalidation.prior_lease_state !== expected.state ||
              maximumAdditionalTokens !==
                expected.maximumAdditionalTokens ||
              maximumAdditionalCost !== expected.maximumAdditionalCost ||
              invalidation.cost_currency_ref !==
                expected.reservation.cost_currency_ref
            )
          ) ||
          !equals(TimestampSchema, invalidatedAt, replannedAt) ||
          !bytesEqual(digest, invalidation.invalidation_sha256)
        ) {
          throw new DurableLedgerInvariantError(
            "stored ExecutionLease Budget invalidation is inconsistent");
        }
        expectedInvalidations.delete(invalidation.execution_lease_uid);
        invalidationDigests.push(digest);
      }
      if (expectedInvalidations.size !== 0) {
        throw new DurableLedgerInvariantError(
          "stored Budget cap replan invalidation population is incomplete");
      }
      invalidationDigests.push(...intelligenceReplan.validateChildren(ctx.database, replan, replannedAt));
      const adjustmentSetSha256 = budgetReplanChildSetDigest(
        "spaces.budget-replan-adjustment-set.v1",
        adjustmentDigests);
      const invalidationSetSha256 = budgetReplanChildSetDigest(
        "spaces.budget-replan-invalidation-set.v1",
        invalidationDigests);
      const digest = budgetCapReplanDigest({
        budgetUid: replan.budget_uid,
        previousRevisionCount: replan.previous_revision_count,
        revisionCount: replan.revision_count,
        changeSeq: replan.change_seq,
        policyRevisionSha256: replan.policy_revision_sha256,
        adjustmentSetSha256,
        invalidationSetSha256,
        replannedAt,
      });
      if (
        expectedAdjustments.size !== 0 ||
        !bytesEqual(
          adjustmentSetSha256,
          replan.adjusted_reservation_set_sha256) ||
        !bytesEqual(
          invalidationSetSha256,
          replan.invalidated_lease_set_sha256) ||
        !bytesEqual(digest, replan.replan_sha256)
      ) {
        throw new DurableLedgerInvariantError(
          "stored Budget cap replan child set is inconsistent");
      }
    }
    const possibleReplacements = ctx.database.query(
      `SELECT state, message FROM execution_leases
       ORDER BY execution_lease_uid`).all() as Array<{ state: number; message: SQLiteBlob }>;
    for (const row of possibleReplacements) {
      const successor = decodeStoredCanonical(
        ExecutionLeaseSchema,
        row.message,
        "stored ExecutionLease is invalid");
      const predecessorUid = successor.predecessorExecutionLeaseUid;
      if (
        predecessorUid === undefined ||
        !executionLeaseHasBudgetInvalidation(ctx.database, predecessorUid)
      ) {
        continue;
      }
      const predecessor = decodeStoredCanonical(
        ExecutionLeaseSchema,
        executionLeaseRow(ctx.database, predecessorUid).message,
        "stored pre-consume replacement predecessor is invalid");
      const consumedInvalidation = ctx.database.query(
        `SELECT 1 FROM execution_lease_budget_invalidations
         WHERE execution_lease_uid = ? AND prior_lease_state = ?
         LIMIT 1`).get(
        predecessorUid,
        ExecutionLeaseState.CONSUMED);
      if (consumedInvalidation === null) {
        validateStoredPreconsumeBudgetReplacementInsideTransaction(ctx.database, 
          predecessor,
          successor);
      } else {
        requireNarrowedRecoverySuccessor(predecessor, successor);
        if (
          lgcFindBudgetConsumedLeaseSupersession(ctx, predecessorUid)
            ?.finalization === undefined
        ) {
          throw new DurableLedgerInvariantError(
            "stored consumed Budget replacement lacks finalization");
        }
      }
      if (
        (
          row.state === ExecutionLeaseState.ISSUED ||
          row.state === ExecutionLeaseState.CONSUMED
        ) &&
        agentTurnExecutionRow(ctx.database, successor.turnUid!)
          .current_execution_lease_uid !== successor.executionLeaseUid
      ) {
        throw new DurableLedgerInvariantError(
          "stored pre-consume replacement lost current-lease lineage");
      }
    }
    const reservations = ctx.database.query(
      `SELECT budget_uid, turn_uid, budget_revision_count, window_key,
              reservation_sha256, total_token_count, remaining_token_count,
              total_cost_micros, remaining_cost_micros, released_at
       FROM budget_reservations
       ORDER BY budget_uid, turn_uid`).all() as Array<{
      budget_uid: string; turn_uid: string; budget_revision_count: number;
      window_key: SQLiteBlob; reservation_sha256: SQLiteBlob;
      total_token_count: SQLiteBlob | null;
      remaining_token_count: SQLiteBlob | null;
      total_cost_micros: SQLiteBlob | null;
      remaining_cost_micros: SQLiteBlob | null;
      released_at: SQLiteBlob | null;
    }>;
    for (const reservation of reservations) {
      if (reservation.released_at !== null) continue;
      const charges = ctx.database.query(
        `SELECT token_delta, token_delta_negative,
                cost_delta_micros, cost_delta_negative
         FROM budget_charge_entries
         WHERE budget_uid = ? AND turn_uid = ? AND budget_revision_count = ?
           AND window_key = ? AND reservation_sha256 = ?`).all(
        reservation.budget_uid, reservation.turn_uid, reservation.budget_revision_count, reservation.window_key, reservation.reservation_sha256) as Array<{
        token_delta: SQLiteBlob;
        token_delta_negative: number;
        cost_delta_micros: SQLiteBlob | null;
        cost_delta_negative: number;
      }>;
      const adjustments = ctx.database.query(
        `SELECT released_token_count, released_cost_micros
         FROM budget_reservation_adjustments
         WHERE budget_uid = ? AND turn_uid = ? AND budget_revision_count = ?
           AND window_key = ? AND reservation_sha256 = ?`).all(
        reservation.budget_uid, reservation.turn_uid, reservation.budget_revision_count, reservation.window_key, reservation.reservation_sha256) as Array<{
        released_token_count: SQLiteBlob;
        released_cost_micros: SQLiteBlob;
      }>;
      const totalTokens = reservation.total_token_count === null
        ? 0n
        : decodeSequence(reservation.total_token_count);
      const totalCost = reservation.total_cost_micros === null
        ? 0n
        : decodeSequence(reservation.total_cost_micros);
      const chargedTokens = charges.reduce(
        (sum, row) =>
          sum +
          signedEntryValue(row.token_delta, row.token_delta_negative),
        0n);
      const chargedCost = charges.reduce(
        (sum, row) =>
          sum +
          (row.cost_delta_micros === null
            ? 0n
            : signedEntryValue(
              row.cost_delta_micros,
              row.cost_delta_negative)),
        0n);
      const adjustedTokens = adjustments.reduce(
        (sum, row) => sum + decodeSequence(row.released_token_count),
        0n);
      const adjustedCost = adjustments.reduce(
        (sum, row) => sum + decodeSequence(row.released_cost_micros),
        0n);
      const expectedTokens = totalTokens >
          (chargedTokens < totalTokens ? chargedTokens : totalTokens) +
            adjustedTokens
        ? totalTokens -
          (chargedTokens < totalTokens ? chargedTokens : totalTokens) -
          adjustedTokens
        : 0n;
      const expectedCost = totalCost >
          (chargedCost < totalCost ? chargedCost : totalCost) +
            adjustedCost
        ? totalCost -
          (chargedCost < totalCost ? chargedCost : totalCost) -
          adjustedCost
        : 0n;
      if (
        (reservation.remaining_token_count === null
          ? 0n
          : decodeSequence(reservation.remaining_token_count)) !==
            expectedTokens ||
        (reservation.remaining_cost_micros === null
          ? 0n
          : decodeSequence(reservation.remaining_cost_micros)) !==
            expectedCost
      ) {
        throw new DurableLedgerInvariantError(
          "Budget reservation projection is inconsistent with replan history");
      }
    }
  }

export function lgcValidateBudgetConsumedLeaseSupersessionsInsideTransaction(
  ctx: lgcCtx,
): void {
    const consumedInvalidations = ctx.database.query(
      `SELECT execution_lease_uid
       FROM execution_lease_budget_invalidations
       WHERE prior_lease_state = ?
       ORDER BY execution_lease_uid`).all(ExecutionLeaseState.CONSUMED) as Array<{
      execution_lease_uid: string;
    }>;
    const uniqueConsumedLeaseUids = [
      ...new Set(
        consumedInvalidations.map(({ execution_lease_uid }) =>
          execution_lease_uid
        )),
    ];
    const supersessionRows = ctx.database.query(
      `SELECT execution_lease_uid
       FROM budget_consumed_lease_supersessions
       ORDER BY execution_lease_uid`).all() as Array<{ execution_lease_uid: string }>;
    if (
      supersessionRows.length !== uniqueConsumedLeaseUids.length ||
      supersessionRows.some(
        ({ execution_lease_uid }, index) =>
          execution_lease_uid !== uniqueConsumedLeaseUids[index])
    ) {
      throw new DurableLedgerInvariantError(
        "consumed Budget invalidations lost exact supersession coverage");
    }
    for (const executionLeaseUid of uniqueConsumedLeaseUids) {
      const supersession = lgcFindBudgetConsumedLeaseSupersession(ctx, 
        executionLeaseUid);
      if (supersession === undefined) {
        throw new DurableLedgerInvariantError(
          "stored consumed Budget supersession disappeared");
      }
      const live = ctx.database.query(
        `SELECT lease.state, lease.consumed_at,
                execution.current_execution_lease_uid,
                turn.message AS turn_message,
                dispatch.message AS dispatch_message,
                session.message AS session_message,
                usage.execution_lease_uid AS usage_state,
                completion.execution_lease_uid AS completion_state
         FROM execution_leases AS lease
         JOIN agent_turn_executions AS execution
           ON execution.turn_uid = lease.turn_uid
         JOIN turns AS turn ON turn.turn_uid = lease.turn_uid
         JOIN dispatches AS dispatch
           ON dispatch.dispatch_uid = lease.dispatch_uid
         JOIN agent_sessions AS session
           ON session.agent_session_uid = lease.agent_session_uid
         LEFT JOIN execution_lease_usage_state AS usage
           ON usage.execution_lease_uid = lease.execution_lease_uid
         LEFT JOIN execution_lease_completions AS completion
           ON completion.execution_lease_uid = lease.execution_lease_uid
         WHERE lease.execution_lease_uid = ?`).get(executionLeaseUid) as {
        state: number;
        consumed_at: SQLiteBlob | null;
        current_execution_lease_uid: string;
        turn_message: SQLiteBlob;
        dispatch_message: SQLiteBlob;
        session_message: SQLiteBlob;
        usage_state: string | null;
        completion_state: string | null;
      } | null;
      const liveTurn = live === null
        ? undefined
        : decodeStoredCanonical(
          TurnSchema,
          live.turn_message,
          "stored consumed Budget supersession Turn is invalid");
      const liveDispatch = live === null
        ? undefined
        : decodeStoredCanonical(
          DispatchSchema,
          live.dispatch_message,
          "stored consumed Budget supersession Dispatch is invalid");
      const liveSession = live === null
        ? undefined
        : decodeStoredCanonical(
          AgentSessionSchema,
          live.session_message,
          "stored consumed Budget supersession AgentSession is invalid");
      if (
        live === null ||
        liveTurn === undefined ||
        liveDispatch === undefined ||
        liveSession === undefined ||
        live.state !== ExecutionLeaseState.REVOKED ||
        live.consumed_at === null ||
        live.usage_state === null ||
        live.completion_state !== null ||
        (
          supersession.finalization === undefined
            ? liveTurn.status !== TurnStatus.RUNNING ||
              liveDispatch.status !== DispatchStatus.RUNNING ||
              live.current_execution_lease_uid !== executionLeaseUid ||
              liveSession.state !== AgentSessionState.RUNNING
            : live.current_execution_lease_uid === executionLeaseUid &&
              (
                liveTurn.status !== TurnStatus.RUNNING ||
                liveDispatch.status !== DispatchStatus.RUNNING ||
                liveSession.state !== AgentSessionState.DISCONNECTED
              )
        )
      ) {
        throw new DurableLedgerInvariantError(
          "stored consumed Budget supersession lost nonterminal execution state");
      }
    }
  }
