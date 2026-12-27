/**
 * Validator and projection helpers extracted from
 * DurableSpaceLedgerRepository (Task 4c).
 *
 * Each was a #private method whose only dependency was #database, with no reference
 * to any other class member. Converted to module-level functions of
 * (database, ...args) so sibling domain modules can call them; ECMAScript #private
 * members cannot cross module boundaries. Behaviour unchanged.
 */

import {
  Database,
} from "bun:sqlite";
import {
  create,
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
  UsageCaps,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  BudgetLimitKind,
  DispatchSchema,
  MonetaryAmountSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  AgentSession,
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";




import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";


import {
  canonicalHostUsagePricingBasis,
  type HostUsagePricingBasis,
} from "./host-usage-pricing.ts";
import {
  DispatchTargetAdmissionPlanRow,
  ExecutionLeaseAggregateBinding,
  ExecutionLeaseDatabaseRow,
  ExecutionLeasePricingBindingRow,
  bytesEqual,
  compareTimestamps,
  decodeSequence,
  decodeStoredCanonical,
  dispatchAggregateAllocationDigest,
  dispatchAggregateAllocationSetDigest,
  dispatchAggregatePlanBindingDigest,
  dispatchAggregateReservationDigest,
  encodeSequence,
  errorMessage,
  executionLeaseAggregateBindingDigest,
  requireMessage,
  requireNoWiderUsageCaps,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import {
  SQLiteBlob,
} from "./durable-space-ledger.ts";

export function readExecutionLeaseAggregateBindingIdentitySetInsideTransaction(
  database: Database,
  executionLeaseUid: string,
): ExecutionLeaseAggregateBinding[] {
  return (database.query(
    `SELECT limit_kind, dispatch_uid, aggregate_reservation_sha256,
            allocation_sha256, binding_sha256
     FROM execution_lease_aggregate_bindings
     WHERE execution_lease_uid = ?
     ORDER BY limit_kind`,
  ).all(executionLeaseUid) as Array<{
    limit_kind: number;
    dispatch_uid: string;
    aggregate_reservation_sha256: SQLiteBlob;
    allocation_sha256: SQLiteBlob;
    binding_sha256: SQLiteBlob;
  }>).map((row) => ({
    limitKind: row.limit_kind as
      | BudgetLimitKind.TOKEN_COUNT
      | BudgetLimitKind.COST,
    dispatchUid: row.dispatch_uid,
    reservationSha256: Uint8Array.from(
      row.aggregate_reservation_sha256,
    ),
    allocationSha256: Uint8Array.from(row.allocation_sha256),
    bindingSha256: Uint8Array.from(row.binding_sha256),
  }));
}

export function executionLeaseRow(
  database: Database,
  executionLeaseUid: string): ExecutionLeaseDatabaseRow {
  const row = database.query(
    `SELECT execution_lease_uid, worker_ref, nonce, host_signature, state, message
     FROM execution_leases WHERE execution_lease_uid = ?`,
  ).get(executionLeaseUid) as ExecutionLeaseDatabaseRow | null;
  if (row === null) {
    throw new DurableLedgerInvariantError(`ExecutionLease does not exist: ${executionLeaseUid}`);
  }
  return row;
}

export function validateExecutionLeaseAggregateAdmission(
  database: Database,
  lease: ExecutionLease,
  planRow: DispatchTargetAdmissionPlanRow,
  targetCaps: UsageCaps,
  admittedAt: MessageShape<typeof TimestampSchema>,
): readonly ExecutionLeaseAggregateBinding[] {
  const dispatch = readRequired(database, 
    "dispatches",
    "dispatch_uid",
    planRow.dispatch_uid,
    DispatchSchema,
  );
  const requested = dispatch.requestedUsageCaps?.aggregateCaps;
  const planBinding = database.query(
    `SELECT target_plan_sha256, allocation_set_sha256, admitted_at,
            binding_sha256
     FROM dispatch_target_aggregate_plan_bindings
     WHERE dispatch_uid = ? AND turn_uid = ?`,
  ).get(planRow.dispatch_uid, lease.turnUid!) as {
    target_plan_sha256: SQLiteBlob;
    allocation_set_sha256: SQLiteBlob;
    admitted_at: SQLiteBlob;
    binding_sha256: SQLiteBlob;
  } | null;
  if (requested === undefined) {
    if (planBinding !== null) {
      throw new DurableLedgerInvariantError(
        "non-aggregate Dispatch has an aggregate target binding",
      );
    }
    return [];
  }
  if (planBinding === null) {
    throw new DurableLedgerInvariantError(
      "aggregate-capped Dispatch lost its target allocation binding",
    );
  }
  const requestedCapsBytes = canonicalProtoBytes(UsageCapsSchema, requested);
  const requestedCapsSha256 = createHash("sha256")
    .update(requestedCapsBytes)
    .digest();
  const rows = database.query(
    `SELECT allocation.limit_kind, allocation.cost_currency_ref,
            allocation.aggregate_reservation_sha256,
            allocation.plan_binding_sha256, allocation.total_amount,
            allocation.remaining_amount, allocation.allocation_sha256,
            allocation.released_at,
            reservation.maximum_amount, reservation.spent_amount,
            reservation.reserved_amount, reservation.admitted_at,
            reservation.policy_revision_sha256,
            reservation.requested_caps_sha256
     FROM dispatch_target_aggregate_allocations AS allocation
     JOIN dispatch_aggregate_reservations AS reservation
       ON reservation.dispatch_uid = allocation.dispatch_uid
      AND reservation.limit_kind = allocation.limit_kind
      AND reservation.reservation_sha256 =
        allocation.aggregate_reservation_sha256
     WHERE allocation.dispatch_uid = ? AND allocation.turn_uid = ?
     ORDER BY allocation.limit_kind`,
  ).all(planRow.dispatch_uid, lease.turnUid!) as Array<{
    limit_kind: number;
    cost_currency_ref: string | null;
    aggregate_reservation_sha256: SQLiteBlob;
    plan_binding_sha256: SQLiteBlob;
    total_amount: SQLiteBlob;
    remaining_amount: SQLiteBlob;
    allocation_sha256: SQLiteBlob;
    released_at: SQLiteBlob | null;
    maximum_amount: SQLiteBlob;
    spent_amount: SQLiteBlob;
    reserved_amount: SQLiteBlob;
    admitted_at: SQLiteBlob;
    policy_revision_sha256: SQLiteBlob;
    requested_caps_sha256: SQLiteBlob;
  }>;
  const expectedKinds = [
    ...(requested.maximumTokenCount === undefined
      ? []
      : [BudgetLimitKind.TOKEN_COUNT]),
    ...(requested.maximumCost === undefined
      ? []
      : [BudgetLimitKind.COST]),
  ];
  if (
    rows.length !== expectedKinds.length ||
    !bytesEqual(planBinding.target_plan_sha256, planRow.plan_sha256) ||
    !bytesEqual(planBinding.admitted_at, canonicalProtoBytes(
      TimestampSchema,
      admittedAt,
    ))
  ) {
    throw new DurableLedgerInvariantError(
      "Dispatch aggregate allocation set is incomplete",
    );
  }
  const digestEntries: Array<{
    limitKind: BudgetLimitKind.TOKEN_COUNT | BudgetLimitKind.COST;
    allocationSha256: Uint8Array;
  }> = [];
  const bindings: ExecutionLeaseAggregateBinding[] = [];
  const aggregateCeiling = create(UsageCapsSchema);
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const limitKind = expectedKinds[index] as
      | BudgetLimitKind.TOKEN_COUNT
      | BudgetLimitKind.COST;
    const totalAmount = decodeSequence(row.total_amount);
    const remainingAmount = decodeSequence(row.remaining_amount);
    const maximumAmount = decodeSequence(row.maximum_amount);
    const spentAmount = decodeSequence(row.spent_amount);
    const reservedAmount = decodeSequence(row.reserved_amount);
    const currencyRef = limitKind === BudgetLimitKind.COST
      ? requested.maximumCost!.currencyRef
      : undefined;
    const reservationDigest = dispatchAggregateReservationDigest({
      dispatchUid: planRow.dispatch_uid,
      limitKind,
      ...(currencyRef === undefined ? {} : { currencyRef }),
      maximumAmount,
      admittedAt,
      policyRevisionSha256: row.policy_revision_sha256,
      requestedCapsSha256,
    });
    const allocationDigest = dispatchAggregateAllocationDigest({
      dispatchUid: planRow.dispatch_uid,
      turnUid: lease.turnUid!,
      limitKind,
      ...(currencyRef === undefined ? {} : { currencyRef }),
      amount: totalAmount,
      reservationSha256: row.aggregate_reservation_sha256,
      targetPlanSha256: planRow.plan_sha256,
    });
    const targetAmount = limitKind === BudgetLimitKind.TOKEN_COUNT
      ? targetCaps.maximumTokenCount
      : targetCaps.maximumCost?.amountMicros;
    if (
      row.limit_kind !== limitKind ||
      row.cost_currency_ref !== (currencyRef ?? null) ||
      row.released_at !== null ||
      remainingAmount > totalAmount ||
      totalAmount !== targetAmount ||
      spentAmount > (1n << 64n) - 1n ||
      reservedAmount > maximumAmount ||
      spentAmount + reservedAmount > maximumAmount ||
      !bytesEqual(row.admitted_at, canonicalProtoBytes(
        TimestampSchema,
        admittedAt,
      )) ||
      !bytesEqual(row.requested_caps_sha256, requestedCapsSha256) ||
      !bytesEqual(row.aggregate_reservation_sha256, reservationDigest) ||
      !bytesEqual(row.allocation_sha256, allocationDigest) ||
      !bytesEqual(row.plan_binding_sha256, planBinding.binding_sha256)
    ) {
      throw new DurableLedgerInvariantError(
        "Dispatch aggregate allocation binding is invalid",
      );
    }
    if (limitKind === BudgetLimitKind.TOKEN_COUNT) {
      aggregateCeiling.maximumTokenCount = remainingAmount;
    } else {
      aggregateCeiling.maximumCost = create(MonetaryAmountSchema, {
        currencyRef: currencyRef!,
        amountMicros: remainingAmount,
      });
    }
    digestEntries.push({ limitKind, allocationSha256: allocationDigest });
    bindings.push({
      limitKind,
      dispatchUid: planRow.dispatch_uid,
      reservationSha256: Uint8Array.from(
        row.aggregate_reservation_sha256,
      ),
      allocationSha256: Uint8Array.from(row.allocation_sha256),
      bindingSha256: executionLeaseAggregateBindingDigest({
        executionLeaseUid: lease.executionLeaseUid,
        dispatchUid: planRow.dispatch_uid,
        turnUid: lease.turnUid!,
        limitKind,
        reservationSha256: row.aggregate_reservation_sha256,
        allocationSha256: row.allocation_sha256,
        authoritySha256: lease.authoritySha256,
      }),
    });
  }
  const allocationSetSha256 =
    dispatchAggregateAllocationSetDigest(digestEntries);
  const bindingSha256 = dispatchAggregatePlanBindingDigest({
    dispatchUid: planRow.dispatch_uid,
    turnUid: lease.turnUid!,
    targetPlanSha256: planRow.plan_sha256,
    allocationSetSha256,
    admittedAt,
  });
  if (
    !bytesEqual(
      planBinding.allocation_set_sha256,
      allocationSetSha256,
    ) ||
    !bytesEqual(planBinding.binding_sha256, bindingSha256)
  ) {
    throw new DurableLedgerInvariantError(
      "Dispatch aggregate allocation-set digest is invalid",
    );
  }
  requireNoWiderUsageCaps(
    requireMessage(
      lease.authority?.resources,
      "ExecutionLease.authority.resources",
    ),
    aggregateCeiling,
    "Dispatch aggregate allocation",
  );
  return bindings;
}

export function insertExecutionLeasePricingBinding(
  database: Database,
  executionLeaseUid: string,
  basis: HostUsagePricingBasis,
  boundAt: MessageShape<typeof TimestampSchema>,
): void {
  database.query(
    `INSERT INTO execution_lease_pricing_bindings(
       execution_lease_uid, harness_ref, provider_ref, model_ref,
       currency_ref, valid_from, valid_before,
       uncached_prompt_micros_per_million_tokens,
       cached_prompt_micros_per_million_tokens,
       completion_micros_per_million_tokens, policy_ref,
       policy_revision_sha256, pricing_basis,
       pricing_basis_sha256, bound_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    executionLeaseUid,
    basis.harnessRef,
    basis.providerRef,
    basis.modelRef,
    basis.currencyRef,
    toBinary(TimestampSchema, basis.validFrom, { writeUnknownFields: false }),
    toBinary(TimestampSchema, basis.validBefore, { writeUnknownFields: false }),
    encodeSequence(basis.uncachedPromptMicrosPerMillionTokens),
    encodeSequence(basis.cachedPromptMicrosPerMillionTokens),
    encodeSequence(basis.completionMicrosPerMillionTokens),
    basis.policyRef,
    basis.policyRevisionSha256,
    basis.canonicalBytes,
    basis.sha256,
    toBinary(TimestampSchema, boundAt, { writeUnknownFields: false }),
  );
}

export function readExecutionLeasePricingBinding(
  database: Database,
  lease: ExecutionLease,
  session: AgentSession,
): HostUsagePricingBasis | undefined {
  const disposition = database.query(
    `SELECT pricing_resolved, pricing_basis_sha256
     FROM execution_leases WHERE execution_lease_uid = ?`,
  ).get(lease.executionLeaseUid) as {
    pricing_resolved: number;
    pricing_basis_sha256: SQLiteBlob | null;
  } | null;
  if (
    disposition === null ||
    ![0, 1].includes(disposition.pricing_resolved) ||
    (disposition.pricing_basis_sha256 !== null &&
      disposition.pricing_basis_sha256.byteLength !== 32)
  ) {
    throw new DurableLedgerInvariantError(
      "lease pricing disposition is invalid",
    );
  }
  const row = database.query(
    `SELECT harness_ref, provider_ref, model_ref, currency_ref,
            valid_from, valid_before,
            uncached_prompt_micros_per_million_tokens,
            cached_prompt_micros_per_million_tokens,
            completion_micros_per_million_tokens, policy_ref,
            policy_revision_sha256, pricing_basis,
            pricing_basis_sha256, bound_at
     FROM execution_lease_pricing_bindings WHERE execution_lease_uid = ?`,
  ).get(lease.executionLeaseUid) as ExecutionLeasePricingBindingRow | null;
  if (row === null) {
    if (
      disposition.pricing_basis_sha256 !== null ||
      lease.authority?.resources?.maximumCost !== undefined
    ) {
      throw new DurableLedgerInvariantError(
        "lease lost its durable pricing binding",
      );
    }
    return undefined;
  }
  if (
    disposition.pricing_resolved !== 1 ||
    disposition.pricing_basis_sha256 === null
  ) {
    throw new DurableLedgerInvariantError(
      "lease pricing disposition conflicts with its binding",
    );
  }
  const validFrom = decodeStoredCanonical(
    TimestampSchema,
    row.valid_from,
    "stored pricing valid_from is invalid",
  );
  const validBefore = decodeStoredCanonical(
    TimestampSchema,
    row.valid_before,
    "stored pricing valid_before is invalid",
  );
  decodeStoredCanonical(
    TimestampSchema,
    row.bound_at,
    "stored pricing bound_at is invalid",
  );
  const fields = {
    harnessRef: row.harness_ref,
    providerRef: row.provider_ref,
    modelRef: row.model_ref,
    currencyRef: row.currency_ref,
    validFrom,
    validBefore,
    uncachedPromptMicrosPerMillionTokens: decodeSequence(
      row.uncached_prompt_micros_per_million_tokens,
    ),
    cachedPromptMicrosPerMillionTokens: decodeSequence(
      row.cached_prompt_micros_per_million_tokens,
    ),
    completionMicrosPerMillionTokens: decodeSequence(
      row.completion_micros_per_million_tokens,
    ),
    policyRef: row.policy_ref,
    policyRevisionSha256: Uint8Array.from(row.policy_revision_sha256),
  };
  let canonical: Uint8Array;
  try {
    canonical = canonicalHostUsagePricingBasis(fields);
  } catch (error) {
    throw new DurableLedgerInvariantError(
      `stored pricing binding is invalid: ${errorMessage(error)}`,
    );
  }
  const digest = createHash("sha256").update(canonical).digest();
  const maximumCost = lease.authority?.resources?.maximumCost;
  if (
    lease.issuedAt === undefined ||
    lease.expiresAt === undefined ||
    fields.harnessRef !== session.harnessRef ||
    fields.providerRef !== session.providerRef ||
    fields.modelRef !== session.modelRef ||
    compareTimestamps(fields.validFrom, lease.issuedAt) > 0 ||
    compareTimestamps(lease.expiresAt, fields.validBefore) > 0 ||
    !bytesEqual(canonical, row.pricing_basis) ||
    !bytesEqual(digest, row.pricing_basis_sha256) ||
    !bytesEqual(digest, disposition.pricing_basis_sha256) ||
    (maximumCost !== undefined &&
      fields.currencyRef !== maximumCost.currencyRef)
  ) {
    throw new DurableLedgerInvariantError(
      "stored pricing binding lost its immutable lease mirror",
    );
  }
  return {
    ...fields,
    canonicalBytes: canonical,
    sha256: Uint8Array.from(digest),
  };
}

export function releaseDispatchAggregateAllocationsForTurnInsideTransaction(
  database: Database,
  turnUid: string,
  releasedAt: MessageShape<typeof TimestampSchema>,
): void {
  const rows = database.query(
    `SELECT dispatch_uid, limit_kind, aggregate_reservation_sha256,
            allocation_sha256, remaining_amount
     FROM dispatch_target_aggregate_allocations
     WHERE turn_uid = ? AND released_at IS NULL
     ORDER BY limit_kind`,
  ).all(turnUid) as Array<{
    dispatch_uid: string;
    limit_kind: number;
    aggregate_reservation_sha256: SQLiteBlob;
    allocation_sha256: SQLiteBlob;
    remaining_amount: SQLiteBlob;
  }>;
  for (const row of rows) {
    const reservation = database.query(
      `SELECT reserved_amount FROM dispatch_aggregate_reservations
       WHERE dispatch_uid = ? AND limit_kind = ?
         AND reservation_sha256 = ?`,
    ).get(
      row.dispatch_uid,
      row.limit_kind,
      row.aggregate_reservation_sha256,
    ) as { reserved_amount: SQLiteBlob } | null;
    if (reservation === null) {
      throw new DurableLedgerInvariantError(
        "Dispatch aggregate allocation lost its reservation",
      );
    }
    const remaining = decodeSequence(row.remaining_amount);
    const reserved = decodeSequence(reservation.reserved_amount);
    if (remaining > reserved) {
      throw new DurableLedgerInvariantError(
        "Dispatch aggregate allocation exceeds its reservation projection",
      );
    }
    database.query(
      `UPDATE dispatch_aggregate_reservations
       SET reserved_amount = ?
       WHERE dispatch_uid = ? AND limit_kind = ?
         AND reservation_sha256 = ?`,
    ).run(
      encodeSequence(reserved - remaining),
      row.dispatch_uid,
      row.limit_kind,
      row.aggregate_reservation_sha256,
    );
    database.query(
      `UPDATE dispatch_target_aggregate_allocations
       SET remaining_amount = zeroblob(8), released_at = ?
       WHERE dispatch_uid = ? AND turn_uid = ? AND limit_kind = ?
         AND allocation_sha256 = ? AND released_at IS NULL`,
    ).run(
      canonicalProtoBytes(TimestampSchema, releasedAt),
      row.dispatch_uid,
      turnUid,
      row.limit_kind,
      row.allocation_sha256,
    );
  }
}
