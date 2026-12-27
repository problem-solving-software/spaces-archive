import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableObservationStore } from "./durable-observation-store.ts";
import { NativeObservationRuntime } from "./native-observation-runtime.ts";
import { ObservationEvidenceKind, ReportedLaunchClassification } from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import { NativeHostBridgeOperation } from "./native-host-bridge-protocol.ts";
import { encodeNativeObservationReceipt, type NativeObservationReceipt } from "./native-observation-protocol.ts";

const owner = "pri_00000000000070008000000000000001";
test("native observation storage requires lifetime ownership before any database opens", () => {
  const directory = mkdtempSync(join(tmpdir(), "spaces-native-observation-"));
  try {
    expect(() => new NativeObservationRuntime({ runtimeDirectory: directory, ownerPrincipalUid: owner,
      assertExclusiveHostOwnership: () => { throw new Error("not owner"); } })).toThrow("not owner");
    expect(existsSync(join(directory, "host-uid-state.sqlite3"))).toBe(false);
    expect(existsSync(join(directory, "host-observations.sqlite3"))).toBe(false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("native restart exposes durable evidence without claiming source authentication", () => {
  const directory = mkdtempSync(join(tmpdir(), "spaces-native-observation-"));
  let runtime: NativeObservationRuntime | undefined;
  try {
    const store = new DurableObservationStore({
      path: join(directory, "host-observations.sqlite3"),
      assertExclusiveHostOwnership: () => {}, authorizeSourceMutation: () => true,
      uid: prefix => `${prefix}_00000000000070008000000000000001`,
    });
    const source = store.registerSource(owner, "anthropic");
    store.acceptReceipt({ observationSourceUid: source.observationSourceUid, idempotencyKey: "one",
      providerSessionRef: "session", evidenceKind: ObservationEvidenceKind.PERMISSION_REQUESTED,
      reportedLaunchClassification: ReportedLaunchClassification.UNKNOWN });
    store.close();
    const options = { runtimeDirectory: directory, ownerPrincipalUid: owner, assertExclusiveHostOwnership: () => {} };
    runtime = new NativeObservationRuntime(options);
    expect(runtime.reader.readRows()[0]?.reportedNeed?.kind).toBe(ObservationEvidenceKind.PERMISSION_REQUESTED);
    expect(runtime.reader.authenticatedSourceUids().size).toBe(0);
    runtime.close();
    runtime.close();
    runtime = new NativeObservationRuntime(options);
    expect(runtime.reader.readRows()).toHaveLength(1);
    expect(runtime.reader.authenticatedSourceUids().size).toBe(0);
  } finally { runtime?.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("Runtime.start commits NEXT before ACK, authenticates the source, then fails closed", async () => {
  const directory = mkdtempSync(join(tmpdir(), "spaces-native-observation-"));
  let runtime: NativeObservationRuntime | undefined;
  try {
    const seed = new DurableObservationStore({ path: join(directory, "host-observations.sqlite3"), assertExclusiveHostOwnership: () => {}, authorizeSourceMutation: () => true, uid: prefix => `${prefix}_00000000000070008000000000000001` });
    const source = seed.registerSource(owner, "anthropic");
    seed.close();
    const receipt: NativeObservationReceipt = { registrationEpoch: 1n, observationSourceUid: source.observationSourceUid, providerRef: source.providerRef, idempotencyKey: "runtime-1", providerSessionRef: "session", evidenceKind: ObservationEvidenceKind.PERMISSION_REQUESTED, reportedLaunchClassification: ReportedLaunchClassification.UNKNOWN };
    const body = Uint8Array.of(1, ...encodeNativeObservationReceipt(receipt));
    let nextCalls = 0;
    let ackCalls = 0;
    let resolveReady!: () => void;
    let resolveFailed!: () => void;
    const ready = new Promise<void>(resolve => { resolveReady = resolve; });
    const failed = new Promise<void>(resolve => { resolveFailed = resolve; });
    runtime = new NativeObservationRuntime({ runtimeDirectory: directory, ownerPrincipalUid: owner, assertExclusiveHostOwnership: () => {} });
    const unobserve = runtime.reader.observeChanges!(() => {
      if (runtime!.reader.readRows().length === 1 && runtime!.reader.authenticatedSourceUids().has(source.observationSourceUid)) resolveReady();
    });
    runtime.start({ controlRequest: async operation => {
      if (operation === NativeHostBridgeOperation.OBSERVATION_SOURCES_SYNCHRONIZE) return new Uint8Array();
      if (operation === NativeHostBridgeOperation.OBSERVATION_CONFIG_NEXT) return Uint8Array.of(0);
      if (operation === NativeHostBridgeOperation.OBSERVATION_NEXT) { nextCalls += 1; if (nextCalls === 1) return body; throw new Error("bridge failed"); }
      ackCalls += 1;
      return new Uint8Array();
    } }, resolveFailed);
    await ready;
    expect(ackCalls).toBe(1);
    expect(runtime.reader.readRows()[0]?.reportedNeed?.kind).toBe(ObservationEvidenceKind.PERMISSION_REQUESTED);
    await failed;
    expect(runtime.reader.authenticatedSourceUids().size).toBe(0);
    const callsAfterFailure = nextCalls;
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(nextCalls).toBe(callsAfterFailure);
    unobserve();
  } finally { runtime?.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("observer health notifies after a hook already authenticated the Codex source", async () => {
  const directory = mkdtempSync(join(tmpdir(), "spaces-native-observation-health-"));
  let runtime: NativeObservationRuntime | undefined;
  try {
    const seed = new DurableObservationStore({ path: join(directory, "host-observations.sqlite3"),
      assertExclusiveHostOwnership: () => {}, authorizeSourceMutation: () => true,
      uid: prefix => `${prefix}_00000000000070008000000000000001` });
    const source = seed.registerSource(owner, "codex"); seed.close();
    const base: NativeObservationReceipt = { registrationEpoch: 1n,
      observationSourceUid: source.observationSourceUid, providerRef: "codex",
      idempotencyKey: "hook", providerSessionRef: "thread", evidenceKind: ObservationEvidenceKind.SESSION_STARTED,
      reportedLaunchClassification: ReportedLaunchClassification.UNKNOWN };
    const bodies = [base, { ...base, idempotencyKey: "observer", socketSourceHealth: "spaces_owned" as const }]
      .map(value => Uint8Array.of(1, ...encodeNativeObservationReceipt(value)));
    runtime = new NativeObservationRuntime({ runtimeDirectory: directory, ownerPrincipalUid: owner,
      assertExclusiveHostOwnership: () => {} });
    let changes = 0; let authenticatedChangeCount = 0; let resolve!: () => void;
    const updated = new Promise<void>(done => { resolve = done; });
    runtime.reader.observeChanges!(() => {
      changes += 1;
      const health = runtime!.reader.socketSourceHealth!().get(source.observationSourceUid);
      if (runtime!.reader.authenticatedSourceUids().has(source.observationSourceUid)
          && health === undefined && authenticatedChangeCount === 0) authenticatedChangeCount = changes;
      if (health === "spaces_owned") resolve();
    });
    runtime.start({ controlRequest: async operation => {
      if (operation === NativeHostBridgeOperation.OBSERVATION_SOURCES_SYNCHRONIZE) return new Uint8Array();
      if (operation === NativeHostBridgeOperation.OBSERVATION_CONFIG_NEXT) return Uint8Array.of(0);
      if (operation === NativeHostBridgeOperation.OBSERVATION_NEXT) return bodies.shift() ?? new Promise<Uint8Array>(() => {});
      return new Uint8Array();
    } }, () => {});
    await updated;
    expect(authenticatedChangeCount).toBeGreaterThan(0);
    expect(changes).toBeGreaterThan(authenticatedChangeCount);
  } finally { runtime?.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("Runtime.start rejects a source/provider mismatch without ACK", async () => {
  const directory = mkdtempSync(join(tmpdir(), "spaces-native-observation-"));
  let runtime: NativeObservationRuntime | undefined;
  try {
    const seed = new DurableObservationStore({ path: join(directory, "host-observations.sqlite3"), assertExclusiveHostOwnership: () => {}, authorizeSourceMutation: () => true, uid: prefix => `${prefix}_00000000000070008000000000000001` });
    const source = seed.registerSource(owner, "anthropic");
    seed.close();
    const receipt: NativeObservationReceipt = { registrationEpoch: 1n, observationSourceUid: source.observationSourceUid, providerRef: "codex", idempotencyKey: "mismatch", providerSessionRef: "session", evidenceKind: ObservationEvidenceKind.PERMISSION_REQUESTED, reportedLaunchClassification: ReportedLaunchClassification.UNKNOWN };
    let ackCalls = 0;
    let resolveFailed!: () => void;
    const failed = new Promise<void>(resolve => { resolveFailed = resolve; });
    runtime = new NativeObservationRuntime({ runtimeDirectory: directory, ownerPrincipalUid: owner, assertExclusiveHostOwnership: () => {} });
    runtime.start({ controlRequest: async operation => {
      if (operation === NativeHostBridgeOperation.OBSERVATION_SOURCES_SYNCHRONIZE) return new Uint8Array();
      if (operation === NativeHostBridgeOperation.OBSERVATION_CONFIG_NEXT) return Uint8Array.of(0);
      if (operation === NativeHostBridgeOperation.OBSERVATION_NEXT) return Uint8Array.of(1, ...encodeNativeObservationReceipt(receipt));
      ackCalls += 1; return new Uint8Array();
    } }, resolveFailed);
    await failed;
    expect(ackCalls).toBe(0);
    expect(runtime.reader.readRows()).toEqual([]);
  } finally { runtime?.close(); rmSync(directory, { recursive: true, force: true }); }
});
