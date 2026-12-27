import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ObservationEvidenceKind, ReportedLaunchClassification } from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import { DurableObservationStore } from "./durable-observation-store.ts";
import { projectObservedSessions } from "./observed-session-projection.ts";
import vectors from "../../worker/src/fixtures/observation-submission-vectors.json";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import { NativeHostBridgeOperation, NativeHostBridgeKind, NativeHostBridgeStatus, encodeNativeHostBridgeFrame, decodeNativeHostBridgeFrame } from "./native-host-bridge-protocol.ts";
import { decodeNativeObservationNext, encodeNativeObservationReceipt, type NativeObservationReceipt } from "./native-observation-protocol.ts";
import { deliverNextObservation } from "./native-observation-pump.ts";

const source = "obr_00000000000070008000000000000001";
const receipt: NativeObservationReceipt = { registrationEpoch: 7n, observationSourceUid: source, providerRef: "claude", idempotencyKey: "key-1", providerSessionRef: "session-1", evidenceKind: ObservationEvidenceKind.PERMISSION_REQUESTED, reportedLaunchClassification: ReportedLaunchClassification.INTERACTIVE_SURFACE };
const nextBody = () => Uint8Array.of(1, ...encodeNativeObservationReceipt(receipt));

describe("native observation pump", () => {
  test("observation frame allocation does not reuse reserved enrollment or retired operations", () => {
    const operations = [NativeHostBridgeOperation.OBSERVATION_NEXT, NativeHostBridgeOperation.OBSERVATION_ACKNOWLEDGE,
      NativeHostBridgeOperation.OBSERVATION_CONFIG_NEXT, NativeHostBridgeOperation.OBSERVATION_CONFIG_ACKNOWLEDGE,
      NativeHostBridgeOperation.OBSERVATION_SOURCES_SYNCHRONIZE];
    for (const [index, operation] of operations.entries()) {
      const frame = encodeNativeHostBridgeFrame({ kind: NativeHostBridgeKind.REQUEST, launchNonce: new Uint8Array(16),
        requestId: 1n, operation, status: NativeHostBridgeStatus.OK, body: new Uint8Array() });
      expect(new DataView(frame.buffer).getUint16(36, false)).toBe(33 + index);
      expect(decodeNativeHostBridgeFrame(frame).operation).toBe(operation);
      for (const reserved of [28, 29, 30, 31, 32]) {
        const old = frame.slice(); new DataView(old.buffer).setUint16(36, reserved, false);
        expect(() => decodeNativeHostBridgeFrame(old)).toThrow();
      }
    }
  });
  test("commits canonical NEXT before acknowledging the exact receipt body", async () => {
    const calls: Array<{ operation: NativeHostBridgeOperation; body: Uint8Array }> = [];
    let committed: NativeObservationReceipt | undefined;
    const result = await deliverNextObservation({ controlRequest: async (operation, body) => { calls.push({ operation, body }); if (operation === NativeHostBridgeOperation.OBSERVATION_ACKNOWLEDGE) expect(committed).toEqual(receipt); return operation === NativeHostBridgeOperation.OBSERVATION_NEXT ? nextBody() : new Uint8Array(); } }, { stopped: () => false, commit: (value) => { committed = value; } });
    expect(result).toBe(true);
    expect(committed).toEqual(receipt);
    expect(calls.map((call) => call.operation)).toEqual([NativeHostBridgeOperation.OBSERVATION_NEXT, NativeHostBridgeOperation.OBSERVATION_ACKNOWLEDGE]);
    expect(calls[1]?.body).toEqual(encodeNativeObservationReceipt(receipt));
  });

  test("does not acknowledge when commit fails or stop wins while NEXT is pending", async () => {
    const calls: NativeHostBridgeOperation[] = [];
    await expect(deliverNextObservation({ controlRequest: async (operation) => { calls.push(operation); return nextBody(); } }, { stopped: () => false, commit: () => { throw new Error("commit failed"); } })).rejects.toThrow("commit failed");
    expect(calls).toEqual([NativeHostBridgeOperation.OBSERVATION_NEXT]);
    let release!: (body: Uint8Array) => void;
    let stopped = false;
    const pending = deliverNextObservation({ controlRequest: async (operation) => { calls.push(operation); return new Promise<Uint8Array>((resolve) => { release = resolve; }); } }, { stopped: () => stopped, commit: () => { throw new Error("must not commit"); } });
    stopped = true; release(nextBody());
    expect(await pending).toBe(false);
    expect(calls.at(-1)).toBe(NativeHostBridgeOperation.OBSERVATION_NEXT);
  });

  test("treats empty NEXT as no work and rejects malformed tokenlike bodies", () => {
    expect(decodeNativeObservationNext(Uint8Array.of(0))).toBeUndefined();
    expect(() => decodeNativeObservationNext(Uint8Array.of(0, 1))).toThrow(NativeHostBridgeError);
    const encoded = encodeNativeObservationReceipt(receipt);
    const zeroEpoch = encoded.slice(); zeroEpoch.fill(0, 0, 8);
    expect(() => decodeNativeObservationNext(Uint8Array.of(1, ...zeroEpoch))).toThrow(NativeHostBridgeError);
    const unknownKind = encoded.slice(); unknownKind[unknownKind.length - 2] = 9;
    expect(() => decodeNativeObservationNext(Uint8Array.of(1, ...unknownKind))).toThrow(NativeHostBridgeError);
    for (const classification of [0, 4, 5]) {
      const invalidClassification = encoded.slice(); invalidClassification[invalidClassification.length - 1] = classification;
      expect(() => decodeNativeObservationNext(Uint8Array.of(1, ...invalidClassification))).toThrow(NativeHostBridgeError);
    }
    expect(() => decodeNativeObservationNext(Uint8Array.of(1, ...encoded.slice(0, -1)))).toThrow(NativeHostBridgeError);
    expect(() => decodeNativeObservationNext(Uint8Array.of(1, ...encoded, 0))).toThrow(NativeHostBridgeError);
    const codex = encodeNativeObservationReceipt({ ...receipt, providerRef: "codex" });
    expect(decodeNativeObservationNext(Uint8Array.of(1, ...codex, 0))?.socketSourceHealth).toBe("unknown");
    expect(decodeNativeObservationNext(Uint8Array.of(1, ...codex, 2))?.socketSourceHealth).toBe("spaces_owned");
    expect(() => decodeNativeObservationNext(Uint8Array.of(1, ...codex, 4))).toThrow(NativeHostBridgeError);
  });

  test("retries after lost ACK without refreshing the durable receipt timestamp", async () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-native-pump-"));
    let store: DurableObservationStore | undefined;
    let now = 1_700_000_000_000;
    try {
      store = new DurableObservationStore({ path: join(directory, "observation.sqlite"), assertExclusiveHostOwnership: () => {}, authorizeSourceMutation: () => true, uid: (prefix) => `${prefix}_0000000000007000800000000000000${prefix === "obr" ? "1" : "2"}`, clock: () => new Date(now) });
      store.registerSource("pri_00000000000070008000000000000001", "claude");
      let acknowledgeCount = 0;
      const bridge = { controlRequest: async (operation: NativeHostBridgeOperation, body: Uint8Array) => {
        if (operation === NativeHostBridgeOperation.OBSERVATION_NEXT) return nextBody();
        acknowledgeCount += 1;
        if (acknowledgeCount === 1) throw new Error("lost ACK");
        expect(body).toEqual(encodeNativeObservationReceipt(receipt));
        return new Uint8Array();
      } };
      const commit = (value: NativeObservationReceipt) => store!.acceptReceipt(value);
      await expect(deliverNextObservation(bridge, { stopped: () => false, commit })).rejects.toThrow("lost ACK");
      now += 10_000;
      const first = store.listActiveRows("pri_00000000000070008000000000000001")[0]!;
      await expect(deliverNextObservation(bridge, { stopped: () => false, commit })).resolves.toBe(true);
      const second = store.listActiveRows("pri_00000000000070008000000000000001")[0]!;
      expect(second.lastEvidenceReceivedAt).toEqual(first.lastEvidenceReceivedAt);
      store.close();
    } finally { store?.close(); rmSync(directory, { recursive: true, force: true }); }
  });

  test("carries shared golden NEXT vectors through pump, store, and projection", async () => {
    for (const vector of vectors.filter(value => value.accepted)) {
      const directory = mkdtempSync(join(tmpdir(), "spaceskit-observation-chain-"));
      let store: DurableObservationStore | undefined;
      try {
        let allocated = 0;
        store = new DurableObservationStore({
          path: join(directory, "observation.sqlite"), assertExclusiveHostOwnership: () => {},
          authorizeSourceMutation: () => true, clock: () => new Date(1_700_000_000_000),
          uid: prefix => prefix === "obr" ? "obr_018f4a2b7c3e7d90a1b2c3d4e5f60711" : `obs_000000000000700080000000${(++allocated).toString(16).padStart(8, "0")}`,
        });
        store.registerSource("pri_00000000000070008000000000000001", "a");
        const next = Uint8Array.from(Buffer.from(vector.expectedNextHex!, "hex"));
        const delivered = await deliverNextObservation({ controlRequest: async operation =>
          operation === NativeHostBridgeOperation.OBSERVATION_NEXT ? next : new Uint8Array() }, {
          stopped: () => false, commit: value => { store!.acceptReceipt(value); },
        });
        expect(delivered).toBe(true);
        const projected = projectObservedSessions({
          rows: store.listActiveRows("pri_00000000000070008000000000000001"),
          now: create(TimestampSchema, { seconds: 1_700_000_000n }),
          authenticatedObservationSourceUids: new Set(["obr_018f4a2b7c3e7d90a1b2c3d4e5f60711"]),
          authorized: true, visibleSpaceUids: new Set(),
        }).rows[0]!;
        expect(projected.reportedLaunchClassification).toBe(vector.classification! as ReportedLaunchClassification);
        expect(projected.lastReportedInputReceivedAt !== undefined).toBe(vector.classification === ReportedLaunchClassification.INTERACTIVE_SURFACE);
      } finally { store?.close(); rmSync(directory, { recursive: true, force: true }); }
    }
  });
});
