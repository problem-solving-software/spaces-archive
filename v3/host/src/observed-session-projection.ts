import { clone } from "@bufbuild/protobuf";
import type { Timestamp } from "@bufbuild/protobuf/wkt";
import {
  ObservationEvidenceKind,
  ObservationFreshness,
  ReportedLaunchClassification,
  ObservedSessionSchema,
  type ObservedSession,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import { validUid } from "./host-router-support.ts";
import { compareUtf8 } from "./hrh-misc-group1.ts";

export interface ObservedSessionProjectionInput {
  readonly rows: readonly ObservedSession[];
  readonly now: Timestamp;
  readonly authenticatedObservationSourceUids: ReadonlySet<string>;
  readonly authorized: boolean;
  readonly visibleSpaceUids: ReadonlySet<string>;
  readonly limit?: number;
}

export interface ObservedSessionProjection {
  readonly rows: ObservedSession[];
  readonly omittedObservedSessionCount: number;
  readonly complete: boolean;
}

const MAX_LIMIT = 64;
const NANOSECONDS = 1_000_000_000n;

function invalidRow(): never {
  throw new TypeError("invalid observed session row");
}

function validateTimestamp(value: Timestamp | undefined): Timestamp {
  if (value === undefined || typeof value.seconds !== "bigint" ||
      !Number.isInteger(value.nanos) || value.nanos < 0 || value.nanos > 999_999_999 ||
      value.seconds < -62_135_596_800n || value.seconds > 253_402_300_799n) {
    invalidRow();
  }
  return value;
}

function timestampNanos(value: Timestamp): bigint {
  return value.seconds * NANOSECONDS + BigInt(value.nanos);
}

function compareTimestampDescending(left: Timestamp, right: Timestamp): number {
  const a = timestampNanos(left);
  const b = timestampNanos(right);
  return a === b ? 0 : a > b ? -1 : 1;
}

export function observedSessionFreshness(row: ObservedSession, now: Timestamp, authenticated: ReadonlySet<string>): ObservationFreshness {
  validateTimestamp(now);
  validateTimestamp(row.lastEvidenceReceivedAt);
  if (!authenticated.has(row.observationSourceUid)) return ObservationFreshness.UNKNOWN;
  const age = timestampNanos(now) - timestampNanos(row.lastEvidenceReceivedAt!);
  if (age < 0n) return ObservationFreshness.UNKNOWN;
  return age < 120n * NANOSECONDS ? ObservationFreshness.RECENT : ObservationFreshness.STALE;
}

export function projectObservedSessions(input: ObservedSessionProjectionInput): ObservedSessionProjection {
  const now = validateTimestamp(input.now);
  const limit = input.limit ?? MAX_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_LIMIT) throw new RangeError(`limit must be an integer from 0 through ${MAX_LIMIT}`);
  if (!input.authorized) return { rows: [], omittedObservedSessionCount: 0, complete: true };

  const visible: ObservedSession[] = [];
  let invalidVisibleRowCount = 0;
  for (const row of input.rows) {
    // Apply mapped scope before inspecting the rest of a hidden row.
    if (typeof row.spaceUid === "string" && !input.visibleSpaceUids.has(row.spaceUid)) continue;
    try {
      if (!validUid(row.observedSessionUid, "obs") || !validUid(row.observationSourceUid, "obr")) invalidRow();
      if (row.providerRef.length === 0 || row.providerSessionRef.length === 0) invalidRow();
      if (!Number.isInteger(row.lastEvidenceKind) || row.lastEvidenceKind < ObservationEvidenceKind.SESSION_STARTED || row.lastEvidenceKind > ObservationEvidenceKind.SESSION_ENDED) invalidRow();
      validateTimestamp(row.lastEvidenceReceivedAt);
      if (!Number.isInteger(row.reportedLaunchClassification) ||
          row.reportedLaunchClassification < ReportedLaunchClassification.UNSPECIFIED ||
          row.reportedLaunchClassification > ReportedLaunchClassification.CONFLICTING) invalidRow();
      const classification = row.reportedLaunchClassification === ReportedLaunchClassification.UNSPECIFIED
        ? ReportedLaunchClassification.UNKNOWN : row.reportedLaunchClassification;
      if (row.lastReportedInputReceivedAt !== undefined) {
        validateTimestamp(row.lastReportedInputReceivedAt);
        if (classification !== ReportedLaunchClassification.INTERACTIVE_SURFACE) invalidRow();
      }
      if (row.reportedNeed !== undefined) {
        if (row.reportedNeed.kind !== ObservationEvidenceKind.PERMISSION_REQUESTED && row.reportedNeed.kind !== ObservationEvidenceKind.IDLE_PROMPT) invalidRow();
        validateTimestamp(row.reportedNeed.receivedAt);
      }
      if (row.threadUid !== undefined && row.spaceUid === undefined) invalidRow();
      if (row.spaceUid !== undefined && !validUid(row.spaceUid, "spc")) invalidRow();
      if (row.threadUid !== undefined && !validUid(row.threadUid, "thr")) invalidRow();
      const projected = clone(ObservedSessionSchema, row);
      projected.reportedLaunchClassification = classification;
      projected.freshness = observedSessionFreshness(row, now, input.authenticatedObservationSourceUids);
      visible.push(projected);
    } catch (error) {
      if (error instanceof TypeError) {
        invalidVisibleRowCount += 1;
        continue;
      }
      throw error;
    }
  }

  visible.sort((left, right) => {
    const needOrder = Number(right.reportedNeed !== undefined) - Number(left.reportedNeed !== undefined);
    return needOrder || compareTimestampDescending(left.lastEvidenceReceivedAt!, right.lastEvidenceReceivedAt!) || compareUtf8(left.observedSessionUid, right.observedSessionUid);
  });
  const rows = visible.slice(0, limit);
  const omittedObservedSessionCount = invalidVisibleRowCount + visible.length - rows.length;
  return { rows, omittedObservedSessionCount, complete: omittedObservedSessionCount === 0 };
}
