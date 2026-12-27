import { describe, expect, test } from "bun:test";
import { create, fromBinary, fromJson, toBinary, toJson } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  ObservationEvidenceKind,
  ObservationFreshness,
  ReportedLaunchClassification,
  ObservedSessionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import { projectObservedSessions } from "./observed-session-projection.ts";

const uid = (prefix: string, n: number) => `${prefix}_000000000000700080000000${n.toString(16).padStart(8, "0")}`;
const at = (seconds: bigint, nanos = 0) => create(TimestampSchema, { seconds, nanos });
const row = (n: number, seconds: bigint, extra: Record<string, unknown> = {}) => create(ObservedSessionSchema, {
  observedSessionUid: uid("obs", n), observationSourceUid: uid("obr", 1), providerRef: "codex",
  providerSessionRef: `session-${n}`, lastEvidenceKind: ObservationEvidenceKind.RESPONSE_STOPPED,
  lastEvidenceReceivedAt: at(seconds), ...extra,
});

describe("projectObservedSessions", () => {
  test("returns no rows or count without owner attention read", () => {
    const result = projectObservedSessions({ rows: [row(1, 100n)], now: at(100n), authenticatedObservationSourceUids: new Set([uid("obr", 1)]), authorized: false, visibleSpaceUids: new Set() });
    expect(result).toEqual({ rows: [], omittedObservedSessionCount: 0, complete: true });
  });

  test("derives recent, stale, and unknown freshness at the boundary", () => {
    const result = projectObservedSessions({ rows: [row(1, 1_000n), row(2, 880n), row(3, 1_001n)], now: at(1_000n), authenticatedObservationSourceUids: new Set([uid("obr", 1)]), authorized: true, visibleSpaceUids: new Set() });
    expect(result.rows.map((item) => item.freshness)).toEqual([ObservationFreshness.UNKNOWN, ObservationFreshness.RECENT, ObservationFreshness.STALE]);
  });

  test("uses nanosecond boundaries, source authentication, and ignores input freshness", () => {
    const exact = row(1, 880n, { freshness: ObservationFreshness.RECENT });
    const future = row(2, 1_000n, { lastEvidenceReceivedAt: at(1_000n, 1), freshness: ObservationFreshness.STALE });
    const original = exact.freshness;
    const result = projectObservedSessions({ rows: [exact, future], now: at(1_000n), authenticatedObservationSourceUids: new Set([uid("obr", 1)]), authorized: true, visibleSpaceUids: new Set() });
    expect(result.rows.find((item) => item.observedSessionUid === uid("obs", 1))?.freshness).toBe(ObservationFreshness.STALE);
    expect(result.rows.find((item) => item.observedSessionUid === uid("obs", 2))?.freshness).toBe(ObservationFreshness.UNKNOWN);
    expect(exact.freshness).toBe(original);
    const unauthenticated = projectObservedSessions({ rows: [row(3, 999n)], now: at(1_000n), authenticatedObservationSourceUids: new Set(), authorized: true, visibleSpaceUids: new Set() });
    expect(unauthenticated.rows[0]?.freshness).toBe(ObservationFreshness.UNKNOWN);
  });

  test("filters hidden mapped spaces while retaining unmapped rows", () => {
    const result = projectObservedSessions({ rows: [row(1, 1n, { spaceUid: uid("spc", 1) }), row(2, 2n, { spaceUid: uid("spc", 2) }), row(3, 3n)], now: at(3n), authenticatedObservationSourceUids: new Set(), authorized: true, visibleSpaceUids: new Set([uid("spc", 1)]) });
    expect(result.rows.map((item) => item.observedSessionUid)).toEqual([uid("obs", 3), uid("obs", 1)]);
    expect(result.omittedObservedSessionCount).toBe(0);
  });

  test("orders reported need first, then receipt descending and UID UTF-8 ascending", () => {
    const result = projectObservedSessions({ rows: [row(1, 10n), row(2, 20n, { reportedNeed: { kind: ObservationEvidenceKind.IDLE_PROMPT, receivedAt: at(20n) } }), row(3, 20n, { reportedNeed: { kind: ObservationEvidenceKind.PERMISSION_REQUESTED, receivedAt: at(20n) } })], now: at(20n), authenticatedObservationSourceUids: new Set(), authorized: true, visibleSpaceUids: new Set(), limit: 2 });
    expect(result.rows.map((item) => item.observedSessionUid)).toEqual([uid("obs", 2), uid("obs", 3)]);
    expect(result.complete).toBe(false);
  });

  test("enforces cap zero and default cap 64 omission semantics", () => {
    const rows = Array.from({ length: 65 }, (_, index) => row(index + 1, BigInt(index)));
    const zero = projectObservedSessions({ rows, now: at(100n), authenticatedObservationSourceUids: new Set(), authorized: true, visibleSpaceUids: new Set(), limit: 0 });
    expect(zero.rows).toHaveLength(0);
    expect(zero.omittedObservedSessionCount).toBe(65);
    expect(zero.complete).toBe(false);
    const capped = projectObservedSessions({ rows, now: at(100n), authenticatedObservationSourceUids: new Set(), authorized: true, visibleSpaceUids: new Set() });
    expect(capped.rows).toHaveLength(64);
    expect(capped.omittedObservedSessionCount).toBe(1);
    expect(capped.complete).toBe(false);
  });

  test("round trips optional observation fields through binary and JSON", () => {
    const value = row(7, 12n, { spaceUid: uid("spc", 1), threadUid: uid("thr", 1), reportedNeed: { kind: ObservationEvidenceKind.PERMISSION_REQUESTED, receivedAt: at(11n) }, reportedLaunchClassification: ReportedLaunchClassification.INTERACTIVE_SURFACE, lastReportedInputReceivedAt: at(13n) });
    const binary = fromBinary(ObservedSessionSchema, toBinary(ObservedSessionSchema, value));
    const json = fromJson(ObservedSessionSchema, toJson(ObservedSessionSchema, value));
    expect(toJson(ObservedSessionSchema, binary)).toEqual(toJson(ObservedSessionSchema, value));
    expect(toJson(ObservedSessionSchema, json)).toEqual(toJson(ObservedSessionSchema, value));
    const withoutOptionals = row(8, 13n);
    expect(fromBinary(ObservedSessionSchema, toBinary(ObservedSessionSchema, withoutOptionals)).spaceUid).toBeUndefined();
    expect(fromJson(ObservedSessionSchema, toJson(ObservedSessionSchema, withoutOptionals)).reportedNeed).toBeUndefined();
  });

  test("omits malformed rows and does not inspect malformed hidden rows", () => {
    const result = projectObservedSessions({ rows: [row(1, 1n, { threadUid: uid("thr", 1) }), row(2, 2n, { spaceUid: uid("spc", 2), lastEvidenceKind: 99 }), row(3, 3n, { lastEvidenceKind: 99 })], now: at(3n), authenticatedObservationSourceUids: new Set(), authorized: true, visibleSpaceUids: new Set([uid("spc", 1)]) });
    expect(result.rows).toHaveLength(0);
    expect(result.omittedObservedSessionCount).toBe(2);
    expect(result.complete).toBe(false);
  });

  test("omits missing or out-of-range timestamps and malformed reported needs", () => {
    const missing = row(1, 1n);
    missing.lastEvidenceReceivedAt = undefined;
    const outOfRange = row(2, 1n, { lastEvidenceReceivedAt: at(253_402_300_800n) });
    const malformedNeed = row(3, 1n, { reportedNeed: { kind: ObservationEvidenceKind.SESSION_STARTED, receivedAt: at(1n) } });
    const result = projectObservedSessions({ rows: [missing, outOfRange, malformedNeed], now: at(1n), authenticatedObservationSourceUids: new Set(), authorized: true, visibleSpaceUids: new Set() });
    expect(result.rows).toHaveLength(0);
    expect(result.omittedObservedSessionCount).toBe(3);
    expect(result.complete).toBe(false);
  });

  test("validates every classification with timestamp presence and normalizes legacy zero", () => {
    for (const classification of [0, 1, 2, 3, 4] as const) {
      const absent = projectObservedSessions({ rows: [row(classification + 1, 1n, { reportedLaunchClassification: classification })], now: at(1n), authenticatedObservationSourceUids: new Set(), authorized: true, visibleSpaceUids: new Set() });
      expect(absent.rows).toHaveLength(1);
      expect(absent.rows[0]?.reportedLaunchClassification).toBe(classification === 0 ? ReportedLaunchClassification.UNKNOWN : classification);
      const present = projectObservedSessions({ rows: [row(classification + 10, 1n, { reportedLaunchClassification: classification, lastReportedInputReceivedAt: at(99n) })], now: at(1n), authenticatedObservationSourceUids: new Set(), authorized: true, visibleSpaceUids: new Set() });
      expect(present.rows).toHaveLength(classification === ReportedLaunchClassification.INTERACTIVE_SURFACE ? 1 : 0);
      expect(present.omittedObservedSessionCount).toBe(classification === ReportedLaunchClassification.INTERACTIVE_SURFACE ? 0 : 1);
    }
  });

  test("passes both timestamps through without ordering coupling", () => {
    const input = row(20, 200n, { reportedLaunchClassification: ReportedLaunchClassification.INTERACTIVE_SURFACE, lastReportedInputReceivedAt: at(300n) });
    const result = projectObservedSessions({ rows: [input], now: at(200n), authenticatedObservationSourceUids: new Set(), authorized: true, visibleSpaceUids: new Set() });
    expect(result.rows[0]?.lastEvidenceReceivedAt).toEqual(at(200n));
    expect(result.rows[0]?.lastReportedInputReceivedAt).toEqual(at(300n));
  });

  test("omits classification values outside the stored range", () => {
    const result = projectObservedSessions({ rows: [row(30, 1n, { reportedLaunchClassification: -1 }), row(31, 1n, { reportedLaunchClassification: 5 })], now: at(1n), authenticatedObservationSourceUids: new Set(), authorized: true, visibleSpaceUids: new Set() });
    expect(result.rows).toHaveLength(0);
    expect(result.omittedObservedSessionCount).toBe(2);
  });
});
