/**
 * Support functions extracted from durable-space-ledger.ts (Task 1).
 *
 * Pure move: these were already free functions outside the repository class.
 * No behaviour change. Immutable split provenance: 60a32ef.
 */

import {
  clone,
  equals,
  fromBinary,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import type {
  Dispatch,
  SpaceLedgerEvent,
  Turn,
  UsageCaps,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  CreateDispatchRequest,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  CreateDispatchRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  BudgetLimitKind,
  DispatchStatus,
  DispatchStatusChangedSchema,
  DispatchTargetSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  UsageAttributionRevisionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  UsageAttributionRevision,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  DurableLedgerInvariantError,
  SQLiteBlob,
  UTF8_ENCODER,
} from "./durable-space-ledger.ts";
import {
  digestLengthFramed,
  encodeSequence,
  terminal,
} from "./durable-ledger-support-misc.ts";

export interface DispatchAggregateAllocationPlan {
  readonly dispatchUid: string;
  readonly turnUid: string;
  readonly participantUid: string;
  readonly caps: UsageCaps;
}

export interface DispatchAggregateReservationPlan {
  readonly dispatchUid: string;
  readonly caps: UsageCaps;
  readonly allocations: readonly DispatchAggregateAllocationPlan[];
}

export interface DispatchTargetAdmissionPlanRow {
  readonly dispatch_uid: string;
  readonly participant_uid: string;
  readonly policy_revision_sha256: SQLiteBlob;
  readonly harness_ref: string;
  readonly provider_ref: string;
  readonly model_ref: string;
  readonly reservation_caps: SQLiteBlob;
  readonly reservation_set_sha256: SQLiteBlob;
  readonly pricing_basis_sha256: SQLiteBlob | null;
  readonly valid_before: SQLiteBlob | null;
  readonly admitted_at: SQLiteBlob;
  readonly plan_sha256: SQLiteBlob;
}

export interface ProjectedDispatch {
  readonly createdSequence: bigint;
  dispatch: Dispatch;
}

export function applyHistoricalTerminalDispatch(
  dispatches: ReadonlyMap<string, ProjectedDispatch>,
  turn: Turn,
  snapshot: MessageShape<typeof DispatchStatusChangedSchema> | undefined,
): void {
  if (turn.dispatchUid === undefined) {
    if (snapshot !== undefined) {
      throw new DurableLedgerInvariantError(
        "historical non-target terminal Turn carries a Dispatch snapshot",
      );
    }
    return;
  }
  const projected = dispatches.get(turn.dispatchUid);
  if (projected === undefined) {
    throw new DurableLedgerInvariantError(
      "historical terminal Turn Dispatch has no creation event",
    );
  }
  const isTarget = projected.dispatch.targets.some((target) =>
    target.turnUid === turn.turnUid
  );
  if (!isTarget) {
    if (snapshot !== undefined) {
      throw new DurableLedgerInvariantError(
        "historical non-target terminal Turn carries a Dispatch snapshot",
      );
    }
    return;
  }
  if (snapshot === undefined) {
    throw new DurableLedgerInvariantError(
      "historical target terminal Turn lacks its Dispatch snapshot",
    );
  }
  if (snapshot.dispatchUid !== turn.dispatchUid) {
    throw new DurableLedgerInvariantError(
      "historical terminal Turn has an inconsistent Dispatch snapshot",
    );
  }
  const terminalTarget = snapshot.targets.find((target) =>
    target.turnUid === turn.turnUid
  );
  if (
    terminalTarget === undefined ||
    terminalTarget.participantUid !== turn.participantUid ||
    terminalTarget.turnStatus !== turn.status ||
    projected.dispatch.targets.length !== snapshot.targets.length ||
    projected.dispatch.targets.some((target) =>
      !snapshot.targets.some((next) =>
        next.turnUid === target.turnUid &&
        next.participantUid === target.participantUid
      )
    ) ||
    aggregateDispatchStatus(snapshot.targets.map((target) => target.turnStatus)) !==
      snapshot.status ||
    terminalDispatch(snapshot.status) !== (snapshot.completedAt !== undefined) ||
    (snapshot.status === DispatchStatus.BLOCKED) !== (snapshot.askUid !== undefined)
  ) {
    throw new DurableLedgerInvariantError(
      "historical terminal Turn has an invalid Dispatch snapshot",
    );
  }
  projected.dispatch.status = snapshot.status;
  projected.dispatch.targets = snapshot.targets.map((target) =>
    clone(DispatchTargetSchema, target)
  );
  projected.dispatch.askUid = snapshot.askUid;
  projected.dispatch.completedAt = snapshot.completedAt;
}

export function sameCreateDispatchRequest(
  left: Uint8Array,
  right: Uint8Array,
): boolean {
  let leftRequest: CreateDispatchRequest;
  let rightRequest: CreateDispatchRequest;
  try {
    leftRequest = fromBinary(CreateDispatchRequestSchema, left);
    rightRequest = fromBinary(CreateDispatchRequestSchema, right);
  } catch {
    throw new DurableLedgerInvariantError(
      "stored CreateDispatch idempotency request is invalid",
    );
  }
  return equals(CreateDispatchRequestSchema, leftRequest, rightRequest);
}

export function terminalDispatchSnapshot(
  event: SpaceLedgerEvent,
): MessageShape<typeof DispatchStatusChangedSchema> | undefined {
  switch (event.event.case) {
    case "dispatchStatusChanged":
      return event.event.value;
    case "turnCompleted":
    case "turnFailed":
    case "turnCancelled":
    case "turnRejected":
      return event.event.value.dispatchStatusChanged;
    default:
      return undefined;
  }
}

export function terminalDispatch(status: DispatchStatus): boolean {
  return [
    DispatchStatus.COMPLETED,
    DispatchStatus.PARTIAL,
    DispatchStatus.FAILED,
  ].includes(status);
}

export function aggregateDispatchStatus(
  statuses: readonly TurnStatus[],
): DispatchStatus {
  if (statuses.length === 0) return DispatchStatus.COMPLETED;
  if (statuses.some((status) => !terminal(status))) {
    return DispatchStatus.RUNNING;
  }
  const completed = statuses.filter((status) =>
    status === TurnStatus.COMPLETED
  ).length;
  if (completed === statuses.length) return DispatchStatus.COMPLETED;
  if (completed > 0) return DispatchStatus.PARTIAL;
  return DispatchStatus.FAILED;
}

export function dispatchAggregateReservationDigest(input: {
  readonly dispatchUid: string;
  readonly limitKind: BudgetLimitKind.TOKEN_COUNT | BudgetLimitKind.COST;
  readonly currencyRef?: string;
  readonly maximumAmount: bigint;
  readonly admittedAt: MessageShape<typeof TimestampSchema>;
  readonly policyRevisionSha256: Uint8Array;
  readonly requestedCapsSha256: Uint8Array;
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.dispatch-aggregate-reservation.v1"),
    UTF8_ENCODER.encode(input.dispatchUid),
    encodeSequence(BigInt(input.limitKind)),
    UTF8_ENCODER.encode(input.currencyRef ?? ""),
    encodeSequence(input.maximumAmount),
    canonicalProtoBytes(TimestampSchema, input.admittedAt),
    input.policyRevisionSha256,
    input.requestedCapsSha256,
  ]);
}

export function dispatchAggregateAllocationDigest(input: {
  readonly dispatchUid: string;
  readonly turnUid: string;
  readonly limitKind: BudgetLimitKind.TOKEN_COUNT | BudgetLimitKind.COST;
  readonly currencyRef?: string;
  readonly amount: bigint;
  readonly reservationSha256: Uint8Array;
  readonly targetPlanSha256: Uint8Array;
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.dispatch-target-aggregate-allocation.v1"),
    UTF8_ENCODER.encode(input.dispatchUid),
    UTF8_ENCODER.encode(input.turnUid),
    encodeSequence(BigInt(input.limitKind)),
    UTF8_ENCODER.encode(input.currencyRef ?? ""),
    encodeSequence(input.amount),
    input.reservationSha256,
    input.targetPlanSha256,
  ]);
}

export function dispatchAggregateAllocationSetDigest(
  allocations: readonly {
    readonly limitKind: BudgetLimitKind.TOKEN_COUNT | BudgetLimitKind.COST;
    readonly allocationSha256: Uint8Array;
  }[],
): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.dispatch-target-aggregate-allocation-set.v1"),
    ...[...allocations]
      .sort((left, right) => left.limitKind - right.limitKind)
      .map((allocation) => allocation.allocationSha256),
  ]);
}

export function dispatchAggregatePlanBindingDigest(input: {
  readonly dispatchUid: string;
  readonly turnUid: string;
  readonly targetPlanSha256: Uint8Array;
  readonly allocationSetSha256: Uint8Array;
  readonly admittedAt: MessageShape<typeof TimestampSchema>;
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.dispatch-target-aggregate-plan-binding.v1"),
    UTF8_ENCODER.encode(input.dispatchUid),
    UTF8_ENCODER.encode(input.turnUid),
    input.targetPlanSha256,
    input.allocationSetSha256,
    canonicalProtoBytes(TimestampSchema, input.admittedAt),
  ]);
}

export function dispatchAggregateChargeDigest(input: {
  readonly attribution: UsageAttributionRevision;
  readonly limitKind: BudgetLimitKind.TOKEN_COUNT | BudgetLimitKind.COST;
  readonly amountDelta: bigint;
  readonly leaseBindingSha256: Uint8Array;
}): Uint8Array {
  return digestLengthFramed([
    UTF8_ENCODER.encode("spaces.dispatch-aggregate-charge.v1"),
    canonicalProtoBytes(UsageAttributionRevisionSchema, input.attribution),
    encodeSequence(BigInt(input.limitKind)),
    encodeSequence(input.amountDelta),
    input.leaseBindingSha256,
  ]);
}
