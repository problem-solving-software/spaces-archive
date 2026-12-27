/**
 * Free helper functions extracted from host-router.ts. Pure move: these already
 * sat outside every class in the module. Behaviour unchanged.
 */

import {
  clone,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  createHmac,
} from "node:crypto";
import {
  DispatchUsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  UsageQueryScope,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import type {
  Error as ProtocolError,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";

import {
  HostBudgetPolicyError,
  validateHostUsageCaps,
} from "./host-budget-policy.ts";

import {
  compareTimestamp,
  protocolError,
  validTimestamp,
  validUid,
} from "./host-router-helpers-misc.ts";

export function validateDispatchUsageCaps(
  usageCaps: MessageShape<typeof DispatchUsageCapsSchema> | undefined,
  targetParticipantUids: readonly string[],
): ProtocolError | undefined {
  if (usageCaps === undefined) return undefined;
  if (
    usageCaps.aggregateCaps === undefined &&
    usageCaps.targetCaps.length === 0
  ) {
    return protocolError(
      ErrorCode.INVALID_ARGUMENT,
      "usage_caps must contain aggregate_caps or at least one target cap",
    );
  }
  try {
    if (usageCaps.aggregateCaps !== undefined) {
      validateHostUsageCaps(
        usageCaps.aggregateCaps,
        "Dispatch aggregate usage caps",
      );
    }
    const requestedTargets = new Set(targetParticipantUids);
    const cappedTargets = new Set<string>();
    for (const target of usageCaps.targetCaps) {
      if (
        !validUid(target.participantUid, "prt") ||
        !requestedTargets.has(target.participantUid) ||
        cappedTargets.has(target.participantUid) ||
        target.caps === undefined
      ) {
        return protocolError(
          ErrorCode.INVALID_ARGUMENT,
          "usage_caps target entries must be unique requested Participants with caps",
        );
      }
      cappedTargets.add(target.participantUid);
      validateHostUsageCaps(target.caps, "Dispatch target usage caps");
    }
  } catch (error) {
    if (!(error instanceof HostBudgetPolicyError)) throw error;
    return protocolError(ErrorCode.INVALID_ARGUMENT, error.message);
  }
  return undefined;
}

export function normalizedDispatchUsageCaps(
  usageCaps: MessageShape<typeof DispatchUsageCapsSchema> | undefined,
  targetParticipantUids: readonly string[],
): MessageShape<typeof DispatchUsageCapsSchema> | undefined {
  if (usageCaps === undefined) return undefined;
  const targetOrder = new Map(
    targetParticipantUids.map((participantUid, index) => [participantUid, index]),
  );
  const normalized = clone(DispatchUsageCapsSchema, usageCaps);
  normalized.targetCaps.sort(
    (left, right) =>
      targetOrder.get(left.participantUid)! -
      targetOrder.get(right.participantUid)!,
  );
  return normalized;
}

export function validateUsageQuery(
  scope: UsageQueryScope | undefined,
  occurredFromAt: MessageShape<typeof TimestampSchema> | undefined,
  occurredBeforeAt: MessageShape<typeof TimestampSchema> | undefined,
): string | undefined {
  if (scope === undefined) return "scope is required";
  const subject = scope.subject;
  const validSubject = subject.case === "hostWide"
    ? subject.value
    : subject.case === "spaceUid"
    ? validUid(subject.value, "spc")
    : subject.case === "participantUid"
    ? validUid(subject.value, "prt")
    : subject.case === "turnUid"
    ? validUid(subject.value, "trn")
    : subject.case === "dispatchUid"
    ? validUid(subject.value, "dsp")
    : subject.case === "autonomySessionUid"
    ? validUid(subject.value, "aut")
    : false;
  if (!validSubject) return "scope subject is invalid";
  if (
    scope.providerRef !== undefined &&
    (scope.providerRef.length === 0 || scope.providerRef.length > 255)
  ) return "provider_ref is invalid";
  if (
    scope.modelRef !== undefined &&
    (scope.modelRef.length === 0 || scope.modelRef.length > 255)
  ) return "model_ref is invalid";
  if (
    (occurredFromAt !== undefined && !validTimestamp(occurredFromAt)) ||
    (occurredBeforeAt !== undefined && !validTimestamp(occurredBeforeAt))
  ) return "usage time boundary is invalid";
  if (
    occurredFromAt !== undefined && occurredBeforeAt !== undefined &&
    compareTimestamp(occurredFromAt, occurredBeforeAt) >= 0
  ) return "usage time interval is empty or reversed";
  return undefined;
}

export function usageQueryBinding(
  scope: UsageQueryScope,
  occurredFromAt: MessageShape<typeof TimestampSchema> | undefined,
  occurredBeforeAt: MessageShape<typeof TimestampSchema> | undefined,
  includeSuperseded: boolean,
): string {
  return JSON.stringify([
    scope.subject.case,
    scope.subject.value,
    scope.providerRef ?? null,
    scope.modelRef ?? null,
    occurredFromAt?.seconds.toString() ?? null,
    occurredFromAt?.nanos ?? null,
    occurredBeforeAt?.seconds.toString() ?? null,
    occurredBeforeAt?.nanos ?? null,
    includeSuperseded,
  ]);
}

export function usageAuthorizationBinding(
  key: Uint8Array,
  allowedSpaceUids: ReadonlySet<string>,
): string {
  return createHmac("sha256", key)
    .update("spaceskit:usage-visible-spaces:v1\0")
    .update(JSON.stringify([...allowedSpaceUids].sort()))
    .digest("base64url");
}

export type UsagePageCursor = {
  readonly v: 1;
  readonly k: "usage";
  readonly p: string;
  readonly r: number;
  readonly q: string;
  readonly f: string;
  readonly a: string;
  readonly t: string;
  readonly n: number;
  readonly l: string;
  readonly o: number;
};
