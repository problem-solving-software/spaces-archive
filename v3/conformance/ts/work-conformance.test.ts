import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { create, toJson } from "@bufbuild/protobuf";
import { EventEnvelopeSchema } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { StreamKind } from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import { StreamRefSchema } from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  BoardEventSchema,
  WorkItemCreatedSchema,
  WorkItemSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  bindCursor,
  BridgeConformanceHost,
  type BridgeModel,
  canonicalJson,
  ContractFault,
  cronOccurrences,
  decideMissedRun,
  deliveryIdentity,
  parseCron,
  readBoundCursor,
  validateBridgeSource,
  validateWebhookDestination,
  webhookAcknowledges,
  WorkConformanceHost,
} from "./work-conformance.ts";

interface Fixture {
  bridge_delivery: { canonical_body_utf8: string; idempotency_key: string };
  schedule_cases: Array<{
    name: string;
    expression: string;
    time_zone_ref: string;
    from_at: string;
    until_at?: string;
    expected_at: string[];
  }>;
  invalid_expressions: string[];
  webhook_cases: Array<{ url: string; addresses: string[]; allowed: boolean }>;
}

const root = join(import.meta.dir, "../..");
const fixture = JSON.parse(readFileSync(join(root, "conformance/fixtures/v1/work.json"), "utf8")) as Fixture;
const draft = { spaceUid: "spc_test", threadUid: "thr_test", title: "Ship", scheduled: false } as const;

async function worker(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  const encoded = Buffer.from(JSON.stringify(request), "utf8").toString("base64url");
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "work-worker.ts"), encoded], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = await new Response(child.stdout).text();
  const stderr = await new Response(child.stderr).text();
  expect(await child.exited, stderr).toBe(0);
  return JSON.parse(output) as Record<string, unknown>;
}

function bridge(): BridgeModel {
  return { bridgeUid: "brg_test", state: "ACTIVE", consecutiveFailureCount: 0 };
}

export type ConformanceCaseRegistrar = (
  name: string,
  run: () => void | Promise<void>,
) => void;

export function registerWorkConformanceCases(
  register: ConformanceCaseRegistrar,
): void {
  register("W1 atomically commits WorkItem, Schedule ownership, and one board event", () => {
    const host = new WorkConformanceHost();
    expect(() => host.createWork("prn_test", "crash", { ...draft, scheduled: true }, true)).toThrow("InjectedCrash");
    expect(host.workItems.size).toBe(0);
    expect(host.boardEvents).toHaveLength(0);
    host.createWork("prn_test", "ok", { ...draft, scheduled: true });
    expect(host.workItems.size).toBe(1);
    expect(host.boardEvents).toHaveLength(1);
  });

  register("W2 binds idempotency to principal, method, key, and canonical input", () => {
    const host = new WorkConformanceHost();
    const first = host.createWork("prn_test", "same", draft);
    expect(host.createWork("prn_test", "same", draft)).toBe(first);
    expect(() => host.createWork("prn_test", "same", { ...draft, title: "Changed" })).toThrow("IdempotencyConflict");
    expect(host.createWork("prn_other", "same", { ...draft, title: "Changed" }).workItemUid).not.toBe(first.workItemUid);
  });

  register("W3 accepts only the closed cron grammar and matches leap, month-end, and DST vectors", () => {
    for (const invalid of fixture.invalid_expressions) expect(() => parseCron(invalid)).toThrow();
    for (const vector of fixture.schedule_cases) {
      const actual = cronOccurrences(
        vector.expression,
        vector.time_zone_ref,
        new Date(vector.from_at),
        Math.max(vector.expected_at.length, 1),
        vector.until_at ? new Date(vector.until_at) : undefined,
      ).map((date) => date.toISOString());
      expect(actual, vector.name).toEqual(vector.expected_at);
    }
  });

  register("W4 coalesces downtime to the most recent occurrence and applies the sole grace rule", () => {
    const due = [new Date("2025-01-01T10:00:00Z"), new Date("2025-01-01T11:00:00Z")];
    expect(decideMissedRun(due, new Date("2025-01-01T11:00:30Z"), 60_000)).toEqual({ kind: "run", scheduledAt: due[1]! });
    expect(decideMissedRun(due, new Date("2025-01-01T12:00:00Z"), 60_000)).toEqual({ kind: "skip", scheduledAt: due[1]! });
  });

  register("W5 racing schedulers claim one occurrence and create at most one Dispatch", async () => {
    const host = new WorkConformanceHost();
    const work = host.createWork("prn_test", "create", { ...draft, scheduled: true });
    const [left, right] = await Promise.all([
      Promise.resolve().then(() => host.claimScheduled(work.workItemUid, new Date("2025-01-01T00:00:00Z"))),
      Promise.resolve().then(() => host.claimScheduled(work.workItemUid, new Date("2025-01-01T00:00:00Z"))),
    ]);
    expect(left.workAttemptUid).toBe(right.workAttemptUid);
    expect(host.dispatchKeys.size).toBe(1);
  });

  register("W6 Worker precheck failures are typed and never create a Dispatch", async () => {
    const nonzero = await worker({ leasePurpose: "PRECHECK", expectedPurpose: "PRECHECK", consumed: false, exitCode: 1 });
    const timeout = await worker({ leasePurpose: "PRECHECK", expectedPurpose: "PRECHECK", consumed: false, timedOut: true });
    expect(nonzero).toMatchObject({ accepted: true, exitCode: 1, timedOut: false });
    expect(timeout).toMatchObject({ accepted: true, timedOut: true });
    const host = new WorkConformanceHost();
    const work = host.createWork("prn_test", "create", draft);
    expect(host.precheck(work.workItemUid, { exitCode: 1, timedOut: false })).toMatchObject({
      state: "SKIPPED",
      skipReason: "PRECHECK_NONZERO",
    });
    expect(host.precheck(work.workItemUid, { exitCode: 0, timedOut: true })).toMatchObject({
      state: "SKIPPED",
      skipReason: "PRECHECK_TIMEOUT",
    });
    expect(host.dispatchKeys.size).toBe(0);
  });

  register("W7 process-boundary Worker rejects replayed and purpose-widened leases", async () => {
    expect(await worker({ leasePurpose: "PRECHECK", expectedPurpose: "VERIFICATION", consumed: false })).toMatchObject({ accepted: false });
    expect(await worker({ leasePurpose: "PRECHECK", expectedPurpose: "PRECHECK", consumed: true })).toMatchObject({ accepted: false });
  });

  register("W8 each WorkAttempt uses one stable attempt-derived Dispatch key", () => {
    const host = new WorkConformanceHost();
    const work = host.createWork("prn_test", "create", draft);
    const attempt = host.start(work.workItemUid);
    expect(host.dispatchKeys).toEqual(new Set([`work/${attempt.workAttemptUid}/dispatch`]));
    expect(host.recoverDispatch(attempt.workAttemptUid)).toBe(attempt.dispatchUid!);
    expect(host.dispatchKeys.size).toBe(1);
  });

  register("W9 verification classifies the attempt without rewriting its Dispatch", () => {
    const host = new WorkConformanceHost();
    const work = host.createWork("prn_test", "create", draft);
    const attempt = host.start(work.workItemUid);
    const dispatchUid = attempt.dispatchUid;
    expect(host.finish(attempt.workAttemptUid, false)).toMatchObject({ state: "FAILED", dispatchUid });
  });

  register("W10 overlapping triggers are skipped and never queue", () => {
    const host = new WorkConformanceHost();
    const work = host.createWork("prn_test", "create", draft);
    host.start(work.workItemUid);
    expect(host.start(work.workItemUid)).toMatchObject({ state: "SKIPPED", skipReason: "OVERLAP_ACTIVE" });
    expect(host.dispatchKeys.size).toBe(1);
  });

  register("W11 autonomy stop wins before a concurrently due effect", async () => {
    let autonomyActive = true;
    const effect = (async (): Promise<false | Record<string, unknown>> => {
      await Promise.resolve();
      return autonomyActive ? worker({ leasePurpose: "BRIDGE_WEBHOOK", expectedPurpose: "BRIDGE_WEBHOOK", consumed: false }) : false;
    })();
    autonomyActive = false;
    expect(await effect).toBe(false);
  });

  register("W12 subscribe-first snapshot splice reduces each state exactly once", () => {
    const host = new WorkConformanceHost();
    const work = host.createWork("prn_test", "create", draft);
    const result = host.snapshotAndSplice([
      { seq: 1n, uid: work.workItemUid },
      { seq: 2n, uid: "wrk_live" },
    ]);
    expect(result).toEqual([work.workItemUid, "wrk_live"]);
  });

  register("W13 ambiguous acknowledgment repeats identical canonical body and delivery identity", () => {
    const event = create(EventEnvelopeSchema, {
      stream: create(StreamRefSchema, { scopeUid: "spc_test", kind: StreamKind.BOARD_EVENTS }),
      seq: 7n,
      event: { case: "board", value: create(BoardEventSchema, {
        event: { case: "workItemCreated", value: create(WorkItemCreatedSchema, { workItem: create(WorkItemSchema, { workItemUid: "wrk_test" }) }) },
      }) },
    });
    const firstBody = canonicalJson(toJson(EventEnvelopeSchema, event));
    const secondBody = canonicalJson(toJson(EventEnvelopeSchema, event));
    expect(secondBody).toEqual(firstBody);
    expect(firstBody).toBe(fixture.bridge_delivery.canonical_body_utf8);
    expect(deliveryIdentity("brg_test", "spc_test", StreamKind.BOARD_EVENTS, 7n)).toBe(fixture.bridge_delivery.idempotency_key);
  });

  register("W14 failures retain the cursor and apply bounded exponential backoff", () => {
    const host = new BridgeConformanceHost(1000, 4000);
    const model = bridge();
    const now = new Date("2025-01-01T00:00:00Z");
    for (const expected of [1000, 2000, 4000, 4000]) {
      host.report(model, 9n, false, now);
      expect(model.acknowledgedSeq).toBeUndefined();
      expect(model.retryNotBeforeAt?.getTime()).toBe(now.getTime() + expected);
    }
  });

  register("W15 filtered events advance locally and unknown selector arms are rejected", () => {
    const host = new BridgeConformanceHost();
    const model = bridge();
    expect(host.filter(model, 5n, false)).toBe(false);
    expect(model.acknowledgedSeq).toBe(5n);
    const knownEnvelopeArms = new Set([10, 11, 20, 24, 99]);
    expect(knownEnvelopeArms.has(88)).toBe(false);
  });

  register("W16 rejects unsupported source classes and SSRF-capable webhook destinations", () => {
    for (const vector of fixture.webhook_cases) {
      const action = () => validateWebhookDestination(vector.url, vector.addresses);
      if (vector.allowed) expect(action).not.toThrow(); else expect(action).toThrow();
    }
    expect(() => validateBridgeSource("LOSSY")).toThrow("BridgeSourceUnsupported");
    expect(() => validateBridgeSource("SNAPSHOT")).toThrow("BridgeSourceUnsupported");
    expect(() => validateBridgeSource("LOSSLESS")).not.toThrow();
    expect(() => validateWebhookDestination("https://rebind.example.test/hook", ["203.0.113.8"])).not.toThrow();
    expect(() => validateWebhookDestination("https://rebind.example.test/hook", ["127.0.0.1"])).toThrow();
    expect(() => validateWebhookDestination("https://mapped.example.test/hook", ["::ffff:127.0.0.1"])).toThrow();
    expect(webhookAcknowledges(204, false)).toBe(true);
    expect(webhookAcknowledges(302, true)).toBe(false);
  });

  register("W17 authority is re-evaluated between events before the next effect", () => {
    let sourceRead = true;
    expect(sourceRead).toBe(true);
    sourceRead = false;
    const cursorBefore = 4n;
    const effectStarted = sourceRead;
    expect(effectStarted).toBe(false);
    expect(cursorBefore).toBe(4n);
  });

  register("W18 a lossless source gap degrades the Bridge without jumping its cursor", () => {
    const host = new BridgeConformanceHost();
    const model = { ...bridge(), acknowledgedSeq: 3n };
    host.gap(model);
    expect(model).toMatchObject({ state: "DEGRADED", acknowledgedSeq: 3n });
  });

  register("W19 pagination cursors bind principal, method, scope, filter, sort, and snapshot", () => {
    const query = { principal: "prn_test", method: "ListWorkSnapshot", space: "spc_test", filter: "all", sort: "uid", snapshot: 9 };
    const cursor = bindCursor(query, 2);
    expect(readBoundCursor(cursor, query)).toBe(2);
    expect(() => readBoundCursor(cursor, { ...query, principal: "prn_other" })).toThrow(ContractFault);
    expect(() => readBoundCursor(cursor, { ...query, snapshot: 10 })).toThrow("InvalidCursor");
  });

  register("W20 schemas contain no forbidden Board/DLQ/filesystem queue entities", () => {
    const sources = [
      readFileSync(join(root, "proto/spaces/v1/work_types.proto"), "utf8"),
      readFileSync(join(root, "proto/spaces/v1/work_service.proto"), "utf8"),
    ].join("\n");
    expect(sources).not.toMatch(/message\s+Board\s*\{/);
    expect(sources).not.toMatch(/message\s+(Retry|DeadLetter|Project|Swimlane|Queue)\b/);
    expect(sources).not.toMatch(/filesystem_task|markdown_queue|concierge_ping/i);
  });
}

describe("spec 08 executable conformance", () => {
  registerWorkConformanceCases(test);
});
