import { createHash } from "node:crypto";
import { isIP } from "node:net";

type CronField = ReadonlySet<number>;

export interface ParsedCron {
  readonly minute: CronField;
  readonly hour: CronField;
  readonly dayOfMonth: CronField;
  readonly month: CronField;
  readonly dayOfWeek: CronField;
}

const FIELD_RANGES = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
] as const;

function parseCronField(source: string, minimum: number, maximum: number): CronField {
  const values = new Set<number>();
  for (const term of source.split(",")) {
    if (term === "*") {
      for (let value = minimum; value <= maximum; value += 1) values.add(value);
      continue;
    }
    const step = /^\*\/(\d+)$/.exec(term);
    if (step) {
      const amount = Number(step[1]);
      if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error("invalid cron step");
      for (let value = minimum; value <= maximum; value += amount) values.add(value);
      continue;
    }
    const range = /^(\d+)-(\d+)$/.exec(term);
    if (range) {
      const lower = Number(range[1]);
      const upper = Number(range[2]);
      if (lower < minimum || upper > maximum || lower > upper) throw new Error("invalid cron range");
      for (let value = lower; value <= upper; value += 1) values.add(value);
      continue;
    }
    if (!/^\d+$/.test(term)) throw new Error("invalid cron literal");
    const value = Number(term);
    if (value < minimum || value > maximum) throw new Error("cron literal out of range");
    values.add(value);
  }
  if (values.size === 0) throw new Error("empty cron field");
  return values;
}

export function parseCron(expression: string): ParsedCron {
  const fields = expression.split(/[ \t]+/);
  if (expression.trim() !== expression || fields.length !== 5 || fields.some((field) => field.length === 0)) {
    throw new Error("cron requires exactly five fields");
  }
  const parsed = fields.map((field, index) => {
    const [minimum, maximum] = FIELD_RANGES[index]!;
    return parseCronField(field, minimum, maximum);
  });
  return {
    minute: parsed[0]!,
    hour: parsed[1]!,
    dayOfMonth: parsed[2]!,
    month: parsed[3]!,
    dayOfWeek: parsed[4]!,
  };
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function canonicalTimeZone(timeZoneRef: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(timeZoneRef);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", {
      timeZone: timeZoneRef,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      hourCycle: "h23",
      weekday: "short",
    });
    const resolved = formatter.resolvedOptions().timeZone;
    if (resolved !== timeZoneRef && !(timeZoneRef === "UTC" && resolved === "UTC")) {
      throw new Error("time zone must be a canonical IANA identifier");
    }
    formatterCache.set(timeZoneRef, formatter);
  }
  return formatter;
}

export function cronMatches(parsed: ParsedCron, instant: Date, timeZoneRef: string): boolean {
  const parts = canonicalTimeZone(timeZoneRef).formatToParts(instant);
  const value = (type: Intl.DateTimeFormatPartTypes): number => {
    const part = parts.find((candidate) => candidate.type === type)?.value;
    if (part === undefined) throw new Error(`missing date part ${type}`);
    return Number(part);
  };
  const weekdayName = parts.find((part) => part.type === "weekday")?.value;
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(weekdayName ?? "");
  return parsed.minute.has(value("minute"))
    && parsed.hour.has(value("hour"))
    && parsed.dayOfMonth.has(value("day"))
    && parsed.month.has(value("month"))
    && parsed.dayOfWeek.has(weekday);
}

export function cronOccurrences(
  expression: string,
  timeZoneRef: string,
  fromAt: Date,
  limit: number,
  untilAt = new Date(fromAt.getTime() + 400 * 24 * 60 * 60 * 1000),
): Date[] {
  const parsed = parseCron(expression);
  canonicalTimeZone(timeZoneRef);
  const occurrences: Date[] = [];
  let cursor = Math.floor(fromAt.getTime() / 60_000) * 60_000 + 60_000;
  for (; cursor <= untilAt.getTime() && occurrences.length < limit; cursor += 60_000) {
    const instant = new Date(cursor);
    if (cronMatches(parsed, instant, timeZoneRef)) occurrences.push(instant);
  }
  return occurrences;
}

export type MissedRunDecision =
  | { readonly kind: "none" }
  | { readonly kind: "run"; readonly scheduledAt: Date }
  | { readonly kind: "skip"; readonly scheduledAt: Date };

export function decideMissedRun(due: readonly Date[], now: Date, graceMs: number): MissedRunDecision {
  const latest = [...due].filter((instant) => instant <= now).at(-1);
  if (!latest) return { kind: "none" };
  return now.getTime() - latest.getTime() <= graceMs
    ? { kind: "run", scheduledAt: latest }
    : { kind: "skip", scheduledAt: latest };
}

function ipv4Blocked(address: string): boolean {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = octets as [number, number, number, number];
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 0)
    || (a === 192 && b === 168)
    || (a === 198 && (b === 18 || b === 19));
}

function ipv6Blocked(address: string): boolean {
  const normalized = address.toLowerCase();
  if (normalized.startsWith("::ffff:")) return ipv4Blocked(normalized.slice("::ffff:".length));
  return normalized === "::" || normalized === "::1" || normalized.startsWith("fe8")
    || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb")
    || normalized.startsWith("fc") || normalized.startsWith("fd") || normalized.startsWith("ff");
}

export function validateWebhookDestination(rawUrl: string, resolvedAddresses: readonly string[]): URL {
  const url = new URL(rawUrl);
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
    throw new Error("webhook requires HTTPS without userinfo");
  }
  if (resolvedAddresses.length === 0) throw new Error("destination did not resolve");
  for (const address of resolvedAddresses) {
    const version = isIP(address);
    if (version === 0 || (version === 4 ? ipv4Blocked(address) : ipv6Blocked(address))) {
      throw new Error("destination address class denied");
    }
  }
  return url;
}

export function deliveryIdentity(bridgeUid: string, scopeUid: string, streamKind: number, seq: bigint): string {
  if (!Number.isInteger(streamKind) || streamKind < 0 || streamKind > 0xffff_ffff) {
    throw new Error("stream kind is outside uint32");
  }
  if (seq < 0n || seq > 0xffff_ffff_ffff_ffffn) throw new Error("seq is outside uint64");
  const streamKindBytes = Buffer.alloc(4);
  streamKindBytes.writeUInt32BE(streamKind);
  const seqBytes = Buffer.alloc(8);
  seqBytes.writeBigUInt64BE(seq);
  return createHash("sha256")
    .update("spaces.v1/bridge-delivery", "utf8")
    .update(Uint8Array.of(0))
    .update(bridgeUid, "utf8")
    .update(Uint8Array.of(0))
    .update(scopeUid, "utf8")
    .update(Uint8Array.of(0))
    .update(streamKindBytes)
    .update(seqBytes)
    .digest("hex");
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("canonical JSON forbids non-finite numbers");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
  }
  throw new Error(`unsupported canonical JSON value: ${typeof value}`);
}

export function validateBridgeSource(deliveryClass: "LOSSLESS" | "LOSSY" | "SNAPSHOT"): void {
  if (deliveryClass !== "LOSSLESS") throw new ContractFault("BridgeSourceUnsupported");
}

export function webhookAcknowledges(httpStatus: number, redirected: boolean): boolean {
  return !redirected && Number.isInteger(httpStatus) && httpStatus >= 200 && httpStatus <= 299;
}

export function bindCursor(query: Readonly<Record<string, string | number | boolean>>, position: number): string {
  const ordered = Object.fromEntries(Object.entries(query).sort(([left], [right]) => left.localeCompare(right)));
  return Buffer.from(JSON.stringify({ query: ordered, position }), "utf8").toString("base64url");
}

export function readBoundCursor(
  cursor: string,
  query: Readonly<Record<string, string | number | boolean>>,
): number {
  const decoded = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
    query: Record<string, string | number | boolean>;
    position: number;
  };
  const expected = bindCursor(query, decoded.position);
  if (expected !== cursor) throw new ContractFault("InvalidCursor");
  return decoded.position;
}

export interface WorkDraftModel {
  readonly spaceUid: string;
  readonly threadUid: string;
  readonly title: string;
  readonly scheduled: boolean;
}

export interface WorkModel extends WorkDraftModel {
  readonly workItemUid: string;
  readonly revisionCount: bigint;
  readonly state: "ACTIVE" | "RUNNING" | "PAUSED" | "COMPLETED" | "CANCELLED";
}

export interface AttemptModel {
  readonly workAttemptUid: string;
  readonly workItemUid: string;
  readonly state: "PENDING" | "DISPATCHED" | "SUCCEEDED" | "FAILED" | "SKIPPED";
  readonly skipReason?: "OVERLAP_ACTIVE" | "MISSED_GRACE" | "PRECHECK_NONZERO" | "PRECHECK_TIMEOUT";
  readonly dispatchUid?: string;
}

export class ContractFault extends Error {
  constructor(readonly code: string) { super(code); }
}

interface IdempotentResult<T> { readonly digest: string; readonly value: T }

export class WorkConformanceHost {
  readonly workItems = new Map<string, WorkModel>();
  readonly attempts = new Map<string, AttemptModel>();
  readonly boardEvents: Array<{ readonly seq: bigint; readonly kind: string; readonly uid: string }> = [];
  readonly dispatchKeys = new Set<string>();
  readonly scheduleClaims = new Set<string>();
  private readonly idempotency = new Map<string, IdempotentResult<unknown>>();
  private nextWork = 1;
  private nextAttempt = 1;

  createWork(principalUid: string, key: string, draft: WorkDraftModel, crashBeforeCommit = false): WorkModel {
    const naturalKey = `${principalUid}\0CreateWorkItem\0${key}`;
    const digest = createHash("sha256").update(JSON.stringify(draft)).digest("hex");
    const prior = this.idempotency.get(naturalKey);
    if (prior) {
      if (prior.digest !== digest) throw new ContractFault("IdempotencyConflict");
      return prior.value as WorkModel;
    }
    const uid = `wrk_test_${this.nextWork++}`;
    const value: WorkModel = { ...draft, workItemUid: uid, revisionCount: 1n, state: "ACTIVE" };
    if (crashBeforeCommit) throw new ContractFault("InjectedCrash");
    this.workItems.set(uid, value);
    this.boardEvents.push({ seq: BigInt(this.boardEvents.length + 1), kind: "WorkItemCreated", uid });
    this.idempotency.set(naturalKey, { digest, value });
    return value;
  }

  claimScheduled(workItemUid: string, scheduledAt: Date): AttemptModel {
    const claim = `${workItemUid}\0${scheduledAt.toISOString()}`;
    const existing = [...this.attempts.values()].find((attempt) => attempt.workItemUid === workItemUid && attempt.workAttemptUid === this.scheduleClaimsValue(claim));
    if (this.scheduleClaims.has(claim)) {
      if (!existing) throw new Error("claimed occurrence missing attempt");
      return existing;
    }
    const attempt = this.start(workItemUid);
    this.scheduleClaims.add(claim);
    this.scheduleClaimAttempts.set(claim, attempt.workAttemptUid);
    return attempt;
  }

  private readonly scheduleClaimAttempts = new Map<string, string>();
  private scheduleClaimsValue(claim: string): string | undefined { return this.scheduleClaimAttempts.get(claim); }

  start(workItemUid: string): AttemptModel {
    const work = this.workItems.get(workItemUid);
    if (!work) throw new ContractFault("NotFound");
    const active = [...this.attempts.values()].find((attempt) => attempt.workItemUid === workItemUid && ["PENDING", "DISPATCHED"].includes(attempt.state));
    const uid = `run_test_${this.nextAttempt++}`;
    if (active) {
      const skipped: AttemptModel = { workAttemptUid: uid, workItemUid, state: "SKIPPED", skipReason: "OVERLAP_ACTIVE" };
      this.attempts.set(uid, skipped);
      return skipped;
    }
    const dispatchUid = `dsp_for_${uid}`;
    const attempt: AttemptModel = { workAttemptUid: uid, workItemUid, state: "DISPATCHED", dispatchUid };
    this.dispatchKeys.add(`work/${uid}/dispatch`);
    this.attempts.set(uid, attempt);
    this.workItems.set(workItemUid, { ...work, state: "RUNNING", revisionCount: work.revisionCount + 1n });
    return attempt;
  }

  precheck(workItemUid: string, result: { readonly exitCode: number; readonly timedOut: boolean }): AttemptModel | undefined {
    if (result.exitCode === 0 && !result.timedOut) return undefined;
    if (!this.workItems.has(workItemUid)) throw new ContractFault("NotFound");
    const uid = `run_test_${this.nextAttempt++}`;
    const attempt: AttemptModel = {
      workAttemptUid: uid,
      workItemUid,
      state: "SKIPPED",
      skipReason: result.timedOut ? "PRECHECK_TIMEOUT" : "PRECHECK_NONZERO",
    };
    this.attempts.set(uid, attempt);
    return attempt;
  }

  recoverDispatch(attemptUid: string): string {
    const attempt = this.attempts.get(attemptUid);
    if (!attempt?.dispatchUid) throw new ContractFault("NotFound");
    this.dispatchKeys.add(`work/${attemptUid}/dispatch`);
    return attempt.dispatchUid;
  }

  finish(attemptUid: string, verificationPassed: boolean): AttemptModel {
    const current = this.attempts.get(attemptUid);
    if (!current) throw new ContractFault("NotFound");
    const finished: AttemptModel = { ...current, state: verificationPassed ? "SUCCEEDED" : "FAILED" };
    this.attempts.set(attemptUid, finished);
    const work = this.workItems.get(current.workItemUid)!;
    this.workItems.set(work.workItemUid, {
      ...work,
      state: verificationPassed && !work.scheduled ? "COMPLETED" : "ACTIVE",
      revisionCount: work.revisionCount + 1n,
    });
    return finished;
  }

  snapshotAndSplice(buffered: readonly { seq: bigint; uid: string }[]): string[] {
    const asOfSeq = BigInt(this.boardEvents.length);
    const snapshot = [...this.workItems.keys(), ...this.attempts.keys()];
    return [...snapshot, ...buffered.filter((event) => event.seq > asOfSeq).sort((a, b) => Number(a.seq - b.seq)).map((event) => event.uid)];
  }
}

export interface BridgeModel {
  readonly bridgeUid: string;
  state: "ACTIVE" | "DEGRADED";
  acknowledgedSeq?: bigint;
  consecutiveFailureCount: number;
  retryNotBeforeAt?: Date;
}

export class BridgeConformanceHost {
  constructor(readonly initialBackoffMs = 1000, readonly maximumBackoffMs = 8000) {}

  report(bridge: BridgeModel, seq: bigint, acknowledged: boolean, now: Date): void {
    if (acknowledged) {
      bridge.acknowledgedSeq = seq;
      bridge.consecutiveFailureCount = 0;
      delete bridge.retryNotBeforeAt;
      return;
    }
    bridge.consecutiveFailureCount += 1;
    const backoff = Math.min(this.initialBackoffMs * 2 ** (bridge.consecutiveFailureCount - 1), this.maximumBackoffMs);
    bridge.retryNotBeforeAt = new Date(now.getTime() + backoff);
  }

  filter(bridge: BridgeModel, seq: bigint, matches: boolean): boolean {
    if (!matches) {
      bridge.acknowledgedSeq = seq;
      return false;
    }
    return true;
  }

  gap(bridge: BridgeModel): void {
    bridge.state = "DEGRADED";
  }
}
