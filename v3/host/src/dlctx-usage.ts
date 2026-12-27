
import {
  create,
  equals,
} from "@bufbuild/protobuf";

import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  createHash,
} from "node:crypto";

import {
  BudgetLimitKind,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  AgentTurnProviderBindingSchema,
  RecordAgentTurnProviderUsageRequestSchema,
  RecordAgentTurnProviderUsageResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";

import {
  CurrencyUsageTotalSchema,
  UsageAccountingSource,
  UsageAttributionRevisionSchema,
  UsageTotalsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  UsageAttributionRevision,
  UsageTotals,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  UsageAccountingReadRow,
  abs,
  bytesEqual,
  checkedCostTotalAdd,
  checkedUsageTotalAdd,
  compareUsageAttributionOrder,
  compareUtf8,
  decodeSequence,
  decodeSignedMagnitude,
  decodeStoredCanonical,
  dispatchAggregateChargeDigest,
  encodeSequence,
  providerAggregateAdjustmentDigest,
  providerBudgetAdjustmentDigest,
  providerUsageAdjustmentDigest,
  providerUsageReconciliationDigest,
  requireText,
  signedEntryValue,
  subtractReconciledTurnUsage,
  usageAttributionMatchesQuery,
  usageAttributionOrderKey,
  validateUsageAttributionReadQuery,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  validateUsageAccountingCoverage,
} from "./durable-space-ledger-validators.ts";

import {
  decodeUsageAccountingReadRow,
} from "./durable-ledger-ops.ts";
import {
  ledgerArtifactStoreUsage,
  ledgerLatestUsageAttribution,
  ledgerUsageAccountingSequence,
} from "./durable-ledger-api.ts";

import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  UsageAttributionReadQuery,
} from "./durable-space-ledger.ts";
import {
  MAX_ASSIGNABLE_SEQUENCE,
  UsageAttributionPageQuery,
} from "./durable-space-ledger.ts";
import {
  UsageAttributionPage,
} from "./durable-space-ledger.ts";

import {
  lgcFindAgentTurnProviderBinding,
} from "./dlctx-group8.ts";
import {
  type lgcCtx,
} from "./dlctx-misc.ts";

export function lgcLatestUsageAttribution(
  ctx: lgcCtx,
  turnUid: string,
): UsageAttributionRevision | undefined {
    return ledgerLatestUsageAttribution(ctx.database, turnUid);
  }

export function lgcUsageAccountingSequence(
  ctx: lgcCtx,

): bigint {
    return ledgerUsageAccountingSequence(ctx.database);
  }

export function lgcAuditUsageAccountingProjection(
  ctx: lgcCtx,

): void {
    const sequence = lgcUsageAccountingSequence(ctx);
    const coverage = ctx.database.query(
      `SELECT COUNT(*) AS entry_count,
              MIN(accounting_seq) AS first_seq,
              MAX(accounting_seq) AS last_seq
       FROM usage_accounting_entries`).get() as {
      entry_count: number;
      first_seq: SQLiteBlob | null;
      last_seq: SQLiteBlob | null;
    };
    const revisions = ctx.database.query(
      `SELECT COUNT(*) AS revision_count FROM usage_attribution_revisions`).get() as { revision_count: number };
    if (
      !Number.isSafeInteger(coverage.entry_count) ||
      !Number.isSafeInteger(revisions.revision_count) ||
      BigInt(coverage.entry_count) !== sequence ||
      coverage.entry_count !== revisions.revision_count ||
      (sequence === 0n
        ? coverage.first_seq !== null || coverage.last_seq !== null
        : coverage.first_seq === null || coverage.last_seq === null ||
          decodeSequence(coverage.first_seq) !== 1n ||
          decodeSequence(coverage.last_seq) !== sequence)
    ) {
      throw new DurableLedgerInvariantError(
        "usage accounting projection lost contiguous canonical coverage");
    }
  }

export function lgcListUsageAttributions(
  ctx: lgcCtx,
  query: UsageAttributionPageQuery,
): UsageAttributionPage {
    validateUsageAttributionReadQuery(query);
    if (
      !Number.isSafeInteger(query.limit) ||
      query.limit <= 0 ||
      query.limit >= Number.MAX_SAFE_INTEGER
    ) {
      throw new DurableLedgerInvariantError("usage attribution page limit is invalid");
    }
    const currentSequence = lgcUsageAccountingSequence(ctx);
    const snapshotSequence = query.snapshotSequence ?? currentSequence;
    if (
      snapshotSequence < 0n ||
      snapshotSequence > currentSequence ||
      snapshotSequence > MAX_ASSIGNABLE_SEQUENCE
    ) {
      throw new DurableLedgerInvariantError(
        "usage attribution snapshot sequence is invalid");
    }
    const allowedSpaceUids = query.allowedSpaceUids === undefined
      ? undefined
      : [...query.allowedSpaceUids].sort();
    validateUsageAccountingCoverage(ctx.database, allowedSpaceUids);
    if (allowedSpaceUids?.length === 0) {
      return { attributions: [], snapshotSequence };
    }
    const allowedJson = allowedSpaceUids === undefined
      ? null
      : JSON.stringify(allowedSpaceUids);
    const subject = query.scope.subject;
    const subjectCase = subject.case;
    if (subjectCase === undefined) {
      throw new DurableLedgerInvariantError(
        "usage query scope lost its validated subject");
    }
    const subjectValue = typeof subject.value === "string" ? subject.value : "";
    const providerRef = query.scope.providerRef ?? null;
    const modelRef = query.scope.modelRef ?? null;
    const fromSeconds = query.occurredFromAt === undefined
      ? null
      : Number(query.occurredFromAt.seconds);
    const fromNanos = query.occurredFromAt?.nanos ?? null;
    const beforeSeconds = query.occurredBeforeAt === undefined
      ? null
      : Number(query.occurredBeforeAt.seconds);
    const beforeNanos = query.occurredBeforeAt?.nanos ?? null;
    const afterSeconds = query.after === undefined
      ? null
      : Number(query.after.occurredSeconds);
    const afterNanos = query.after?.occurredNanos ?? null;
    const afterTurnUid = query.after?.turnUid ?? null;
    const afterRevision = query.after?.revisionCount ?? null;
    const rows = ctx.database.query(
      `SELECT entry.accounting_seq, entry.turn_uid, entry.revision_count,
              entry.space_uid, entry.thread_uid, entry.participant_uid,
              entry.dispatch_uid, entry.autonomy_session_uid,
              entry.execution_lease_uid, entry.provider_ref, entry.model_ref,
              entry.occurred_seconds, entry.occurred_nanos, entry.terminal,
              entry.token_source, entry.prompt_token_delta,
              entry.completion_token_delta, entry.cached_prompt_token_delta,
              entry.cost_currency_ref, entry.cost_delta_micros,
              entry.cost_source, entry.prompt_token_delta_negative,
              entry.completion_token_delta_negative,
              entry.cached_prompt_token_delta_negative,
              entry.cost_delta_negative, entry.pricing_basis_sha256,
              revision.message
       FROM usage_accounting_entries AS entry
       JOIN usage_attribution_revisions AS revision
         ON revision.turn_uid = entry.turn_uid
        AND revision.revision_count = entry.revision_count
       WHERE entry.accounting_seq <= ?
         AND (
           ? IS NULL OR entry.space_uid IN (
             SELECT value FROM json_each(?)
           )
         )
         AND (
           ? = 'hostWide'
           OR (? = 'spaceUid' AND entry.space_uid = ?)
           OR (? = 'participantUid' AND entry.participant_uid = ?)
           OR (? = 'turnUid' AND entry.turn_uid = ?)
           OR (? = 'dispatchUid' AND entry.dispatch_uid = ?)
           OR (? = 'autonomySessionUid' AND entry.autonomy_session_uid = ?)
         )
         AND (? IS NULL OR entry.provider_ref = ?)
         AND (? IS NULL OR entry.model_ref = ?)
         AND (
           ? IS NULL OR entry.occurred_seconds > ?
           OR (
             entry.occurred_seconds = ? AND entry.occurred_nanos >= ?
           )
         )
         AND (
           ? IS NULL OR entry.occurred_seconds < ?
           OR (
             entry.occurred_seconds = ? AND entry.occurred_nanos < ?
           )
         )
         AND (
           ? = 1 OR entry.revision_count = (
             SELECT MAX(latest.revision_count)
             FROM usage_accounting_entries AS latest
             WHERE latest.turn_uid = entry.turn_uid
               AND latest.accounting_seq <= ?
           )
         )
         AND (
           ? IS NULL
           OR entry.occurred_seconds > ?
           OR (
             entry.occurred_seconds = ? AND entry.occurred_nanos > ?
           )
           OR (
             entry.occurred_seconds = ? AND entry.occurred_nanos = ?
             AND entry.turn_uid > ?
           )
           OR (
             entry.occurred_seconds = ? AND entry.occurred_nanos = ?
             AND entry.turn_uid = ? AND entry.revision_count > ?
           )
         )
       ORDER BY entry.occurred_seconds, entry.occurred_nanos,
                entry.turn_uid, entry.revision_count
       LIMIT ?`).all(
      encodeSequence(snapshotSequence),
      allowedJson,
      allowedJson,
      subjectCase,
      subjectCase,
      subjectValue,
      subjectCase,
      subjectValue,
      subjectCase,
      subjectValue,
      subjectCase,
      subjectValue,
      subjectCase,
      subjectValue,
      providerRef,
      providerRef,
      modelRef,
      modelRef,
      fromSeconds,
      fromSeconds,
      fromSeconds,
      fromNanos,
      beforeSeconds,
      beforeSeconds,
      beforeSeconds,
      beforeNanos,
      query.includeSuperseded ? 1 : 0,
      encodeSequence(snapshotSequence),
      afterSeconds,
      afterSeconds,
      afterSeconds,
      afterNanos,
      afterSeconds,
      afterNanos,
      afterTurnUid,
      afterSeconds,
      afterNanos,
      afterTurnUid,
      afterRevision,
      query.limit + 1) as UsageAccountingReadRow[];
    const decoded = rows.map((row) =>
      decodeUsageAccountingReadRow(ctx.database, row, row.turn_uid!)
    );
    if (
      decoded.some((attribution) =>
        !usageAttributionMatchesQuery(attribution, query) ||
        (query.after !== undefined &&
          compareUsageAttributionOrder(
            usageAttributionOrderKey(attribution),
            query.after) <= 0)
      )
    ) {
      throw new DurableLedgerInvariantError(
        "usage accounting SQL selection lost its canonical mirror");
    }
    const attributions = decoded.slice(0, query.limit);
    const last = attributions.at(-1);
    return {
      attributions,
      snapshotSequence,
      ...(decoded.length > attributions.length && last !== undefined
        ? { next: usageAttributionOrderKey(last) }
        : {}),
    };
  }

export function lgcGetUsageTotals(
  ctx: lgcCtx,
  query: UsageAttributionReadQuery,
): UsageTotals {
    validateUsageAttributionReadQuery(query);
    const snapshotSequence = lgcUsageAccountingSequence(ctx);
    const allowedSpaceUids = query.allowedSpaceUids === undefined
      ? undefined
      : [...query.allowedSpaceUids].sort();
    validateUsageAccountingCoverage(ctx.database, allowedSpaceUids);
    if (allowedSpaceUids?.length === 0) {
      return create(UsageTotalsSchema);
    }
    const allowedJson = allowedSpaceUids === undefined
      ? null
      : JSON.stringify(allowedSpaceUids);
    const subject = query.scope.subject;
    const subjectCase = subject.case;
    if (subjectCase === undefined) {
      throw new DurableLedgerInvariantError(
        "usage query scope lost its validated subject");
    }
    const subjectValue = typeof subject.value === "string" ? subject.value : "";
    const providerRef = query.scope.providerRef ?? null;
    const modelRef = query.scope.modelRef ?? null;
    const fromSeconds = query.occurredFromAt === undefined
      ? null
      : Number(query.occurredFromAt.seconds);
    const fromNanos = query.occurredFromAt?.nanos ?? null;
    const beforeSeconds = query.occurredBeforeAt === undefined
      ? null
      : Number(query.occurredBeforeAt.seconds);
    const beforeNanos = query.occurredBeforeAt?.nanos ?? null;
    const rows = ctx.database.query(
      `SELECT entry.accounting_seq, entry.turn_uid, entry.revision_count,
              entry.space_uid, entry.thread_uid, entry.participant_uid,
              entry.dispatch_uid, entry.autonomy_session_uid,
              entry.execution_lease_uid, entry.provider_ref, entry.model_ref,
              entry.occurred_seconds, entry.occurred_nanos, entry.terminal,
              entry.token_source, entry.prompt_token_delta,
              entry.completion_token_delta, entry.cached_prompt_token_delta,
              entry.cost_currency_ref, entry.cost_delta_micros,
              entry.cost_source, entry.prompt_token_delta_negative,
              entry.completion_token_delta_negative,
              entry.cached_prompt_token_delta_negative,
              entry.cost_delta_negative, entry.pricing_basis_sha256,
              revision.message
       FROM usage_accounting_entries AS entry
       JOIN usage_attribution_revisions AS revision
         ON revision.turn_uid = entry.turn_uid
        AND revision.revision_count = entry.revision_count
       WHERE entry.accounting_seq <= ?
         AND (
           ? IS NULL OR entry.space_uid IN (
             SELECT value FROM json_each(?)
           )
         )
         AND (
           ? = 'hostWide'
           OR (? = 'spaceUid' AND entry.space_uid = ?)
           OR (? = 'participantUid' AND entry.participant_uid = ?)
           OR (? = 'turnUid' AND entry.turn_uid = ?)
           OR (? = 'dispatchUid' AND entry.dispatch_uid = ?)
           OR (? = 'autonomySessionUid' AND entry.autonomy_session_uid = ?)
         )
         AND (? IS NULL OR entry.provider_ref = ?)
         AND (? IS NULL OR entry.model_ref = ?)
         AND (
           ? IS NULL OR entry.occurred_seconds > ?
           OR (
             entry.occurred_seconds = ? AND entry.occurred_nanos >= ?
           )
         )
         AND (
           ? IS NULL OR entry.occurred_seconds < ?
           OR (
             entry.occurred_seconds = ? AND entry.occurred_nanos < ?
           )
         )
       ORDER BY entry.accounting_seq`).all(
      encodeSequence(snapshotSequence),
      allowedJson,
      allowedJson,
      subjectCase,
      subjectCase,
      subjectValue,
      subjectCase,
      subjectValue,
      subjectCase,
      subjectValue,
      subjectCase,
      subjectValue,
      subjectCase,
      subjectValue,
      providerRef,
      providerRef,
      modelRef,
      modelRef,
      fromSeconds,
      fromSeconds,
      fromSeconds,
      fromNanos,
      beforeSeconds,
      beforeSeconds,
      beforeSeconds,
      beforeNanos) as UsageAccountingReadRow[];
    let promptTokenCount = 0n;
    let completionTokenCount = 0n;
    let cachedPromptTokenCount = 0n;
    let estimatedPromptTokenCount = 0n;
    let estimatedCompletionTokenCount = 0n;
    const costs = new Map<string, {
      amountMicros: bigint;
      estimatedAmountMicros: bigint;
    }>();
    const turns = new Set<string>();
    for (const row of rows) {
      const attribution = decodeUsageAccountingReadRow(ctx.database, row, row.turn_uid!);
      if (!usageAttributionMatchesQuery(attribution, query)) {
        throw new DurableLedgerInvariantError(
          "usage totals SQL selection lost its canonical mirror");
      }
      const promptDelta = signedEntryValue(
        row.prompt_token_delta,
        row.prompt_token_delta_negative);
      const completionDelta = signedEntryValue(
        row.completion_token_delta,
        row.completion_token_delta_negative);
      const cachedDelta = signedEntryValue(
        row.cached_prompt_token_delta,
        row.cached_prompt_token_delta_negative);
      promptTokenCount = checkedUsageTotalAdd(promptTokenCount, promptDelta);
      completionTokenCount = checkedUsageTotalAdd(
        completionTokenCount,
        completionDelta);
      cachedPromptTokenCount = checkedUsageTotalAdd(
        cachedPromptTokenCount,
        cachedDelta);
      if (attribution.tokenSource === UsageAccountingSource.HOST_ESTIMATED) {
        estimatedPromptTokenCount = checkedUsageTotalAdd(
          estimatedPromptTokenCount,
          promptDelta);
        estimatedCompletionTokenCount = checkedUsageTotalAdd(
          estimatedCompletionTokenCount,
          completionDelta);
      }
      if (row.cost_currency_ref !== null && row.cost_delta_micros !== null) {
        const delta = signedEntryValue(
          row.cost_delta_micros,
          row.cost_delta_negative);
        const current = costs.get(row.cost_currency_ref) ?? {
          amountMicros: 0n,
          estimatedAmountMicros: 0n,
        };
        current.amountMicros = checkedCostTotalAdd(current.amountMicros, delta);
        if (row.cost_source === UsageAccountingSource.HOST_ESTIMATED) {
          current.estimatedAmountMicros = checkedCostTotalAdd(
            current.estimatedAmountMicros,
            delta);
        } else if (
          row.cost_source === UsageAccountingSource.PROVIDER_RECONCILED &&
          attribution.usageRevisionCount > 1
        ) {
          const priorRow = ctx.database.query(
            `SELECT message FROM usage_attribution_revisions
             WHERE turn_uid = ? AND revision_count = ?`).get(
            attribution.turnUid,
            attribution.usageRevisionCount - 1) as { message: SQLiteBlob } | null;
          const prior = priorRow === null
            ? undefined
            : decodeStoredCanonical(
              UsageAttributionRevisionSchema,
              priorRow.message,
              "stored pre-reconciliation usage attribution is invalid");
          if (
            prior?.costSource === UsageAccountingSource.HOST_ESTIMATED &&
            prior.cumulativeUsage?.cost?.currencyRef === row.cost_currency_ref
          ) {
            current.estimatedAmountMicros = checkedCostTotalAdd(
              current.estimatedAmountMicros,
              -prior.cumulativeUsage.cost.amountMicros);
          }
        }
        costs.set(row.cost_currency_ref, current);
      }
      turns.add(attribution.turnUid);
    }
    return create(UsageTotalsSchema, {
      promptTokenCount,
      completionTokenCount,
      cachedPromptTokenCount,
      estimatedPromptTokenCount,
      estimatedCompletionTokenCount,
      costs: [...costs.entries()]
        .sort(([left], [right]) => compareUtf8(left, right))
        .map(([currencyRef, total]) =>
          create(CurrencyUsageTotalSchema, { currencyRef, ...total })
        ),
      turnCount: BigInt(turns.size),
    });
  }

export function lgcArtifactStoreUsage(
  ctx: lgcCtx,
  spaceUid: string,
): bigint {
    return ledgerArtifactStoreUsage(ctx.database, spaceUid);
  }

export function lgcValidateProviderUsageReconciliationInsideTransaction(
  ctx: lgcCtx,
  turnUid: string,
  revisionCount: number,
): void {
    const journal = ctx.database.query(
      `SELECT idempotency_key, base_revision_count,
              provider_turn_binding_sha256, validator_ref,
              evidence_schema_sha256, evidence_sha256,
              normalized_request_sha256, normalized_request,
              response_sha256, response, occurred_at, accounted_at,
              reconciliation_sha256
       FROM provider_usage_reconciliations
       WHERE turn_uid = ? AND revision_count = ?`).get(turnUid, revisionCount) as {
      idempotency_key: string;
      base_revision_count: number;
      provider_turn_binding_sha256: SQLiteBlob;
      validator_ref: string;
      evidence_schema_sha256: SQLiteBlob;
      evidence_sha256: SQLiteBlob;
      normalized_request_sha256: SQLiteBlob;
      normalized_request: SQLiteBlob;
      response_sha256: SQLiteBlob;
      response: SQLiteBlob;
      occurred_at: SQLiteBlob;
      accounted_at: SQLiteBlob;
      reconciliation_sha256: SQLiteBlob;
    } | null;
    const usage = ctx.database.query(
      `SELECT prompt_token_delta, completion_token_delta,
              cached_prompt_token_delta, cost_delta_micros,
              adjustment_sha256
       FROM usage_reconciliation_adjustments
       WHERE turn_uid = ? AND revision_count = ?`).get(turnUid, revisionCount) as {
      prompt_token_delta: SQLiteBlob;
      completion_token_delta: SQLiteBlob;
      cached_prompt_token_delta: SQLiteBlob;
      cost_delta_micros: SQLiteBlob;
      adjustment_sha256: SQLiteBlob;
    } | null;
    const attributionRow = ctx.database.query(
      `SELECT message FROM usage_attribution_revisions
       WHERE turn_uid = ? AND revision_count = ?`).get(turnUid, revisionCount) as { message: SQLiteBlob } | null;
    if (
      journal === null ||
      usage === null ||
      attributionRow === null ||
      journal.base_revision_count + 1 !== revisionCount
    ) {
      throw new DurableLedgerInvariantError(
        "provider usage reconciliation child set is incomplete");
    }
    const attribution = decodeStoredCanonical(
      UsageAttributionRevisionSchema,
      attributionRow.message,
      "stored provider usage reconciliation attribution is invalid");
    const request = decodeStoredCanonical(
      RecordAgentTurnProviderUsageRequestSchema,
      journal.normalized_request,
      "stored provider usage reconciliation request is invalid");
    const response = decodeStoredCanonical(
      RecordAgentTurnProviderUsageResponseSchema,
      journal.response,
      "stored provider usage reconciliation response is invalid");
    const binding = lgcFindAgentTurnProviderBinding(ctx, turnUid);
    if (
      request.evidence.byteLength !== 0 ||
      request.turnUid !== turnUid ||
      request.idempotencyKey !== journal.idempotency_key ||
      request.baseUsageRevisionCount !== journal.base_revision_count ||
      request.validatorRef !== journal.validator_ref ||
      !bytesEqual(
        request.providerTurnBindingSha256,
        journal.provider_turn_binding_sha256) ||
      !bytesEqual(
        request.evidenceSchemaSha256,
        journal.evidence_schema_sha256) ||
      !bytesEqual(request.evidenceSha256, journal.evidence_sha256) ||
      !bytesEqual(
        createHash("sha256").update(journal.normalized_request).digest(),
        journal.normalized_request_sha256) ||
      !bytesEqual(
        createHash("sha256").update(journal.response).digest(),
        journal.response_sha256) ||
      response.attribution === undefined ||
      !equals(
        UsageAttributionRevisionSchema,
        response.attribution,
        attribution) ||
      request.correctedCumulativeUsage === undefined ||
      !equals(
        TurnUsageSchema,
        request.correctedCumulativeUsage,
        attribution.cumulativeUsage!) ||
      request.providerOccurredAt === undefined ||
      !equals(
        TimestampSchema,
        request.providerOccurredAt,
        attribution.occurredAt!) ||
      attribution.sourceEvidenceSha256 === undefined ||
      !bytesEqual(request.evidenceSha256, attribution.sourceEvidenceSha256) ||
      !bytesEqual(
        journal.occurred_at,
        canonicalProtoBytes(TimestampSchema, attribution.occurredAt!)) ||
      !bytesEqual(
        journal.accounted_at,
        canonicalProtoBytes(TimestampSchema, attribution.accountedAt!)) ||
      !bytesEqual(
        journal.reconciliation_sha256,
        providerUsageReconciliationDigest({
          normalizedRequestSha256: journal.normalized_request_sha256,
          responseSha256: journal.response_sha256,
          occurredAt: journal.occurred_at,
          accountedAt: journal.accounted_at,
        })) ||
      binding === undefined ||
      !bytesEqual(
        createHash("sha256")
          .update(canonicalProtoBytes(AgentTurnProviderBindingSchema, binding))
          .digest(),
        journal.provider_turn_binding_sha256)
    ) {
      throw new DurableLedgerInvariantError(
        "provider usage reconciliation journal is inconsistent");
    }
    const executionLeaseUid = requireText(
      attribution.executionLeaseUid,
      "provider reconciliation execution lease uid");
    const baseRow = ctx.database.query(
      `SELECT message FROM usage_attribution_revisions
       WHERE turn_uid = ? AND revision_count = ?`).get(turnUid, journal.base_revision_count) as {
      message: SQLiteBlob;
    } | null;
    const base = baseRow === null
      ? undefined
      : decodeStoredCanonical(
        UsageAttributionRevisionSchema,
        baseRow.message,
        "stored provider usage reconciliation base is invalid");
    if (
      base?.cumulativeUsage === undefined ||
      attribution.cumulativeUsage === undefined
    ) {
      throw new DurableLedgerInvariantError(
        "provider usage reconciliation lost cumulative truth");
    }
    const delta = subtractReconciledTurnUsage(
      attribution.cumulativeUsage,
      base.cumulativeUsage);
    if (
      decodeSignedMagnitude(usage.prompt_token_delta) !==
        delta.promptTokenCount ||
      decodeSignedMagnitude(usage.completion_token_delta) !==
        delta.completionTokenCount ||
      decodeSignedMagnitude(usage.cached_prompt_token_delta) !==
        delta.cachedPromptTokenCount ||
      decodeSignedMagnitude(usage.cost_delta_micros) !==
        delta.costAmountMicros ||
      !bytesEqual(
        usage.adjustment_sha256,
        providerUsageAdjustmentDigest({
          turnUid,
          revisionCount,
          delta,
        }))
    ) {
      throw new DurableLedgerInvariantError(
        "provider usage reconciliation adjustment conflicts");
    }
    const expectedBudgets = (ctx.database.query(
      `SELECT COUNT(*) AS count FROM execution_lease_budget_bindings
       WHERE execution_lease_uid = ?`).get(executionLeaseUid) as { count: number }).count;
    const actualBudgets = (ctx.database.query(
      `SELECT COUNT(*) AS count FROM budget_reconciliation_adjustments
       WHERE turn_uid = ? AND revision_count = ?`).get(turnUid, revisionCount) as { count: number }).count;
    const expectedAggregates = (ctx.database.query(
      `SELECT COUNT(*) AS count FROM execution_lease_aggregate_bindings
       WHERE execution_lease_uid = ?`).get(executionLeaseUid) as { count: number }).count;
    const actualAggregates = (ctx.database.query(
      `SELECT COUNT(*) AS count
       FROM dispatch_aggregate_reconciliation_adjustments
       WHERE turn_uid = ? AND revision_count = ?`).get(turnUid, revisionCount) as { count: number }).count;
    if (
      actualBudgets !== expectedBudgets ||
      actualAggregates !== expectedAggregates
    ) {
      throw new DurableLedgerInvariantError(
        "provider usage reconciliation binding coverage is incomplete");
    }
    const budgetAdjustments = ctx.database.query(
      `SELECT adjustment.budget_uid, adjustment.source_revision_count,
              adjustment.execution_lease_uid,
              adjustment.budget_revision_count, adjustment.window_key,
              adjustment.reservation_sha256, adjustment.token_delta,
              adjustment.cost_currency_ref,
              adjustment.cost_delta_micros, adjustment.change_seq,
              adjustment.adjustment_sha256,
              charge.token_delta AS charge_token_delta,
              charge.token_delta_negative,
              charge.cost_currency_ref AS charge_cost_currency_ref,
              charge.cost_delta_micros AS charge_cost_delta_micros,
              charge.cost_delta_negative,
              charge.change_seq AS charge_change_seq
       FROM budget_reconciliation_adjustments AS adjustment
       JOIN budget_charge_entries AS charge
         ON charge.budget_uid = adjustment.budget_uid
        AND charge.turn_uid = adjustment.turn_uid
        AND charge.revision_count = adjustment.revision_count
       WHERE adjustment.turn_uid = ? AND adjustment.revision_count = ?
       ORDER BY adjustment.budget_uid`).all(turnUid, revisionCount) as Array<{
      budget_uid: string;
      source_revision_count: number;
      execution_lease_uid: string;
      budget_revision_count: number;
      window_key: SQLiteBlob;
      reservation_sha256: SQLiteBlob;
      token_delta: SQLiteBlob;
      cost_currency_ref: string;
      cost_delta_micros: SQLiteBlob;
      change_seq: SQLiteBlob;
      adjustment_sha256: SQLiteBlob;
      charge_token_delta: SQLiteBlob;
      token_delta_negative: number;
      charge_cost_currency_ref: string | null;
      charge_cost_delta_micros: SQLiteBlob | null;
      cost_delta_negative: number;
      charge_change_seq: SQLiteBlob;
    }>;
    for (const row of budgetAdjustments) {
      const tokenDelta = decodeSignedMagnitude(row.token_delta);
      const costDelta = decodeSignedMagnitude(row.cost_delta_micros);
      if (
        row.source_revision_count !== journal.base_revision_count ||
        row.execution_lease_uid !== executionLeaseUid ||
        row.cost_currency_ref !== delta.costCurrencyRef ||
        signedEntryValue(
          row.charge_token_delta,
          row.token_delta_negative) !== tokenDelta ||
        (
          row.charge_cost_delta_micros === null
            ? row.charge_cost_currency_ref !== null ||
              row.cost_delta_negative !== 0 ||
              costDelta !== 0n
            : row.charge_cost_currency_ref !== delta.costCurrencyRef ||
              signedEntryValue(
                row.charge_cost_delta_micros,
                row.cost_delta_negative) !== costDelta
        ) ||
        !bytesEqual(row.change_seq, row.charge_change_seq) ||
        !bytesEqual(
          row.adjustment_sha256,
          providerBudgetAdjustmentDigest({
            attribution,
            budgetUid: row.budget_uid,
            sourceRevisionCount: row.source_revision_count,
            budgetRevisionCount: row.budget_revision_count,
            windowKey: row.window_key,
            reservationSha256: row.reservation_sha256,
            tokenDelta,
            costDelta,
          }))
      ) {
        throw new DurableLedgerInvariantError(
          "provider Budget reconciliation adjustment is inconsistent");
      }
    }
    const aggregateAdjustments = ctx.database.query(
      `SELECT adjustment.dispatch_uid, adjustment.limit_kind,
              adjustment.execution_lease_uid,
              adjustment.aggregate_reservation_sha256,
              adjustment.allocation_sha256,
              adjustment.lease_binding_sha256,
              adjustment.amount_delta, adjustment.adjustment_sha256,
              charge.amount_delta AS charge_amount_delta,
              charge.amount_delta_negative, charge.charge_sha256
       FROM dispatch_aggregate_reconciliation_adjustments AS adjustment
       JOIN dispatch_aggregate_charge_entries AS charge
         ON charge.dispatch_uid = adjustment.dispatch_uid
        AND charge.limit_kind = adjustment.limit_kind
        AND charge.turn_uid = adjustment.turn_uid
        AND charge.revision_count = adjustment.revision_count
       WHERE adjustment.turn_uid = ? AND adjustment.revision_count = ?
       ORDER BY adjustment.dispatch_uid, adjustment.limit_kind`).all(turnUid, revisionCount) as Array<{
      dispatch_uid: string;
      limit_kind: number;
      execution_lease_uid: string;
      aggregate_reservation_sha256: SQLiteBlob;
      allocation_sha256: SQLiteBlob;
      lease_binding_sha256: SQLiteBlob;
      amount_delta: SQLiteBlob;
      adjustment_sha256: SQLiteBlob;
      charge_amount_delta: SQLiteBlob;
      amount_delta_negative: number;
      charge_sha256: SQLiteBlob;
    }>;
    for (const row of aggregateAdjustments) {
      const amountDelta = decodeSignedMagnitude(row.amount_delta);
      const limitKind = row.limit_kind as
        | BudgetLimitKind.TOKEN_COUNT
        | BudgetLimitKind.COST;
      if (
        row.execution_lease_uid !== executionLeaseUid ||
        signedEntryValue(
          row.charge_amount_delta,
          row.amount_delta_negative) !== amountDelta ||
        !bytesEqual(
          row.charge_sha256,
          dispatchAggregateChargeDigest({
            attribution,
            limitKind,
            amountDelta: abs(amountDelta),
            leaseBindingSha256: row.lease_binding_sha256,
          })) ||
        !bytesEqual(
          row.adjustment_sha256,
          providerAggregateAdjustmentDigest({
            attribution,
            limitKind,
            amountDelta,
            reservationSha256: row.aggregate_reservation_sha256,
            allocationSha256: row.allocation_sha256,
            bindingSha256: row.lease_binding_sha256,
          }))
      ) {
        throw new DurableLedgerInvariantError(
          "provider Dispatch reconciliation adjustment is inconsistent");
      }
    }
  }
