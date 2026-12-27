import type {
  CronScheduleSpec,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";

const MINUTE_MILLISECONDS = 60_000;
const MAXIMUM_LOOKAHEAD_MILLISECONDS =
  400 * 24 * 60 * MINUTE_MILLISECONDS;
const MINIMUM_PROTO_TIMESTAMP_MILLISECONDS = -62_135_596_800_000;
const MAXIMUM_PROTO_TIMESTAMP_MILLISECONDS = 253_402_300_799_999;

const FIELD_RANGES = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
] as const;

const WEEKDAY_NUMBERS = new Map([
  ["Sun", 0],
  ["Mon", 1],
  ["Tue", 2],
  ["Wed", 3],
  ["Thu", 4],
  ["Fri", 5],
  ["Sat", 6],
]);

const CANONICAL_TIME_ZONE_REFS = new Set(
  Intl.supportedValuesOf("timeZone"),
);

export interface ParsedWorkCronExpression {
  readonly minute: readonly number[];
  readonly hour: readonly number[];
  readonly dayOfMonth: readonly number[];
  readonly month: readonly number[];
  readonly dayOfWeek: readonly number[];
}

export interface ValidatedWorkSchedule {
  readonly expression: ParsedWorkCronExpression;
  readonly nextRunAt: Date;
}

export type WorkMissedRunDecision =
  | { readonly kind: "none" }
  | { readonly kind: "run"; readonly scheduledAt: Date }
  | { readonly kind: "skip"; readonly scheduledAt: Date };

export class InvalidWorkScheduleError extends Error {
  constructor(message = "Work schedule is invalid") {
    super(message);
    this.name = "InvalidWorkScheduleError";
  }
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

export function parseWorkCronExpression(
  expression: string,
): ParsedWorkCronExpression {
  if (
    expression.length === 0 ||
    expression.trim() !== expression
  ) {
    throw new InvalidWorkScheduleError();
  }
  const fields = expression.split(/[ \t]+/);
  if (fields.length !== FIELD_RANGES.length) {
    throw new InvalidWorkScheduleError();
  }
  const parsed = fields.map((field, index) => {
    const range = FIELD_RANGES[index]!;
    return parseCronField(field, range[0], range[1]);
  });
  return Object.freeze({
    minute: Object.freeze(parsed[0]!),
    hour: Object.freeze(parsed[1]!),
    dayOfMonth: Object.freeze(parsed[2]!),
    month: Object.freeze(parsed[3]!),
    dayOfWeek: Object.freeze(parsed[4]!),
  });
}

export function validateWorkSchedule(
  schedule: CronScheduleSpec,
  after: Date,
  maximumMissedRunGraceMilliseconds: number,
): ValidatedWorkSchedule {
  requireFiniteDate(after);
  if (
    !Number.isSafeInteger(maximumMissedRunGraceMilliseconds) ||
    maximumMissedRunGraceMilliseconds < MINUTE_MILLISECONDS ||
    schedule.missedRunGraceMs < BigInt(MINUTE_MILLISECONDS) ||
    schedule.missedRunGraceMs >
      BigInt(maximumMissedRunGraceMilliseconds)
  ) {
    throw new InvalidWorkScheduleError();
  }
  const expression = parseWorkCronExpression(schedule.expression);
  const formatter = canonicalTimeZoneFormatter(schedule.timeZoneRef);
  const nextRunAt = findNextWorkScheduleOccurrence(
    expression,
    formatter,
    after,
  );
  if (nextRunAt === undefined) {
    throw new InvalidWorkScheduleError();
  }
  const nextRunEpochMilliseconds = nextRunAt.getTime();
  return Object.freeze({
    expression,
    get nextRunAt(): Date {
      return new Date(nextRunEpochMilliseconds);
    },
  });
}

export function workCronOccurrences(
  expression: string,
  timeZoneRef: string,
  after: Date,
  limit: number,
  through?: Date,
): readonly Date[] {
  requireFiniteDate(after);
  const effectiveThrough = through ?? new Date(Math.min(
    after.getTime() + MAXIMUM_LOOKAHEAD_MILLISECONDS,
    MAXIMUM_PROTO_TIMESTAMP_MILLISECONDS,
  ));
  requireFiniteDate(effectiveThrough);
  if (
    !Number.isSafeInteger(limit) ||
    limit < 0 ||
    effectiveThrough.getTime() < after.getTime()
  ) {
    throw new InvalidWorkScheduleError();
  }
  const parsed = parseWorkCronExpression(expression);
  const formatter = canonicalTimeZoneFormatter(timeZoneRef);
  const occurrences: Date[] = [];
  let cursor = firstMinuteStrictlyAfter(after);
  while (
    cursor <= effectiveThrough.getTime() &&
    occurrences.length < limit
  ) {
    const candidate = new Date(cursor);
    if (workCronMatches(parsed, formatter, candidate)) {
      occurrences.push(candidate);
    }
    cursor += MINUTE_MILLISECONDS;
  }
  return occurrences;
}

export function nextWorkScheduleOccurrence(
  expression: string,
  timeZoneRef: string,
  after: Date,
): Date | undefined {
  requireFiniteDate(after);
  return findNextWorkScheduleOccurrence(
    parseWorkCronExpression(expression),
    canonicalTimeZoneFormatter(timeZoneRef),
    after,
  );
}

/**
 * Classifies a set of already-validated matching occurrences that are due
 * after the durable schedule cursor. Durable cursor advancement, the next
 * future occurrence, and the occurrence claim remain storage-engine work.
 */
export function classifyLatestDueWorkOccurrence(
  dueInstants: readonly Date[],
  now: Date,
  missedRunGraceMilliseconds: bigint,
): WorkMissedRunDecision {
  requireFiniteDate(now);
  if (
    missedRunGraceMilliseconds < BigInt(MINUTE_MILLISECONDS) ||
    dueInstants.some((instant) => !Number.isFinite(instant.getTime()))
  ) {
    throw new InvalidWorkScheduleError();
  }
  let latest: Date | undefined;
  for (const instant of dueInstants) {
    if (
      instant.getTime() <= now.getTime() &&
      (
        latest === undefined ||
        instant.getTime() > latest.getTime()
      )
    ) {
      latest = instant;
    }
  }
  if (latest === undefined) return { kind: "none" };
  return BigInt(now.getTime()) - BigInt(latest.getTime()) <=
      missedRunGraceMilliseconds
    ? { kind: "run", scheduledAt: new Date(latest) }
    : { kind: "skip", scheduledAt: new Date(latest) };
}

function parseCronField(
  source: string,
  minimum: number,
  maximum: number,
): number[] {
  const values = new Set<number>();
  const terms = source.split(",");
  for (const term of terms) {
    if (term === "*") {
      if (terms.length !== 1) throw new InvalidWorkScheduleError();
      addRange(values, minimum, maximum);
      continue;
    }
    const step = /^\*\/([0-9]+)$/.exec(term);
    if (step !== null) {
      if (terms.length !== 1) throw new InvalidWorkScheduleError();
      const amount = Number(step[1]);
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        throw new InvalidWorkScheduleError();
      }
      for (
        let value = minimum;
        value <= maximum;
        value += amount
      ) {
        values.add(value);
      }
      continue;
    }
    const range = /^([0-9]+)-([0-9]+)$/.exec(term);
    if (range !== null) {
      const lower = Number(range[1]);
      const upper = Number(range[2]);
      if (
        !Number.isSafeInteger(lower) ||
        !Number.isSafeInteger(upper) ||
        lower < minimum ||
        upper > maximum ||
        lower > upper
      ) {
        throw new InvalidWorkScheduleError();
      }
      addRange(values, lower, upper);
      continue;
    }
    if (!/^[0-9]+$/.test(term)) {
      throw new InvalidWorkScheduleError();
    }
    const literal = Number(term);
    if (
      !Number.isSafeInteger(literal) ||
      literal < minimum ||
      literal > maximum
    ) {
      throw new InvalidWorkScheduleError();
    }
    values.add(literal);
  }
  if (values.size === 0) throw new InvalidWorkScheduleError();
  return [...values].sort((left, right) => left - right);
}

function addRange(
  values: Set<number>,
  lower: number,
  upper: number,
): void {
  for (let value = lower; value <= upper; value += 1) {
    values.add(value);
  }
}

function canonicalTimeZoneFormatter(
  timeZoneRef: string,
): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZoneRef);
  if (cached !== undefined) return cached;
  if (
    timeZoneRef !== "UTC" &&
    !CANONICAL_TIME_ZONE_REFS.has(timeZoneRef)
  ) {
    throw new InvalidWorkScheduleError();
  }
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat(
      "en-US-u-ca-gregory-nu-latn",
      {
        timeZone: timeZoneRef,
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        weekday: "short",
        hourCycle: "h23",
      },
    );
  } catch {
    throw new InvalidWorkScheduleError();
  }
  if (formatter.resolvedOptions().timeZone !== timeZoneRef) {
    throw new InvalidWorkScheduleError();
  }
  formatterCache.set(timeZoneRef, formatter);
  return formatter;
}

function findNextWorkScheduleOccurrence(
  expression: ParsedWorkCronExpression,
  formatter: Intl.DateTimeFormat,
  after: Date,
): Date | undefined {
  const end = Math.min(
    after.getTime() + MAXIMUM_LOOKAHEAD_MILLISECONDS,
    MAXIMUM_PROTO_TIMESTAMP_MILLISECONDS,
  );
  for (
    let cursor = firstMinuteStrictlyAfter(after);
    cursor <= end;
    cursor += MINUTE_MILLISECONDS
  ) {
    const candidate = new Date(cursor);
    if (workCronMatches(expression, formatter, candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function workCronMatches(
  expression: ParsedWorkCronExpression,
  formatter: Intl.DateTimeFormat,
  instant: Date,
): boolean {
  const parts = formatter.formatToParts(instant);
  const numericPart = (
    type: "minute" | "hour" | "day" | "month",
  ): number => {
    const value = parts.find((part) => part.type === type)?.value;
    if (value === undefined) throw new InvalidWorkScheduleError();
    return Number(value);
  };
  const weekdayName = parts.find((part) =>
    part.type === "weekday"
  )?.value;
  const weekday = weekdayName === undefined
    ? undefined
    : WEEKDAY_NUMBERS.get(weekdayName);
  if (weekday === undefined) throw new InvalidWorkScheduleError();
  return expression.minute.includes(numericPart("minute")) &&
    expression.hour.includes(numericPart("hour")) &&
    expression.dayOfMonth.includes(numericPart("day")) &&
    expression.month.includes(numericPart("month")) &&
    expression.dayOfWeek.includes(weekday);
}

function firstMinuteStrictlyAfter(date: Date): number {
  return Math.floor(date.getTime() / MINUTE_MILLISECONDS + 1) *
    MINUTE_MILLISECONDS;
}

function requireFiniteDate(date: Date): void {
  const epochMilliseconds = date.getTime();
  if (
    !Number.isFinite(epochMilliseconds) ||
    epochMilliseconds < MINIMUM_PROTO_TIMESTAMP_MILLISECONDS ||
    epochMilliseconds > MAXIMUM_PROTO_TIMESTAMP_MILLISECONDS
  ) {
    throw new InvalidWorkScheduleError();
  }
}
