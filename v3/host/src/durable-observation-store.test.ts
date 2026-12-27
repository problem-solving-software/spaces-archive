import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { fromBinary, toBinary } from "@bufbuild/protobuf";
import { ObservationEvidenceKind, ObservedSessionSchema, ReportedLaunchClassification } from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import { DurableObservationStore, type ObservationInput } from "./durable-observation-store.ts";

const uid = (prefix: string, n: number) => `${prefix}_000000000000700080000000${n.toString(16).padStart(8, "0")}`;
const input = (source: string, key: string, session = "s-1", kind = ObservationEvidenceKind.PERMISSION_REQUESTED,
  classification = ReportedLaunchClassification.UNKNOWN): ObservationInput => ({ observationSourceUid: source, idempotencyKey: key, providerSessionRef: session, evidenceKind: kind, reportedLaunchClassification: classification });

function setup() {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-observation-"));
  let next = 1;
  let milliseconds = 1_700_000_000_000;
  const options = {
    path: join(directory, "observations.sqlite"), assertExclusiveHostOwnership: () => {},
    uid: (prefix: "obs" | "obr") => uid(prefix, next++), clock: () => new Date(milliseconds),
    authorizeSourceMutation: () => true,
  };
  return { directory, options, advance: (value: number) => { milliseconds += value; }, setTime: (value: number) => { milliseconds = value; } };
}

describe("DurableObservationStore", () => {
  test("checks Host ownership before opening SQLite", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-observation-"));
    expect(() => new DurableObservationStore({ path: join(directory, "db"), assertExclusiveHostOwnership: () => { throw new Error("not owner"); }, uid: (prefix) => uid(prefix, 1), authorizeSourceMutation: () => true })).toThrow("not owner");
    expect(existsSync(join(directory, "db"))).toBe(false);
    rmSync(directory, { recursive: true, force: true });
  });

  test("persists source/session, replays exact idempotency, and preserves need", () => {
    const setupState = setup();
    const first = new DurableObservationStore(setupState.options);
    const source = first.registerSource(uid("pri", 1), "claude");
    let changes = 0;
    const detach = first.observeChanges(() => {
      expect(first.listActiveRows(uid("pri", 1))).toHaveLength(1);
      changes += 1;
    });
    const accepted = first.acceptReceipt(input(source.observationSourceUid, "k1"));
    setupState.advance(10_000);
    const replay = first.acceptReceipt(input(source.observationSourceUid, "k1"));
    expect(changes).toBe(1);
    expect(replay).toEqual({ ...accepted, replay: true });
    expect(first.acceptReceipt(input(source.observationSourceUid, "k2", "s-1", ObservationEvidenceKind.RESPONSE_STOPPED)).observedSessionUid).toBe(accepted.observedSessionUid);
    setupState.advance(10_000);
    first.acceptReceipt(input(source.observationSourceUid, "k3", "s-1", ObservationEvidenceKind.IDLE_PROMPT));
    first.acceptReceipt(input(source.observationSourceUid, "k4", "s-1", ObservationEvidenceKind.RESPONSE_STOPPED));
    expect(first.listActiveRows(uid("pri", 1))[0]?.reportedNeed?.kind).toBe(ObservationEvidenceKind.PERMISSION_REQUESTED);
    expect(changes).toBe(4);
    detach();
    first.close();
    const reopened = new DurableObservationStore(setupState.options);
    expect(reopened.listActiveRows(uid("pri", 1))).toHaveLength(1);
    expect(() => reopened.acceptReceipt(input(source.observationSourceUid, "k1", "other"))).toThrow("idempotency key payload conflict");
    reopened.close();
    rmSync(setupState.directory, { recursive: true, force: true });
  });

  test("revocation excludes rows and rejects later ingress", () => {
    const state = setup();
    const store = new DurableObservationStore(state.options);
    const source = store.registerSource(uid("pri", 1), "codex");
    expect(store.activeSource(source.observationSourceUid, uid("pri", 1))?.providerRef).toBe("codex");
    expect(store.activeSource(source.observationSourceUid, uid("pri", 2))).toBeUndefined();
    store.acceptReceipt(input(source.observationSourceUid, "k1"));
    let revokedRows: number | undefined;
    store.observeChanges(() => { revokedRows = store.listActiveRows(uid("pri", 1)).length; });
    store.revokeSource(source.observationSourceUid);
    expect(store.activeSource(source.observationSourceUid, uid("pri", 1))).toBeUndefined();
    expect(revokedRows).toBe(0);
    expect(store.listActiveRows(uid("pri", 1))).toHaveLength(0);
    expect(() => store.acceptReceipt(input(source.observationSourceUid, "k2"))).toThrow("source unavailable");
    store.close(); rmSync(state.directory, { recursive: true, force: true });
  });

  test("enforces active source bound without evicting or reusing tombstones", () => {
    const state = setup();
    let allowed = true;
    const store = new DurableObservationStore({ ...state.options, authorizeSourceMutation: () => allowed });
    const sources = Array.from({ length: 16 }, (_, index) => store.registerSource(uid("pri", index + 1), "codex"));
    expect(() => store.registerSource(uid("pri", 17), "codex")).toThrow("capacity exhausted");
    store.revokeSource(sources[0]!.observationSourceUid);
    const replacement = store.registerSource(uid("pri", 17), "codex");
    expect(replacement.observationSourceUid).not.toBe(sources[0]!.observationSourceUid);
    allowed = false;
    expect(() => store.registerSource(uid("pri", 18), "codex")).toThrow("unauthorized");
    store.close(); rmSync(state.directory, { recursive: true, force: true });
  });

  test("enforces session and receipt bounds without eviction", () => {
    const state = setup();
    const store = new DurableObservationStore(state.options);
    const source = store.registerSource(uid("pri", 1), "codex");
    for (let index = 0; index < 1024; index += 1) store.acceptReceipt(input(source.observationSourceUid, `s-${index}`, `session-${index}`, ObservationEvidenceKind.SESSION_STARTED));
    expect(() => store.acceptReceipt(input(source.observationSourceUid, "s-over", "session-over"))).toThrow("session capacity exhausted");
    const receiptSource = store.registerSource(uid("pri", 2), "codex");
    for (let index = 0; index < 4096; index += 1) store.acceptReceipt(input(receiptSource.observationSourceUid, `r-${index}`, "one", ObservationEvidenceKind.SESSION_STARTED));
    expect(() => store.acceptReceipt(input(receiptSource.observationSourceUid, "r-over", "one"))).toThrow("receipt capacity exhausted");
    store.close(); rmSync(state.directory, { recursive: true, force: true });
  });

  test("rejects a future schema version and invalid pre-epoch clock", () => {
    const state = setup();
    const raw = new Database(state.options.path, { create: true });
    raw.exec("PRAGMA user_version = 99"); raw.close();
    expect(() => new DurableObservationStore(state.options)).toThrow("unsupported observation schema version");
    rmSync(state.directory, { recursive: true, force: true });
    const preEpoch = setup();
    const store = new DurableObservationStore({ ...preEpoch.options, clock: () => new Date(-1) });
    const source = store.registerSource(uid("pri", 1), "codex");
    expect(store.acceptReceipt(input(source.observationSourceUid, "negative" )).receivedAt).toMatchObject({ seconds: -1n, nanos: 999_000_000 });
    store.close(); rmSync(preEpoch.directory, { recursive: true, force: true });
  });

  test("refuses foreign and damaged schemas without repairing them", () => {
    for (const version of [0, 1]) {
      const state = setup();
      const raw = new Database(state.options.path, { create: true });
      try {
        raw.exec(`CREATE TABLE unrelated(value TEXT); PRAGMA user_version = ${version}`);
        expect(() => new DurableObservationStore(state.options)).toThrow();
        expect(raw.query("SELECT name FROM sqlite_schema WHERE type = 'table'").all())
          .toEqual([{ name: "unrelated" }]);
      } finally {
        raw.close(); rmSync(state.directory, { recursive: true, force: true });
      }
    }
  });

  test("rolls back a failed receipt mutation", () => {
    const state = setup();
    let invalidClock = true;
    const store = new DurableObservationStore({ ...state.options, clock: () => invalidClock ? new Date(Number.NaN) : new Date(1_700_000_000_000) });
    const source = store.registerSource(uid("pri", 1), "codex");
    expect(() => store.acceptReceipt(input(source.observationSourceUid, "rollback"))).toThrow("invalid Host clock");
    expect(store.listActiveRows(uid("pri", 1))).toHaveLength(0);
    invalidClock = false;
    expect(store.acceptReceipt(input(source.observationSourceUid, "rollback")).replay).toBe(false);
    store.close(); rmSync(state.directory, { recursive: true, force: true });
  });

  test("joins every two-classification permutation and absorbs conflict", () => {
    const state = setup();
    const store = new DurableObservationStore(state.options);
    const source = store.registerSource(uid("pri", 1), "claude");
    const U = ReportedLaunchClassification.UNKNOWN;
    const I = ReportedLaunchClassification.INTERACTIVE_SURFACE;
    const A = ReportedLaunchClassification.AUTOMATION;
    const C = ReportedLaunchClassification.CONFLICTING;
    const cases = [[U, I, I], [I, U, I], [U, A, A], [A, U, A], [I, A, C], [A, I, C]] as const;
    cases.forEach(([first, second, expected], index) => {
      const session = `join-${index}`;
      store.acceptReceipt(input(source.observationSourceUid, `${session}-1`, session, ObservationEvidenceKind.SESSION_STARTED, first));
      store.acceptReceipt(input(source.observationSourceUid, `${session}-2`, session, ObservationEvidenceKind.RESPONSE_STOPPED, second));
      expect(store.listActiveRows(uid("pri", 1)).find(row => row.providerSessionRef === session)?.reportedLaunchClassification).toBe(expected);
    });
    store.acceptReceipt(input(source.observationSourceUid, "absorb-1", "absorb", ObservationEvidenceKind.SESSION_STARTED, I));
    store.acceptReceipt(input(source.observationSourceUid, "absorb-2", "absorb", ObservationEvidenceKind.SESSION_STARTED, A));
    store.acceptReceipt(input(source.observationSourceUid, "absorb-3", "absorb", ObservationEvidenceKind.SESSION_STARTED, U));
    expect(store.listActiveRows(uid("pri", 1)).find(row => row.providerSessionRef === "absorb")?.reportedLaunchClassification).toBe(C);
    store.close(); rmSync(state.directory, { recursive: true, force: true });
  });

  test("an exact retry of a receipt stored before classification existed still replays", () => {
    const state = setup();
    const store = new DurableObservationStore(state.options);
    const source = store.registerSource(uid("pri", 1), "claude");
    const first = store.acceptReceipt(input(source.observationSourceUid, "pre-upgrade", "old", ObservationEvidenceKind.SESSION_STARTED, ReportedLaunchClassification.UNKNOWN));
    // Rewrite the stored digest to the pre-upgrade four-field form (no classification).
    const legacyDigest = createHash("sha256").update(`${source.observationSourceUid}\0pre-upgrade\0old\0${ObservationEvidenceKind.SESSION_STARTED}`).digest();
    const raw = new Database(join(state.directory, "observations.sqlite"));
    raw.query("UPDATE observation_receipts SET digest = ? WHERE idempotency_key = 'pre-upgrade'").run(legacyDigest);
    raw.close();
    const retry = store.acceptReceipt(input(source.observationSourceUid, "pre-upgrade", "old", ObservationEvidenceKind.SESSION_STARTED, ReportedLaunchClassification.UNKNOWN));
    expect(retry).toEqual({ ...first, replay: true });
    expect(() => store.acceptReceipt(input(source.observationSourceUid, "pre-upgrade", "old", ObservationEvidenceKind.SESSION_STARTED, ReportedLaunchClassification.INTERACTIVE_SURFACE))).toThrow("idempotency key payload conflict");
    expect(() => store.acceptReceipt(input(source.observationSourceUid, "pre-upgrade", "old", ObservationEvidenceKind.INPUT_SUBMITTED, ReportedLaunchClassification.UNKNOWN))).toThrow("idempotency key payload conflict");
    store.close(); rmSync(state.directory, { recursive: true, force: true });
  });

  test("classification participates in replay digest and legacy unspecified upgrades", () => {
    const state = setup();
    let store = new DurableObservationStore(state.options);
    const source = store.registerSource(uid("pri", 1), "claude");
    store.acceptReceipt(input(source.observationSourceUid, "same", "legacy", ObservationEvidenceKind.SESSION_STARTED, ReportedLaunchClassification.UNKNOWN));
    expect(() => store.acceptReceipt(input(source.observationSourceUid, "same", "legacy", ObservationEvidenceKind.SESSION_STARTED, ReportedLaunchClassification.AUTOMATION))).toThrow("idempotency key payload conflict");
    store.close();
    const raw = new Database(state.options.path);
    const stored = raw.query("SELECT record FROM observation_sessions WHERE provider_session_ref = 'legacy'").get() as { record: Uint8Array };
    const legacy = fromBinary(ObservedSessionSchema, stored.record);
    legacy.reportedLaunchClassification = ReportedLaunchClassification.UNSPECIFIED;
    raw.query("UPDATE observation_sessions SET record = ? WHERE provider_session_ref = 'legacy'").run(toBinary(ObservedSessionSchema, legacy));
    raw.close();
    store = new DurableObservationStore(state.options);
    expect(store.listActiveRows(uid("pri", 1))[0]?.reportedLaunchClassification).toBe(ReportedLaunchClassification.UNKNOWN);
    store.acceptReceipt(input(source.observationSourceUid, "upgrade", "legacy", ObservationEvidenceKind.SESSION_STARTED, ReportedLaunchClassification.INTERACTIVE_SURFACE));
    expect(store.listActiveRows(uid("pri", 1))[0]?.reportedLaunchClassification).toBe(ReportedLaunchClassification.INTERACTIVE_SURFACE);
    store.close(); rmSync(state.directory, { recursive: true, force: true });
  });

  test("tracks only interactive input receipt time without regression and clears it on conflict", () => {
    const state = setup();
    const store = new DurableObservationStore(state.options);
    const source = store.registerSource(uid("pri", 1), "claude");
    const accept = (key: string, kind: ObservationEvidenceKind, classification: ReportedLaunchClassification) =>
      store.acceptReceipt(input(source.observationSourceUid, key, "timed", kind, classification));
    store.acceptReceipt(input(source.observationSourceUid, "unknown-input", "unknown", ObservationEvidenceKind.INPUT_SUBMITTED, ReportedLaunchClassification.UNKNOWN));
    store.acceptReceipt(input(source.observationSourceUid, "automation-input", "automation", ObservationEvidenceKind.INPUT_SUBMITTED, ReportedLaunchClassification.AUTOMATION));
    expect(store.listActiveRows(uid("pri", 1)).filter(row => row.providerSessionRef !== "timed").every(row => row.lastReportedInputReceivedAt === undefined)).toBe(true);
    state.advance(60_000);
    const qualifying = accept("interactive-input", ObservationEvidenceKind.INPUT_SUBMITTED, ReportedLaunchClassification.INTERACTIVE_SURFACE);
    const timed = () => store.listActiveRows(uid("pri", 1)).find(row => row.providerSessionRef === "timed")!;
    expect(timed().lastReportedInputReceivedAt).toEqual(qualifying.receivedAt);
    state.setTime(1_699_999_460_000);
    accept("rollback-input", ObservationEvidenceKind.INPUT_SUBMITTED, ReportedLaunchClassification.INTERACTIVE_SURFACE);
    expect(timed().lastReportedInputReceivedAt).toEqual(qualifying.receivedAt);
    const beforeReplay = timed().lastReportedInputReceivedAt;
    store.acceptReceipt(input(source.observationSourceUid, "interactive-input", "timed", ObservationEvidenceKind.INPUT_SUBMITTED, ReportedLaunchClassification.INTERACTIVE_SURFACE));
    expect(timed().lastReportedInputReceivedAt).toEqual(beforeReplay);
    accept("conflict", ObservationEvidenceKind.SESSION_STARTED, ReportedLaunchClassification.AUTOMATION);
    expect(timed().lastReportedInputReceivedAt).toBeUndefined();
    accept("after-conflict", ObservationEvidenceKind.INPUT_SUBMITTED, ReportedLaunchClassification.INTERACTIVE_SURFACE);
    expect(timed().lastReportedInputReceivedAt).toBeUndefined();
    store.close();
    const reopened = new DurableObservationStore(state.options);
    const row = reopened.listActiveRows(uid("pri", 1)).find(value => value.providerSessionRef === "timed")!;
    expect(row.reportedLaunchClassification).toBe(ReportedLaunchClassification.CONFLICTING);
    expect(row.lastReportedInputReceivedAt).toBeUndefined();
    reopened.close(); rmSync(state.directory, { recursive: true, force: true });
  });

  test("does not infer a reported input from later interactive non-input evidence in either order", () => {
    for (const reverse of [false, true]) {
      const state = setup();
      const store = new DurableObservationStore(state.options);
      const source = store.registerSource(uid("pri", 1), "claude");
      const receipts = [
        input(source.observationSourceUid, "u", "counter", ObservationEvidenceKind.INPUT_SUBMITTED, ReportedLaunchClassification.UNKNOWN),
        input(source.observationSourceUid, "i", "counter", ObservationEvidenceKind.RESPONSE_STOPPED, ReportedLaunchClassification.INTERACTIVE_SURFACE),
      ];
      for (const receipt of reverse ? receipts.reverse() : receipts) store.acceptReceipt(receipt);
      expect(store.listActiveRows(uid("pri", 1))[0]?.lastReportedInputReceivedAt).toBeUndefined();
      store.close(); rmSync(state.directory, { recursive: true, force: true });
    }
  });

  test("conflicting interactive input and automation converge without a timestamp in either order", () => {
    for (const reverse of [false, true]) {
      const state = setup();
      const store = new DurableObservationStore(state.options);
      const source = store.registerSource(uid("pri", 1), "claude");
      const receipts = [
        input(source.observationSourceUid, "interactive", "conflict-order", ObservationEvidenceKind.INPUT_SUBMITTED, ReportedLaunchClassification.INTERACTIVE_SURFACE),
        input(source.observationSourceUid, "automation", "conflict-order", ObservationEvidenceKind.SESSION_STARTED, ReportedLaunchClassification.AUTOMATION),
      ];
      for (const receipt of reverse ? receipts.reverse() : receipts) store.acceptReceipt(receipt);
      const row = store.listActiveRows(uid("pri", 1))[0]!;
      expect(row.reportedLaunchClassification).toBe(ReportedLaunchClassification.CONFLICTING);
      expect(row.lastReportedInputReceivedAt).toBeUndefined();
      store.close(); rmSync(state.directory, { recursive: true, force: true });
    }
  });

  test("rejects unspecified, conflicting, and unknown ingress classification bytes", () => {
    const state = setup();
    const store = new DurableObservationStore(state.options);
    const source = store.registerSource(uid("pri", 1), "claude");
    for (const classification of [0, 4, 5]) {
      expect(() => store.acceptReceipt(input(source.observationSourceUid, `invalid-${classification}`, "invalid",
        ObservationEvidenceKind.SESSION_STARTED, classification as ReportedLaunchClassification)))
        .toThrow("invalid reported launch classification");
    }
    store.close(); rmSync(state.directory, { recursive: true, force: true });
  });
});
