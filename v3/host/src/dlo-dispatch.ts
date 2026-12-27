/**
 * Ledger operations extracted from DurableSpaceLedgerRepository. Readonly
 * constructor fields are threaded as explicit parameters. Behaviour unchanged.
 */

import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
  fromBinary,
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
  Turn,
  TurnUsage,
  UsageCaps,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AskSchema,
  AskState,
  BudgetLimitKind,
  DispatchStatus,
  DispatchStatusChangedSchema,
  DispatchTargetSchema,
  DispatchSchema,
  TurnSchema,
  UsageQuantitySchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  ExecutionLeaseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";

import type {
  Participant,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import {
  DispatchAggregateUsageCapViolationSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import type {
  UsageAttributionRevision,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  validateHostUsageCaps,
} from "./host-budget-policy.ts";
import { intelligenceTurnAggregateBindingDigest, resolveAggregateBindingsForExecution } from "./dlo-intelligence-budget.ts";
import {
  BudgetReservationPlan,
  BudgetTargetAdmissionEvaluation,
  DispatchAggregateAllocationPlan,
  DispatchAggregateReservationPlan,
  aggregateDispatchStatus,
  budgetAdmissionPlanDigest,
  budgetReservationSetDigest,
  bytesEqual,
  costQuantity,
  decodeSequence,
  dispatchAggregateAllocationDigest,
  dispatchAggregateAllocationSetDigest,
  dispatchAggregateChargeDigest,
  dispatchAggregatePlanBindingDigest,
  dispatchAggregateReservationDigest,
  encodeSequence,
  errorMessage,
  executionLeaseAggregateBindingDigest,
  moneyEqual,
  requireSpace,
  terminalDispatch,
  tokenQuantity,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import {
  updateEntity,
  executionLeaseRow,
} from "./durable-space-ledger-validators.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  BudgetAdmissionRuntimePlan,
} from "./durable-space-ledger.ts";
import {
  BudgetAdmissionRuntimePolicy,
} from "./durable-space-ledger.ts";

import {
  readMessages,
} from "./dlo-misc.ts";

export function applyTerminalDispatchSnapshot(
  database: Database,
  spaceUid: string,
  turn: Turn,
  snapshot: MessageShape<typeof DispatchStatusChangedSchema> | undefined): void {
  if (turn.dispatchUid === undefined) {
    if (snapshot !== undefined) {
      throw new DurableLedgerInvariantError(
        "non-target terminal Turn must not carry a Dispatch snapshot");
    }
    return;
  }
  const dispatch = readRequired(database, 
    "dispatches",
    "dispatch_uid",
    turn.dispatchUid,
    DispatchSchema);
  requireSpace(dispatch.spaceUid, spaceUid, "terminal Turn Dispatch");
  const dispatchTarget = dispatch.targets.find((target) =>
    target.turnUid === turn.turnUid
  );
  if (dispatchTarget === undefined) {
    if (snapshot !== undefined) {
      throw new DurableLedgerInvariantError(
        "non-target terminal Turn must not carry a Dispatch snapshot");
    }
    return;
  }
  if (snapshot === undefined) {
    throw new DurableLedgerInvariantError(
      "target terminal Turn requires an atomic Dispatch snapshot");
  }
  if (snapshot.dispatchUid !== turn.dispatchUid) {
    throw new DurableLedgerInvariantError(
      "terminal Turn Dispatch snapshot must name its creating Dispatch");
  }
  if (terminalDispatch(dispatch.status)) {
    throw new DurableLedgerInvariantError(
      "terminal Dispatch aggregate is immutable");
  }
  if (
    dispatch.targets.length !== snapshot.targets.length ||
    dispatch.targets.some((target) =>
      !snapshot.targets.some((next) =>
        next.turnUid === target.turnUid &&
        next.participantUid === target.participantUid
      )
    )
  ) {
    throw new DurableLedgerInvariantError(
      "terminal Turn cannot replace Dispatch target identities");
  }
  for (const target of snapshot.targets) {
    const targetTurn = readRequired(database, 
      "turns",
      "turn_uid",
      target.turnUid,
      TurnSchema);
    if (
      targetTurn.dispatchUid !== dispatch.dispatchUid ||
      targetTurn.participantUid !== target.participantUid ||
      targetTurn.status !== target.turnStatus
    ) {
      throw new DurableLedgerInvariantError(
        "terminal Turn Dispatch snapshot does not match its Turns");
    }
  }
  const completedTarget = snapshot.targets.find((target) =>
    target.turnUid === turn.turnUid
  );
  if (
    completedTarget === undefined ||
    completedTarget.participantUid !== turn.participantUid ||
    completedTarget.turnStatus !== turn.status
  ) {
    throw new DurableLedgerInvariantError(
      "terminal Turn Dispatch snapshot must contain the terminal target");
  }
  const expectedStatus = aggregateDispatchStatus(
    snapshot.targets.map((target) => target.turnStatus));
  if (snapshot.status !== expectedStatus) {
    throw new DurableLedgerInvariantError(
      "terminal Turn Dispatch snapshot has an invalid aggregate");
  }
  if (
    terminalDispatch(snapshot.status) !== (snapshot.completedAt !== undefined)
  ) {
    throw new DurableLedgerInvariantError(
      "terminal Turn Dispatch snapshot has invalid completion state");
  }
  const isBlocked = snapshot.status === DispatchStatus.BLOCKED;
  if (isBlocked !== (snapshot.askUid !== undefined)) {
    throw new DurableLedgerInvariantError(
      "only a blocked Dispatch may reference an Ask");
  }
  dispatch.status = snapshot.status;
  dispatch.targets = snapshot.targets.map((target) =>
    clone(DispatchTargetSchema, target)
  );
  dispatch.askUid = snapshot.askUid;
  dispatch.completedAt = snapshot.completedAt;
  updateEntity(database, 
    "dispatches",
    "dispatch_uid",
    dispatch.dispatchUid,
    DispatchSchema,
    dispatch);
}

export function allocateDispatchAggregateCaps(
  budgetAdmissionRuntimePolicy: BudgetAdmissionRuntimePolicy | undefined,
  dispatchUid: string,
  requestedAggregateCaps: UsageCaps,
  targets: readonly {
    readonly turnUid: string;
    readonly participant: Participant;
    readonly runtime: BudgetAdmissionRuntimePlan;
  }[],
  admittedAt: MessageShape<typeof TimestampSchema>): DispatchAggregateReservationPlan {
  try {
    validateHostUsageCaps(
      requestedAggregateCaps,
      "Dispatch aggregate caps");
  } catch (error) {
    throw new DurableLedgerInvariantError(errorMessage(error));
  }
  const allocator = budgetAdmissionRuntimePolicy?.allocateAggregate;
  if (allocator === undefined) {
    throw new DurableLedgerInvariantError(
      "Dispatch aggregate caps require a Host aggregate allocator");
  }
  let allocated: readonly {
    readonly participantUid: string;
    readonly caps: UsageCaps;
  }[];
  try {
    allocated = allocator({
      dispatchUid,
      requestedAggregateCaps: clone(
        UsageCapsSchema,
        requestedAggregateCaps),
      targets: targets.map((target) => ({
        participant: clone(ParticipantSchema, target.participant),
        finiteReservationCaps: clone(
          UsageCapsSchema,
          target.runtime.finiteReservationCaps),
      })),
      admittedAt: clone(TimestampSchema, admittedAt),
    });
  } catch (error) {
    throw new DurableLedgerInvariantError(
      `Dispatch aggregate allocation failed: ${errorMessage(error)}`);
  }
  if (allocated.length !== targets.length) {
    throw new DurableLedgerInvariantError(
      "Dispatch aggregate allocator returned the wrong target count");
  }
  let allocatedTokens = 0n;
  let allocatedCostMicros = 0n;
  const plans: DispatchAggregateAllocationPlan[] = [];
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index]!;
    const candidate = allocated[index]!;
    if (candidate.participantUid !== target.participant.participantUid) {
      throw new DurableLedgerInvariantError(
        "Dispatch aggregate allocator changed canonical target order");
    }
    try {
      validateHostUsageCaps(
        candidate.caps,
        "Dispatch aggregate target allocation");
    } catch (error) {
      throw new DurableLedgerInvariantError(errorMessage(error));
    }
    const proposal = target.runtime.finiteReservationCaps;
    const aggregateTokens = requestedAggregateCaps.maximumTokenCount;
    if (aggregateTokens === undefined) {
      if (candidate.caps.maximumTokenCount !== proposal.maximumTokenCount) {
        throw new DurableLedgerInvariantError(
          "Dispatch aggregate allocator changed a non-aggregate token cap");
      }
    } else {
      const proposedTokens = proposal.maximumTokenCount;
      const targetTokens = candidate.caps.maximumTokenCount;
      if (
        proposedTokens === undefined ||
        targetTokens === undefined ||
        targetTokens > proposedTokens
      ) {
        throw new DurableLedgerInvariantError(
          "Dispatch aggregate token allocation exceeds its target proposal");
      }
      allocatedTokens += targetTokens;
    }
    const aggregateCost = requestedAggregateCaps.maximumCost;
    if (aggregateCost === undefined) {
      if (!moneyEqual(candidate.caps.maximumCost, proposal.maximumCost)) {
        throw new DurableLedgerInvariantError(
          "Dispatch aggregate allocator changed a non-aggregate cost cap");
      }
    } else {
      const proposedCost = proposal.maximumCost;
      const targetCost = candidate.caps.maximumCost;
      if (
        proposedCost === undefined ||
        targetCost === undefined ||
        proposedCost.currencyRef !== aggregateCost.currencyRef ||
        targetCost.currencyRef !== aggregateCost.currencyRef ||
        targetCost.amountMicros > proposedCost.amountMicros
      ) {
        throw new DurableLedgerInvariantError(
          "Dispatch aggregate cost allocation exceeds its target proposal");
      }
      allocatedCostMicros += targetCost.amountMicros;
    }
    plans.push({
      dispatchUid,
      turnUid: target.turnUid,
      participantUid: target.participant.participantUid,
      caps: clone(UsageCapsSchema, candidate.caps),
    });
  }
  if (
    (requestedAggregateCaps.maximumTokenCount !== undefined &&
      allocatedTokens > requestedAggregateCaps.maximumTokenCount) ||
    (requestedAggregateCaps.maximumCost !== undefined &&
      allocatedCostMicros >
        requestedAggregateCaps.maximumCost.amountMicros)
  ) {
    throw new DurableLedgerInvariantError(
      "Dispatch aggregate allocations exceed the caller cap");
  }
  return {
    dispatchUid,
    caps: clone(UsageCapsSchema, requestedAggregateCaps),
    allocations: plans,
  };
}

export function insertDispatchAggregateReservationInsideTransaction(
  database: Database,
  budgetAdmissionRuntimePolicy: BudgetAdmissionRuntimePolicy | undefined,
  reservation: DispatchAggregateReservationPlan,
  targets: readonly BudgetTargetAdmissionEvaluation[],
  admittedAt: MessageShape<typeof TimestampSchema>): void {
  const policyRevisionSha256 =
    budgetAdmissionRuntimePolicy?.revisionSha256;
  if (
    policyRevisionSha256 === undefined ||
    policyRevisionSha256.byteLength !== 32
  ) {
    throw new DurableLedgerInvariantError(
      "Dispatch aggregate reservation has no trusted Host policy revision");
  }
  const requestedCapsBytes = canonicalProtoBytes(
    UsageCapsSchema,
    reservation.caps);
  const requestedCapsSha256 = createHash("sha256")
    .update(requestedCapsBytes)
    .digest();
  const components: Array<{
    readonly limitKind: BudgetLimitKind.TOKEN_COUNT | BudgetLimitKind.COST;
    readonly currencyRef?: string;
    readonly maximumAmount: bigint;
    readonly reservationSha256: Uint8Array;
  }> = [];
  if (reservation.caps.maximumTokenCount !== undefined) {
    const input = {
      dispatchUid: reservation.dispatchUid,
      limitKind: BudgetLimitKind.TOKEN_COUNT as const,
      maximumAmount: reservation.caps.maximumTokenCount,
      admittedAt,
      policyRevisionSha256,
      requestedCapsSha256,
    };
    components.push({
      ...input,
      reservationSha256: dispatchAggregateReservationDigest(input),
    });
  }
  if (reservation.caps.maximumCost !== undefined) {
    const input = {
      dispatchUid: reservation.dispatchUid,
      limitKind: BudgetLimitKind.COST as const,
      currencyRef: reservation.caps.maximumCost.currencyRef,
      maximumAmount: reservation.caps.maximumCost.amountMicros,
      admittedAt,
      policyRevisionSha256,
      requestedCapsSha256,
    };
    components.push({
      ...input,
      reservationSha256: dispatchAggregateReservationDigest(input),
    });
  }
  if (components.length === 0) {
    throw new DurableLedgerInvariantError(
      "Dispatch aggregate reservation has no bounded component");
  }
  for (const component of components) {
    const reservedAmount = reservation.allocations.reduce(
      (sum, allocation) =>
        sum +
        (component.limitKind === BudgetLimitKind.TOKEN_COUNT
          ? allocation.caps.maximumTokenCount!
          : allocation.caps.maximumCost!.amountMicros),
      0n);
    if (
      reservedAmount <= 0n ||
      reservedAmount > component.maximumAmount
    ) {
      throw new DurableLedgerInvariantError(
        "Dispatch aggregate reservation projection is invalid");
    }
    database.query(
      `INSERT INTO dispatch_aggregate_reservations(
         dispatch_uid, limit_kind, cost_currency_ref, maximum_amount,
         spent_amount, reserved_amount, admitted_at,
         policy_revision_sha256, requested_caps_sha256,
         reservation_sha256
       ) VALUES (?, ?, ?, ?, zeroblob(8), ?, ?, ?, ?, ?)`).run(
      reservation.dispatchUid,
      component.limitKind,
      component.currencyRef ?? null,
      encodeSequence(component.maximumAmount),
      encodeSequence(reservedAmount),
      canonicalProtoBytes(TimestampSchema, admittedAt),
      policyRevisionSha256,
      requestedCapsSha256,
      component.reservationSha256);
  }
  for (const allocation of reservation.allocations) {
    const target = targets.find(
      (candidate) => candidate.turnUid === allocation.turnUid);
    if (
      target === undefined ||
      target.participant.participantUid !== allocation.participantUid
    ) {
      throw new DurableLedgerInvariantError(
        "Dispatch aggregate allocation lost its admitted target");
    }
    const plan = database.query(
      `SELECT plan_sha256 FROM dispatch_target_admission_plans
       WHERE dispatch_uid = ? AND turn_uid = ?`).get(reservation.dispatchUid, allocation.turnUid) as {
      plan_sha256: SQLiteBlob;
    } | null;
    if (plan === null || plan.plan_sha256.byteLength !== 32) {
      throw new DurableLedgerInvariantError(
        "Dispatch aggregate allocation lost its target admission plan");
    }
    const allocationDigests = components.map((component) => {
      const amount = component.limitKind === BudgetLimitKind.TOKEN_COUNT
        ? allocation.caps.maximumTokenCount!
        : allocation.caps.maximumCost!.amountMicros;
      return {
        component,
        amount,
        allocationSha256: dispatchAggregateAllocationDigest({
          dispatchUid: reservation.dispatchUid,
          turnUid: allocation.turnUid,
          limitKind: component.limitKind,
          ...(component.currencyRef === undefined
            ? {}
            : { currencyRef: component.currencyRef }),
          amount,
          reservationSha256: component.reservationSha256,
          targetPlanSha256: plan.plan_sha256,
        }),
      };
    });
    const allocationSetSha256 = dispatchAggregateAllocationSetDigest(
      allocationDigests.map(({ component, allocationSha256 }) => ({
        limitKind: component.limitKind,
        allocationSha256,
      })));
    const planBindingSha256 = dispatchAggregatePlanBindingDigest({
      dispatchUid: reservation.dispatchUid,
      turnUid: allocation.turnUid,
      targetPlanSha256: plan.plan_sha256,
      allocationSetSha256,
      admittedAt,
    });
    database.query(
      `INSERT INTO dispatch_target_aggregate_plan_bindings(
         turn_uid, dispatch_uid, target_plan_sha256,
         allocation_set_sha256, admitted_at, binding_sha256
       ) VALUES (?, ?, ?, ?, ?, ?)`).run(
      allocation.turnUid,
      reservation.dispatchUid,
      plan.plan_sha256,
      allocationSetSha256,
      canonicalProtoBytes(TimestampSchema, admittedAt),
      planBindingSha256);
    for (
      const { component, amount, allocationSha256 } of allocationDigests
    ) {
      database.query(
        `INSERT INTO dispatch_target_aggregate_allocations(
           dispatch_uid, turn_uid, limit_kind, cost_currency_ref,
           aggregate_reservation_sha256, plan_binding_sha256,
           total_amount, remaining_amount, allocation_sha256
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        reservation.dispatchUid,
        allocation.turnUid,
        component.limitKind,
        component.currencyRef ?? null,
        component.reservationSha256,
        planBindingSha256,
        encodeSequence(amount),
        encodeSequence(amount),
        allocationSha256);
    }
  }
}

export function validateDispatchAggregates(
  database: Database,
  spaceUid: string): void {
  const dispatches = readMessages(database, 
    "dispatches",
    "space_uid",
    spaceUid,
    "dispatch_uid",
    DispatchSchema);
  for (const dispatch of dispatches) {
    if (dispatch.status === DispatchStatus.BLOCKED) {
      if (
        dispatch.askUid === undefined ||
        dispatch.completedAt !== undefined
      ) {
        throw new DurableLedgerInvariantError(
          "blocked Dispatch must reference its Ask and remain nonterminal");
      }
      const ask = readRequired(database, "asks", "ask_uid", dispatch.askUid, AskSchema);
      requireSpace(ask.spaceUid, spaceUid, "blocked Dispatch Ask");
      if (
        ask.dispatchUid !== dispatch.dispatchUid ||
        ask.state !== AskState.PENDING
      ) {
        throw new DurableLedgerInvariantError(
          "blocked Dispatch must reference its pending linked Ask");
      }
      continue;
    }
    const statuses = dispatch.targets.map((target) => {
      const turn = readRequired(database, 
        "turns",
        "turn_uid",
        target.turnUid,
        TurnSchema);
      requireSpace(turn.spaceUid, spaceUid, "Dispatch target Turn");
      if (
        turn.dispatchUid !== dispatch.dispatchUid ||
        turn.participantUid !== target.participantUid ||
        turn.status !== target.turnStatus
      ) {
        throw new DurableLedgerInvariantError(
          "Dispatch target mirror does not match its Turn");
      }
      return turn.status;
    });
    const expected = aggregateDispatchStatus(statuses);
    if (dispatch.status !== expected) {
      throw new DurableLedgerInvariantError(
        "Dispatch aggregate status does not match its target Turns");
    }
    if (
      terminalDispatch(dispatch.status) &&
      dispatch.completedAt === undefined
    ) {
      throw new DurableLedgerInvariantError(
        "terminal Dispatch must record completed_at");
    }
    if (
      !terminalDispatch(dispatch.status) &&
      dispatch.completedAt !== undefined
    ) {
      throw new DurableLedgerInvariantError(
        "nonterminal Dispatch must not record completed_at");
    }
  }
}

export function insertDispatchTargetAdmissionPlanInsideTransaction(
  database: Database,
  budgetAdmissionRuntimePolicy: BudgetAdmissionRuntimePolicy | undefined,
  dispatchUid: string,
  turnUid: string,
  participant: Participant,
  runtime: BudgetAdmissionRuntimePlan,
  reservations: readonly BudgetReservationPlan[],
  admittedAt: MessageShape<typeof TimestampSchema>): void {
  const capsBytes = canonicalProtoBytes(
    UsageCapsSchema,
    runtime.finiteReservationCaps);
  const digest = budgetAdmissionPlanDigest({
    dispatchUid,
    turnUid,
    participantUid: participant.participantUid,
    policyRevisionSha256:
      budgetAdmissionRuntimePolicy!.revisionSha256,
    harnessRef: runtime.harnessRef,
    providerRef: runtime.providerRef,
    modelRef: runtime.modelRef,
    capsBytes,
    reservationSetSha256: budgetReservationSetDigest(
      reservations,
      admittedAt),
    ...(runtime.pricingBasis === undefined
      ? {}
      : { pricingBasisSha256: runtime.pricingBasis.sha256 }),
    ...(runtime.validBefore === undefined
      ? {}
      : { validBefore: runtime.validBefore }),
    admittedAt,
  });
  database.query(
    `INSERT INTO dispatch_target_admission_plans(
       turn_uid, dispatch_uid, participant_uid, policy_revision_sha256,
       harness_ref, provider_ref, model_ref, reservation_caps,
       reservation_set_sha256, pricing_basis_sha256, valid_before,
       admitted_at, plan_sha256
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    turnUid,
    dispatchUid,
    participant.participantUid,
    budgetAdmissionRuntimePolicy!.revisionSha256,
    runtime.harnessRef,
    runtime.providerRef,
    runtime.modelRef,
    capsBytes,
    budgetReservationSetDigest(reservations, admittedAt),
    runtime.pricingBasis?.sha256 ?? null,
    runtime.validBefore === undefined
      ? null
      : canonicalProtoBytes(TimestampSchema, runtime.validBefore),
    canonicalProtoBytes(TimestampSchema, admittedAt),
    digest);
}

export function chargeDispatchAggregateAttributionInsideTransaction(
  database: Database,
  attribution: UsageAttributionRevision,
  delta: TurnUsage): MessageShape<
  typeof DispatchAggregateUsageCapViolationSchema
>[] {
  const bindingKey = attribution.executionLeaseUid === undefined
    ? { intelligenceTurnUid: attribution.turnUid } as const
    : { leaseUid: attribution.executionLeaseUid } as const;
  const rows = resolveAggregateBindingsForExecution(database, bindingKey) as Array<{
    limit_kind: number; dispatch_uid: string; turn_uid: string;
    aggregate_reservation_sha256: SQLiteBlob; allocation_sha256: SQLiteBlob;
    binding_sha256: SQLiteBlob; cost_currency_ref: string | null;
    total_amount: SQLiteBlob; remaining_amount: SQLiteBlob; released_at: SQLiteBlob | null;
    maximum_amount: SQLiteBlob; spent_amount: SQLiteBlob; reserved_amount: SQLiteBlob;
  }>;
  if (rows.length === 0) return [];
  const accounting = database.query(
    `SELECT intelligence_lane FROM usage_accounting_entries
     WHERE turn_uid = ? AND revision_count = ?`,
  ).get(attribution.turnUid, attribution.usageRevisionCount) as {
    intelligence_lane: number;
  } | null;
  if (accounting?.intelligence_lane !== (attribution.executionLeaseUid === undefined ? 1 : 0)) {
    throw new DurableLedgerInvariantError("Dispatch aggregate charge lane is invalid");
  }
  const lease = attribution.executionLeaseUid === undefined ? undefined : fromBinary(
    ExecutionLeaseSchema,
    executionLeaseRow(database, attribution.executionLeaseUid).message);
  const tokenDelta = delta.promptTokenCount + delta.completionTokenCount;
  const violations: MessageShape<
    typeof DispatchAggregateUsageCapViolationSchema
  >[] = [];
  for (const row of rows) {
    const limitKind = row.limit_kind as
      | BudgetLimitKind.TOKEN_COUNT
      | BudgetLimitKind.COST;
    const amountDelta = limitKind === BudgetLimitKind.TOKEN_COUNT
      ? tokenDelta
      : delta.cost?.amountMicros ?? 0n;
    const remainingAmount = decodeSequence(row.remaining_amount);
    const totalAmount = decodeSequence(row.total_amount);
    const maximumAmount = decodeSequence(row.maximum_amount);
    const spentAmount = decodeSequence(row.spent_amount);
    const reservedAmount = decodeSequence(row.reserved_amount);
    const expectedBindingSha256 = attribution.executionLeaseUid === undefined
      ? intelligenceTurnAggregateBindingDigest({
        turnUid: attribution.turnUid,
        dispatchUid: row.dispatch_uid,
        limitKind,
        reservationSha256: row.aggregate_reservation_sha256,
        allocationSha256: row.allocation_sha256,
      })
      : executionLeaseAggregateBindingDigest({
        executionLeaseUid: attribution.executionLeaseUid,
        dispatchUid: row.dispatch_uid,
        turnUid: row.turn_uid,
        limitKind,
        reservationSha256: row.aggregate_reservation_sha256,
        allocationSha256: row.allocation_sha256,
        authoritySha256: lease!.authoritySha256,
      });
    if (
      ![
        BudgetLimitKind.TOKEN_COUNT,
        BudgetLimitKind.COST,
      ].includes(limitKind) ||
      row.dispatch_uid !== attribution.dispatchUid ||
      row.turn_uid !== attribution.turnUid ||
      row.released_at !== null ||
      remainingAmount > totalAmount ||
      remainingAmount > reservedAmount ||
      (limitKind === BudgetLimitKind.TOKEN_COUNT &&
        row.cost_currency_ref !== null) ||
      (limitKind === BudgetLimitKind.COST &&
        (
          row.cost_currency_ref === null ||
          (delta.cost !== undefined &&
            delta.cost.currencyRef !== row.cost_currency_ref)
        )) ||
      !bytesEqual(row.binding_sha256, expectedBindingSha256)
    ) {
      throw new DurableLedgerInvariantError(
        "Dispatch aggregate charge binding is invalid");
    }
    const consumed = amountDelta < remainingAmount
      ? amountDelta
      : remainingAmount;
    const nextSpent = spentAmount + amountDelta;
    const chargeSha256 = dispatchAggregateChargeDigest({
      attribution,
      limitKind,
      amountDelta,
      leaseBindingSha256: row.binding_sha256,
    });
    database.query(
      `INSERT INTO dispatch_aggregate_charge_entries(
         dispatch_uid, limit_kind, turn_uid, revision_count,
         execution_lease_uid, intelligence_turn_uid, intelligence_lane,
         aggregate_reservation_sha256,
         allocation_sha256, lease_binding_sha256, amount_delta,
         charge_sha256
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      row.dispatch_uid,
      limitKind,
      attribution.turnUid,
      attribution.usageRevisionCount,
      attribution.executionLeaseUid ?? null,
      attribution.executionLeaseUid === undefined ? attribution.turnUid : null,
      accounting.intelligence_lane,
      row.aggregate_reservation_sha256,
      row.allocation_sha256,
      row.binding_sha256,
      encodeSequence(amountDelta),
      chargeSha256);
    database.query(
      `UPDATE dispatch_target_aggregate_allocations
       SET remaining_amount = ?
       WHERE dispatch_uid = ? AND turn_uid = ? AND limit_kind = ?
         AND allocation_sha256 = ? AND released_at IS NULL`).run(
      encodeSequence(remainingAmount - consumed),
      row.dispatch_uid,
      row.turn_uid,
      limitKind,
      row.allocation_sha256);
    database.query(
      `UPDATE dispatch_aggregate_reservations
       SET spent_amount = ?, reserved_amount = ?
       WHERE dispatch_uid = ? AND limit_kind = ?
         AND reservation_sha256 = ?`).run(
      encodeSequence(nextSpent),
      encodeSequence(reservedAmount - consumed),
      row.dispatch_uid,
      limitKind,
      row.aggregate_reservation_sha256);
    if (amountDelta > remainingAmount || nextSpent > maximumAmount) {
      const quantity = (
        amount: bigint): MessageShape<typeof UsageQuantitySchema> =>
        limitKind === BudgetLimitKind.TOKEN_COUNT
          ? tokenQuantity(amount)
          : costQuantity(row.cost_currency_ref!, amount);
      violations.push(create(
        DispatchAggregateUsageCapViolationSchema,
        {
          charged: quantity(amountDelta),
          allocationRemaining: quantity(remainingAmount),
          limit: quantity(maximumAmount),
        }));
    }
  }
  return violations;
}
