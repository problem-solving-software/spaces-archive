
import {
  AskState,
  type AskResolution,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ExecutionLeaseSchema,
  type ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  equalBytes,
  isValidInstant,
} from "./z-x-production-runtime-group1-group0.ts";

export const LEASE_SIGNATURE_DOMAIN = new TextEncoder().encode(
  "spaces.v1/execution-lease\0",
);

export const FINAL_ASK_STATES: ReadonlySet<AskState> = new Set([
  AskState.ANSWERED,
  AskState.EXPIRED,
  AskState.CANCELLED,
]);

export function sameCanonicalLease(left: ExecutionLease, right: ExecutionLease): boolean {
  return equalBytes(
    canonicalProtoBytes(ExecutionLeaseSchema, left),
    canonicalProtoBytes(ExecutionLeaseSchema, right),
  );
}

export function isFinalAskOutcome(state: AskState, resolution: AskResolution): boolean {
  if (!FINAL_ASK_STATES.has(state) || !isValidInstant(resolution.resolvedAt)) {
    return false;
  }
  switch (state) {
    case AskState.ANSWERED:
      return resolution.outcome.case === "answer";
    case AskState.EXPIRED:
      return resolution.outcome.case === "expiry";
    case AskState.CANCELLED:
      return resolution.outcome.case === "cancellation";
    default:
      return false;
  }
}
