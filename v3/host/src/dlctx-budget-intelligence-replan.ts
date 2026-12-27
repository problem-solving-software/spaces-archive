import type { Database } from "bun:sqlite";
import type { MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  bytesEqual,
  compareTimestamps,
  decodeSequence,
  decodeStoredCanonical,
  digestLengthFramed,
  encodeSequence,
} from "./durable-space-ledger-support.ts";
import type { SQLiteBlob } from "./durable-host-security-utils.ts";
import {
  intelligenceTurnCancellationRequestDigest,
} from "./dlctx-accounting-cap-intelligence-targets.ts";
import { budgetReplanChildSetDigest } from "./dls-budget-group0.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";

const UTF8_ENCODER = new TextEncoder();

export interface IntelligenceBudgetInvalidationPlan {
  readonly turnUid: string;
  readonly budgetUid: string;
  readonly revisionCount: number;
  readonly changeSeq: Uint8Array;
  readonly budgetRevisionCount: number;
  readonly windowKey: Uint8Array;
  readonly reservationSha256: Uint8Array;
  readonly maximumAdditionalTokens?: bigint;
  readonly currencyRef?: string;
  readonly maximumAdditionalCost?: bigint;
  readonly invalidatedAt: MessageShape<typeof TimestampSchema>;
  readonly invalidationSha256: Uint8Array;
}

export function intelligenceTurnBudgetInvalidationDigest(input: Omit<
  IntelligenceBudgetInvalidationPlan,
  "invalidationSha256"
>): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.intelligence-turn-budget-invalidation.v1"),
    UTF8_ENCODER.encode(input.turnUid),
    UTF8_ENCODER.encode(input.budgetUid),
    encodeSequence(BigInt(input.revisionCount)),
    input.changeSeq,
    encodeSequence(BigInt(input.budgetRevisionCount)),
    input.windowKey,
    input.reservationSha256,
    input.maximumAdditionalTokens === undefined
      ? new Uint8Array()
      : encodeSequence(input.maximumAdditionalTokens),
    UTF8_ENCODER.encode(input.currencyRef ?? ""),
    input.maximumAdditionalCost === undefined
      ? new Uint8Array()
      : encodeSequence(input.maximumAdditionalCost),
    canonicalProtoBytes(TimestampSchema, input.invalidatedAt),
  ]);
}

export function planIntelligenceTurnBudgetInvalidation(input: {
  readonly database: Database;
  readonly turnUid: string;
  readonly budgetUid: string;
  readonly revisionCount: number;
  readonly changeSeq: Uint8Array;
  readonly budgetRevisionCount: number;
  readonly windowKey: Uint8Array;
  readonly reservationSha256: Uint8Array;
  readonly oldRemainingTokens?: bigint;
  readonly newRemainingTokens?: bigint;
  readonly oldRemainingCost?: bigint;
  readonly newRemainingCost?: bigint;
  readonly currencyRef?: string;
  readonly invalidatedAt: MessageShape<typeof TimestampSchema>;
}): IntelligenceBudgetInvalidationPlan | undefined {
  const narrowed =
    input.oldRemainingTokens !== input.newRemainingTokens ||
    input.oldRemainingCost !== input.newRemainingCost;
  if (!narrowed) return undefined;
  const row = input.database.query(
    `SELECT execution.state, binding.budget_revision_count,
            binding.window_key, binding.reservation_sha256
     FROM intelligence_turn_executions AS execution
     JOIN intelligence_turn_budget_bindings AS binding
       ON binding.turn_uid = execution.turn_uid
      AND binding.budget_uid = ?
     WHERE execution.turn_uid = ?
       AND NOT EXISTS (
         SELECT 1 FROM intelligence_turn_cancellation_requests AS request
         WHERE request.turn_uid = execution.turn_uid
       )`,
  ).get(input.budgetUid, input.turnUid) as {
    state: number;
    budget_revision_count: number;
    window_key: SQLiteBlob;
    reservation_sha256: SQLiteBlob;
  } | null;
  if (row === null || row.state !== 1) return undefined;
  if (
    row.budget_revision_count !== input.budgetRevisionCount ||
    !bytesEqual(row.window_key, input.windowKey) ||
    !bytesEqual(row.reservation_sha256, input.reservationSha256)
  ) {
    throw new DurableLedgerInvariantError(
      "Budget cap replan lost a running Intelligence binding",
    );
  }
  const fields = {
    turnUid: input.turnUid,
    budgetUid: input.budgetUid,
    revisionCount: input.revisionCount,
    changeSeq: input.changeSeq,
    budgetRevisionCount: input.budgetRevisionCount,
    windowKey: input.windowKey,
    reservationSha256: input.reservationSha256,
    ...(input.newRemainingTokens === undefined
      ? {}
      : { maximumAdditionalTokens: input.newRemainingTokens }),
    ...(input.newRemainingCost === undefined
      ? {}
      : {
          currencyRef: input.currencyRef!,
          maximumAdditionalCost: input.newRemainingCost,
        }),
    invalidatedAt: input.invalidatedAt,
  };
  return {
    ...fields,
    invalidationSha256: intelligenceTurnBudgetInvalidationDigest(fields),
  };
}

export function planIntelligenceTurnBudgetInvalidations(
  database: Database,
  budgetUid: string,
  revisionCount: number,
  changeSeq: Uint8Array,
  invalidatedAt: MessageShape<typeof TimestampSchema>,
  plans: readonly {
    readonly row: {
      readonly turn_uid: string;
      readonly budget_revision_count: number;
      readonly window_key: SQLiteBlob;
      readonly reservation_sha256: SQLiteBlob;
      readonly cost_currency_ref: string | null;
    };
    readonly oldRemainingTokens: bigint | undefined;
    readonly newRemainingTokens: bigint | undefined;
    readonly oldRemainingCost: bigint | undefined;
    readonly newRemainingCost: bigint | undefined;
  }[],
): readonly IntelligenceBudgetInvalidationPlan[] {
  return plans.flatMap((plan) => {
    const invalidation = planIntelligenceTurnBudgetInvalidation({
      database,
      turnUid: plan.row.turn_uid,
      budgetUid,
      revisionCount,
      changeSeq,
      budgetRevisionCount: plan.row.budget_revision_count,
      windowKey: plan.row.window_key,
      reservationSha256: plan.row.reservation_sha256,
      ...(plan.oldRemainingTokens === undefined
        ? {}
        : { oldRemainingTokens: plan.oldRemainingTokens }),
      ...(plan.newRemainingTokens === undefined
        ? {}
        : { newRemainingTokens: plan.newRemainingTokens }),
      ...(plan.oldRemainingCost === undefined
        ? {}
        : { oldRemainingCost: plan.oldRemainingCost }),
      ...(plan.newRemainingCost === undefined
        ? {}
        : {
            newRemainingCost: plan.newRemainingCost,
            currencyRef: plan.row.cost_currency_ref!,
          }),
      invalidatedAt,
    });
    return invalidation === undefined ? [] : [invalidation];
  });
}

export function planChildren(
  database: Database,
  budgetUid: string,
  revisionCount: number,
  changeSeq: Uint8Array,
  invalidatedAt: MessageShape<typeof TimestampSchema>,
  plans: Parameters<typeof planIntelligenceTurnBudgetInvalidations>[5],
): {
  invalidationSetDigest(leaseDigests: readonly Uint8Array[]): Uint8Array;
  insert(): void;
} {
  const intelligenceInvalidations = planIntelligenceTurnBudgetInvalidations(
    database,
    budgetUid,
    revisionCount,
    changeSeq,
    invalidatedAt,
    plans,
  );
  return {
    invalidationSetDigest: (leaseDigests) => budgetReplanChildSetDigest(
      "spaces.budget-replan-invalidation-set.v1",
      leaseDigests.concat(
        intelligenceInvalidations.map(({ invalidationSha256 }) =>
          invalidationSha256),
      ),
    ),
    insert: () => {
      for (const invalidation of intelligenceInvalidations) {
        insertIntelligenceTurnBudgetInvalidation(database, invalidation);
      }
    },
  };
}

export function insertIntelligenceTurnBudgetInvalidation(
  database: Database,
  plan: IntelligenceBudgetInvalidationPlan,
): void {
  database.query(
    `INSERT INTO intelligence_turn_budget_invalidations(
       turn_uid, budget_uid, revision_count, change_seq,
       budget_revision_count, window_key, reservation_sha256,
       maximum_additional_token_count, cost_currency_ref,
       maximum_additional_cost_micros, reason_ref, invalidated_at,
       invalidation_sha256
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'budget_replanned', ?, ?)`,
  ).run(
    plan.turnUid,
    plan.budgetUid,
    plan.revisionCount,
    plan.changeSeq,
    plan.budgetRevisionCount,
    plan.windowKey,
    plan.reservationSha256,
    plan.maximumAdditionalTokens === undefined
      ? null
      : encodeSequence(plan.maximumAdditionalTokens),
    plan.currencyRef ?? null,
    plan.maximumAdditionalCost === undefined
      ? null
      : encodeSequence(plan.maximumAdditionalCost),
    canonicalProtoBytes(TimestampSchema, plan.invalidatedAt),
    plan.invalidationSha256,
  );
  const requestSha256 = intelligenceTurnCancellationRequestDigest({
    turnUid: plan.turnUid,
    reasonRef: "budget_replanned",
    requestedAt: plan.invalidatedAt,
  });
  database.query(
    `INSERT INTO intelligence_turn_cancellation_requests(
       turn_uid, reason_ref, requested_at, request_sha256
     ) VALUES (?, 'budget_replanned', ?, ?)`,
  ).run(
    plan.turnUid,
    canonicalProtoBytes(TimestampSchema, plan.invalidatedAt),
    requestSha256,
  );
}

export function validateIntelligenceTurnBudgetInvalidations(input: {
  readonly database: Database;
  readonly budgetUid: string;
  readonly revisionCount: number;
  readonly changeSeq: Uint8Array;
  readonly replannedAt: MessageShape<typeof TimestampSchema>;
}): readonly Uint8Array[] {
  const rows = input.database.query(
    `SELECT turn_uid, budget_revision_count, window_key,
            reservation_sha256, maximum_additional_token_count,
            cost_currency_ref, maximum_additional_cost_micros,
            invalidated_at, invalidation_sha256
     FROM intelligence_turn_budget_invalidations
     WHERE budget_uid = ? AND revision_count = ?
     ORDER BY turn_uid`,
  ).all(input.budgetUid, input.revisionCount) as Array<{
    turn_uid: string;
    budget_revision_count: number;
    window_key: SQLiteBlob;
    reservation_sha256: SQLiteBlob;
    maximum_additional_token_count: SQLiteBlob | null;
    cost_currency_ref: string | null;
    maximum_additional_cost_micros: SQLiteBlob | null;
    invalidated_at: SQLiteBlob;
    invalidation_sha256: SQLiteBlob;
  }>;
  return rows.map((row) => {
    const invalidatedAt = decodeTimestamp(row.invalidated_at);
    const digest = intelligenceTurnBudgetInvalidationDigest({
      turnUid: row.turn_uid,
      budgetUid: input.budgetUid,
      revisionCount: input.revisionCount,
      changeSeq: input.changeSeq,
      budgetRevisionCount: row.budget_revision_count,
      windowKey: row.window_key,
      reservationSha256: row.reservation_sha256,
      ...(row.maximum_additional_token_count === null
        ? {}
        : {
            maximumAdditionalTokens: decodeBlob(row.maximum_additional_token_count),
          }),
      ...(row.maximum_additional_cost_micros === null
        ? {}
        : {
            currencyRef: row.cost_currency_ref!,
            maximumAdditionalCost: decodeBlob(
              row.maximum_additional_cost_micros,
            ),
          }),
      invalidatedAt,
    });
    if (
      compareTimestamps(invalidatedAt, input.replannedAt) !== 0 ||
      !bytesEqual(digest, row.invalidation_sha256)
    ) {
      throw new DurableLedgerInvariantError(
        "stored Intelligence Budget invalidation is inconsistent",
      );
    }
    return digest;
  });
}

export function validateChildren(
  database: Database,
  replan: {
    readonly budget_uid: string;
    readonly revision_count: number;
    readonly change_seq: Uint8Array;
  },
  replannedAt: MessageShape<typeof TimestampSchema>,
): readonly Uint8Array[] {
  return validateIntelligenceTurnBudgetInvalidations({
    database,
    budgetUid: replan.budget_uid,
    revisionCount: replan.revision_count,
    changeSeq: replan.change_seq,
    replannedAt,
  });
}

function decodeBlob(value: SQLiteBlob): bigint {
  if (value.byteLength !== 8) {
    throw new DurableLedgerInvariantError(
      "stored Intelligence Budget invalidation amount is invalid",
    );
  }
  return decodeSequence(value);
}

function decodeTimestamp(
  value: SQLiteBlob,
): MessageShape<typeof TimestampSchema> {
  return decodeStoredCanonical(
    TimestampSchema,
    value,
    "stored Intelligence Budget invalidation time is invalid",
  );
}
