import type { MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import type { BudgetReservationPlan } from "./durable-space-ledger-support.ts";
import {
  budgetReservationDigest,
  digestLengthFramed,
  encodeSequence,
} from "./durable-space-ledger-support.ts";

const encoder = new TextEncoder();

export interface BudgetLiveReservationDigestInput {
  readonly reservation: BudgetReservationPlan;
  readonly admittedAt: MessageShape<typeof TimestampSchema>;
}

export function budgetLiveReservationSetDigest(
  rows: readonly BudgetLiveReservationDigestInput[],
): Uint8Array {
  return digestLengthFramed([
    encoder.encode("spaces.budget-reservation-set.v1"),
    ...rows.map(({ reservation, admittedAt }) =>
      budgetReservationDigest(reservation, admittedAt)
    ),
  ]);
}

export function budgetAdmissionRolloverDigest(input: {
  readonly planSha256: Uint8Array;
  readonly rolloverCount: number;
  readonly predecessorSetSha256: Uint8Array;
  readonly successorSetSha256: Uint8Array;
  readonly rolledAt: MessageShape<typeof TimestampSchema>;
}): Uint8Array {
  return digestLengthFramed([
    encoder.encode("spaces.dispatch-budget-admission-rollover.v1"),
    input.planSha256,
    encodeSequence(BigInt(input.rolloverCount)),
    input.predecessorSetSha256,
    input.successorSetSha256,
    canonicalProtoBytes(TimestampSchema, input.rolledAt),
  ]);
}
