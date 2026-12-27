import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  ObservationEvidenceKind,
  ObservationFreshness,
  ObservedSessionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import {
  readObservedSessions,
  readObservationSocketSourceHealth,
  type HostObservationReader,
} from "./host-observation-reader.ts";

const uid = (prefix: string, n: number) =>
  `${prefix}_000000000000700080000000${n.toString(16).padStart(8, "0")}`;
const at = (seconds: bigint) => create(TimestampSchema, { seconds });
const row = (n: number, seconds: bigint) => create(ObservedSessionSchema, {
  observedSessionUid: uid("obs", n),
  observationSourceUid: uid("obr", 1),
  providerRef: "claude-code",
  providerSessionRef: `session-${n}`,
  lastEvidenceKind: ObservationEvidenceKind.RESPONSE_STOPPED,
  lastEvidenceReceivedAt: at(seconds),
});

test("socket source health is Host-owned and defaults to unknown", () => {
  const value = reader([]);
  expect(readObservationSocketSourceHealth(value, uid("obr", 1))).toBe("unknown");
  value.socketSourceHealth = () => new Map([[uid("obr", 1), "spaces_owned"]]);
  expect(readObservationSocketSourceHealth(value, uid("obr", 1))).toBe("spaces_owned");
});

function reader(rows: ReturnType<typeof row>[]): HostObservationReader & {
  reads: number;
} {
  const value = {
    ownerPrincipalUid: uid("pri", 1),
    reads: 0,
    readRows: () => {
      value.reads += 1;
      return rows;
    },
    authenticatedSourceUids: () => new Set([uid("obr", 1)]),
  };
  return value;
}

describe("readObservedSessions", () => {
  test("does not read for a non-owner or denied attention grant", () => {
    const value = reader([row(1, 100n)]);
    const input = {
      principalUid: uid("pri", 2),
      visibleSpaceUids: new Set<string>(),
      now: at(100n),
      authorizeHostWideRead: () => {
        throw new Error("must not authorize non-owner");
      },
    };
    expect(readObservedSessions(value, input).rows).toEqual([]);
    expect(value.reads).toBe(0);

    const denied = readObservedSessions(value, {
      ...input,
      principalUid: value.ownerPrincipalUid,
      authorizeHostWideRead: () => false,
    });
    expect(denied).toEqual({ rows: [], omittedObservedSessionCount: 0, complete: true });
    expect(value.reads).toBe(0);
    denied.rows.push(row(2, 100n));
    const deniedAgain = readObservedSessions(value, {
      ...input,
      principalUid: value.ownerPrincipalUid,
      authorizeHostWideRead: () => false,
    });
    expect(deniedAgain.rows).toEqual([]);
  });

  test("reads only after authorization and projects stale versus unknown evidence", () => {
    const unknown = row(2, 220n);
    unknown.observationSourceUid = uid("obr", 2);
    const value = reader([row(1, 100n), unknown]);
    const projected = readObservedSessions(value, {
      principalUid: value.ownerPrincipalUid,
      visibleSpaceUids: new Set<string>(),
      now: at(220n),
      authorizeHostWideRead: () => true,
    });
    expect(value.reads).toBe(1);
    expect(projected.rows.map((item) => item.freshness)).toEqual([
      ObservationFreshness.UNKNOWN,
      ObservationFreshness.STALE,
    ]);
    expect(projected.rows.every((item) => item.reportedNeed === undefined)).toBe(true);
  });

  test("authorization failures are fail-closed and do not expose reader errors", () => {
    const value = reader([row(1, 100n)]);
    const result = readObservedSessions(value, {
      principalUid: value.ownerPrincipalUid,
      visibleSpaceUids: new Set<string>(),
      now: at(100n),
      authorizeHostWideRead: () => {
        throw new Error("authorization unavailable");
      },
    });
    expect(result).toEqual({ rows: [], omittedObservedSessionCount: 0, complete: true });
    expect(value.reads).toBe(0);
  });
});
