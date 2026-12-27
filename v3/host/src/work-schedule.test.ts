import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";

import {
  CronScheduleSpecSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  classifyLatestDueWorkOccurrence,
  InvalidWorkScheduleError,
  nextWorkScheduleOccurrence,
  parseWorkCronExpression,
  validateWorkSchedule,
  workCronOccurrences,
} from "./work-schedule.ts";

const MAXIMUM_GRACE_MILLISECONDS = 86_400_000;

describe("Work schedule", () => {
  test("accepts the closed grammar and normalizes duplicate values", () => {
    const parsed = parseWorkCronExpression(
      "0,0,2-4,3 */2 1,31 1-2 0,6",
    );
    expect([...parsed.minute]).toEqual([0, 2, 3, 4]);
    expect([...parsed.hour]).toEqual([
      0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22,
    ]);
    expect([...parsed.dayOfMonth]).toEqual([1, 31]);
    expect([...parsed.month]).toEqual([1, 2]);
    expect([...parsed.dayOfWeek]).toEqual([0, 6]);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.minute)).toBe(true);
  });

  test.each([
    "",
    " 0 0 * * *",
    "0 0 * * * ",
    "@daily",
    "0 0 * * ?",
    "0 0 L * *",
    "0 0 * * MON",
    "0 0 1-5/2 * *",
    "0 0 * * 6-0",
    "*/0 * * * *",
    "0 24 * * *",
    "0 0 * 13 *",
    "0 0 * *",
    "0 0 * * * *",
    "*/2,3 * * * *",
    "1,,2 * * * *",
  ])("rejects invalid closed-grammar expression %s", (expression) => {
    expect(() => parseWorkCronExpression(expression)).toThrow(
      InvalidWorkScheduleError,
    );
  });

  test("matches leap day and month-end with all five fields ANDed", () => {
    expect(
      workCronOccurrences(
        "0 9 29 2 *",
        "UTC",
        new Date("2024-02-28T00:00:00.000Z"),
        1,
      ).map((value) => value.toISOString()),
    ).toEqual(["2024-02-29T09:00:00.000Z"]);
    expect(
      workCronOccurrences(
        "0 0 31 * *",
        "UTC",
        new Date("2025-04-01T00:00:00.000Z"),
        1,
      ).map((value) => value.toISOString()),
    ).toEqual(["2025-05-31T00:00:00.000Z"]);
  });

  test("treats repeated and nonexistent DST minutes as UTC instants", () => {
    expect(
      workCronOccurrences(
        "30 1 2 11 *",
        "America/New_York",
        new Date("2025-11-02T05:29:00.000Z"),
        2,
      ).map((value) => value.toISOString()),
    ).toEqual([
      "2025-11-02T05:30:00.000Z",
      "2025-11-02T06:30:00.000Z",
    ]);
    expect(
      workCronOccurrences(
        "30 2 9 3 *",
        "America/New_York",
        new Date("2025-03-09T06:00:00.000Z"),
        1,
        new Date("2025-03-09T08:00:00.000Z"),
      ),
    ).toEqual([]);
  });

  test("requires a canonical IANA time-zone reference", () => {
    for (const timeZoneRef of [
      "",
      "US/Eastern",
      "utc",
      "GMT",
      "+01:00",
      "Not/AZone",
    ]) {
      expect(() =>
        workCronOccurrences(
          "* * * * *",
          timeZoneRef,
          new Date("2026-07-19T00:00:00.000Z"),
          1,
        )
      ).toThrow(InvalidWorkScheduleError);
    }
  });

  test("validates grace and proves a match within the next 400 days", () => {
    const after = new Date("2026-07-19T12:00:30.000Z");
    const valid = validateWorkSchedule(
      create(CronScheduleSpecSchema, {
        expression: "1 12 * * *",
        timeZoneRef: "UTC",
        missedRunGraceMs: 60_000n,
      }),
      after,
      MAXIMUM_GRACE_MILLISECONDS,
    );
    expect(valid.nextRunAt.toISOString()).toBe(
      "2026-07-19T12:01:00.000Z",
    );
    const callerCopy = valid.nextRunAt;
    callerCopy.setUTCFullYear(2030);
    expect(valid.nextRunAt.toISOString()).toBe(
      "2026-07-19T12:01:00.000Z",
    );
    expect(Object.isFrozen(valid)).toBe(true);
    for (const grace of [0n, 59_999n, 86_400_001n]) {
      expect(() =>
        validateWorkSchedule(
          create(CronScheduleSpecSchema, {
            expression: "* * * * *",
            timeZoneRef: "UTC",
            missedRunGraceMs: grace,
          }),
          after,
          MAXIMUM_GRACE_MILLISECONDS,
        )
      ).toThrow(InvalidWorkScheduleError);
    }
    expect(() =>
      validateWorkSchedule(
        create(CronScheduleSpecSchema, {
          expression: "0 0 29 2 *",
          timeZoneRef: "UTC",
          missedRunGraceMs: 60_000n,
        }),
        new Date("2025-03-01T00:00:00.000Z"),
        MAXIMUM_GRACE_MILLISECONDS,
      )
    ).toThrow(InvalidWorkScheduleError);
  });

  test("includes a match exactly 400 days away and rejects one minute beyond", () => {
    const schedule = create(CronScheduleSpecSchema, {
      expression: "0 0 29 2 2",
      timeZoneRef: "UTC",
      missedRunGraceMs: 60_000n,
    });
    const match = new Date("2028-02-29T00:00:00.000Z");
    const fourHundredDays = 400 * 24 * 60 * 60 * 1_000;
    expect(
      validateWorkSchedule(
        schedule,
        new Date(match.getTime() - fourHundredDays),
        MAXIMUM_GRACE_MILLISECONDS,
      ).nextRunAt.toISOString(),
    ).toBe(match.toISOString());
    expect(() =>
      validateWorkSchedule(
        schedule,
        new Date(match.getTime() - fourHundredDays - 60_000),
        MAXIMUM_GRACE_MILLISECONDS,
      )
    ).toThrow(InvalidWorkScheduleError);
  });

  test("finds occurrences strictly after the supplied instant", () => {
    expect(
      nextWorkScheduleOccurrence(
        "* * * * *",
        "UTC",
        new Date("2026-07-19T12:00:00.000Z"),
      )?.toISOString(),
    ).toBe("2026-07-19T12:01:00.000Z");
    expect(
      nextWorkScheduleOccurrence(
        "* * * * *",
        "UTC",
        new Date("2026-07-19T12:00:59.999Z"),
      )?.toISOString(),
    ).toBe("2026-07-19T12:01:00.000Z");
  });

  test("coalesces unsorted downtime instants to the most recent due one", () => {
    const earlier = new Date("2026-07-19T10:00:00.000Z");
    const latest = new Date("2026-07-19T11:00:00.000Z");
    const future = new Date("2026-07-19T13:00:00.000Z");
    expect(
      classifyLatestDueWorkOccurrence(
        [latest, future, earlier],
        new Date("2026-07-19T11:00:30.000Z"),
        60_000n,
      ),
    ).toEqual({ kind: "run", scheduledAt: latest });
    expect(
      classifyLatestDueWorkOccurrence(
        [earlier, latest],
        new Date("2026-07-19T12:00:01.000Z"),
        60_000n,
      ),
    ).toEqual({ kind: "skip", scheduledAt: latest });
    expect(
      classifyLatestDueWorkOccurrence(
        [future],
        new Date("2026-07-19T12:00:00.000Z"),
        60_000n,
      ),
    ).toEqual({ kind: "none" });
  });

  test("includes the exact missed-run grace boundary and skips one millisecond later", () => {
    const due = new Date("2026-07-19T11:59:00.000Z");
    expect(classifyLatestDueWorkOccurrence(
      [due],
      new Date("2026-07-19T12:00:00.000Z"),
      60_000n,
    )).toEqual({ kind: "run", scheduledAt: due });
    expect(classifyLatestDueWorkOccurrence(
      [due],
      new Date("2026-07-19T12:00:00.001Z"),
      60_000n,
    )).toEqual({ kind: "skip", scheduledAt: due });
  });

  test("rejects invalid time bounds and grace inputs", () => {
    expect(
      workCronOccurrences(
        "* * * * *",
        "UTC",
        new Date("9999-12-31T23:58:59.999Z"),
        1,
      )[0]?.toISOString(),
    ).toBe("9999-12-31T23:59:00.000Z");
    expect(() =>
      workCronOccurrences(
        "* * * * *",
        "UTC",
        new Date(Number.NaN),
        1,
      )
    ).toThrow(InvalidWorkScheduleError);
    expect(() =>
      nextWorkScheduleOccurrence(
        "* * * * *",
        "UTC",
        new Date(8_640_000_000_000_000),
      )
    ).toThrow(InvalidWorkScheduleError);
    expect(() =>
      workCronOccurrences(
        "* * * * *",
        "UTC",
        new Date("2026-07-19T00:00:00.000Z"),
        -1,
      )
    ).toThrow(InvalidWorkScheduleError);
    expect(() =>
      classifyLatestDueWorkOccurrence(
        [],
        new Date("2026-07-19T00:00:00.000Z"),
        59_999n,
      )
    ).toThrow(InvalidWorkScheduleError);
  });
});
