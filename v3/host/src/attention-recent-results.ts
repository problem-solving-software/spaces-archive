import { create } from "@bufbuild/protobuf";
import type { MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";

import type { Dispatch, ReadCursor } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  DispatchStatus,
  DispatchStatusChangedSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  RecentResultRefSchema,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";

const terminalStatuses = new Set<DispatchStatus>([
  DispatchStatus.COMPLETED,
  DispatchStatus.PARTIAL,
  DispatchStatus.FAILED,
]);

export function collectRecentResults(
  envelopes: readonly EventEnvelope[],
  dispatches: ReadonlyMap<string, Dispatch>,
  cursors: ReadonlyMap<string, ReadCursor>,
  emittedAt: MessageShape<typeof TimestampSchema>,
  limit: number,
): {
  readonly results: readonly MessageShape<typeof RecentResultRefSchema>[];
  readonly omittedCount: number;
} {
  const cutoffSeconds = emittedAt.seconds - 600n;
  const candidatesByDispatch = new Map<
    string,
    MessageShape<typeof RecentResultRefSchema>
  >();
  for (const envelope of envelopes) {
    if (envelope.event.case !== "ledger" || envelope.emittedAt === undefined) {
      continue;
    }
    for (const statusChange of terminalStatusChanges(envelope)) {
      if (!terminalStatuses.has(statusChange.status)) continue;
      const dispatch = dispatches.get(statusChange.dispatchUid);
      if (dispatch === undefined || dispatch.spaceUid.length === 0) continue;
      if (
        envelope.emittedAt.seconds < cutoffSeconds ||
        (envelope.emittedAt.seconds === cutoffSeconds &&
          envelope.emittedAt.nanos < emittedAt.nanos)
      ) continue;
      const cursor = cursors.get(dispatch.threadUid);
      if (cursor !== undefined && cursor.seenSeq >= envelope.seq) continue;
      const candidate = create(RecentResultRefSchema, {
        dispatchUid: statusChange.dispatchUid,
        spaceUid: dispatch.spaceUid,
        threadUid: dispatch.threadUid,
        status: statusChange.status,
        completedAt: envelope.emittedAt,
        completedSeq: envelope.seq,
      });
      const previous = candidatesByDispatch.get(candidate.dispatchUid);
      if (previous === undefined || compareRecentResults(candidate, previous) < 0) {
        candidatesByDispatch.set(candidate.dispatchUid, candidate);
      }
    }
  }
  const candidates = [...candidatesByDispatch.values()];
  candidates.sort(compareRecentResults);
  return {
    results: candidates.slice(0, limit),
    omittedCount: candidates.length - Math.min(candidates.length, limit),
  };
}

export function compareRecentResults(
  left: MessageShape<typeof RecentResultRefSchema>,
  right: MessageShape<typeof RecentResultRefSchema>,
): number {
  return compareTimestampDescending(left.completedAt, right.completedAt) ||
    (right.completedSeq > left.completedSeq ? 1 :
      right.completedSeq < left.completedSeq ? -1 : 0) ||
    compareUtf8(left.dispatchUid, right.dispatchUid);
}

function terminalStatusChanges(
  envelope: EventEnvelope,
): readonly MessageShape<typeof DispatchStatusChangedSchema>[] {
  const event = envelope.event.case === "ledger"
    ? envelope.event.value.event
    : undefined;
  if (event === undefined) return [];
  switch (event.case) {
    case "dispatchStatusChanged":
      return [event.value];
    case "turnCompleted":
    case "turnFailed":
    case "turnCancelled":
      return event.value.dispatchStatusChanged === undefined
        ? []
        : [event.value.dispatchStatusChanged];
    case "turnRejected":
      return event.value.dispatchStatusChanged === undefined
        ? []
        : [event.value.dispatchStatusChanged];
    default:
      return [];
  }
}

function compareTimestampDescending(
  left: MessageShape<typeof TimestampSchema> | undefined,
  right: MessageShape<typeof TimestampSchema> | undefined,
): number {
  if (left === undefined) return right === undefined ? 0 : 1;
  if (right === undefined) return -1;
  if (left.seconds !== right.seconds) return left.seconds > right.seconds ? -1 : 1;
  return right.nanos - left.nanos;
}

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));
}
