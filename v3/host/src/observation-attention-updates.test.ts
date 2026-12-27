import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { ObservationEvidenceKind, ObservedSessionSchema } from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import { startObservationAttentionUpdates } from "./observation-attention-updates.ts";

const uid = (prefix: string, n: number) => `${prefix}_000000000000700080000000${n.toString(16).padStart(8, "0")}`;
const row = (receivedSeconds: bigint) => create(ObservedSessionSchema, {
  observedSessionUid: uid("obs", 1), observationSourceUid: uid("obr", 1), providerRef: "claude",
  providerSessionRef: "session", lastEvidenceKind: ObservationEvidenceKind.RESPONSE_STOPPED,
  lastEvidenceReceivedAt: create(TimestampSchema, { seconds: receivedSeconds }),
});

describe("observation attention update lifecycle", () => {
  test("publishes committed reader callbacks and detaches on stop", () => {
    let callback: (() => void) | undefined;
    let detached = false;
    let changed = 0;
    const reader = {
      ownerPrincipalUid: uid("pri", 1),
      readRows: () => [row(1_000n)],
      authenticatedSourceUids: () => new Set([uid("obr", 1)]),
      observeChanges: (listener: () => void) => { callback = listener; return () => { detached = true; }; },
    };
    const stop = startObservationAttentionUpdates(reader, { clock: () => new Date(1_000_000), changed: () => { changed += 1; }, failed: () => { throw new Error("unexpected failure"); } });
    callback!();
    expect(changed).toBe(1);
    stop();
    expect(detached).toBe(true);
    callback!();
    expect(changed).toBe(1);
  });

  test("refreshes when injected clock crosses the freshness interval", async () => {
    let now = 1_000_000;
    let changed = 0;
    const reader = { ownerPrincipalUid: uid("pri", 1), readRows: () => [row(1_000n)], authenticatedSourceUids: () => new Set([uid("obr", 1)]) };
    const stop = startObservationAttentionUpdates(reader, { clock: () => new Date(now), changed: () => { changed += 1; }, failed: () => { throw new Error("unexpected failure"); } });
    try {
      now += 120_000;
      await new Promise((resolve) => setTimeout(resolve, 1_150));
      expect(changed).toBe(1);
      now = 999_000; // Clock rollback makes the receipt future-dated (UNKNOWN).
      await new Promise((resolve) => setTimeout(resolve, 1_150));
      expect(changed).toBe(2);
      await new Promise((resolve) => setTimeout(resolve, 1_150));
      expect(changed).toBe(2); // No repeated invalidation while freshness is unchanged.
    } finally { stop(); }
  });

  test("surfaces callback failure and stops future notifications", () => {
    let callback: (() => void) | undefined;
    let changed = 0;
    let failures = 0;
    const reader = { ownerPrincipalUid: uid("pri", 1), readRows: () => [row(1_000n)], authenticatedSourceUids: () => new Set([uid("obr", 1)]), observeChanges: (listener: () => void) => { callback = listener; return () => {}; } };
    startObservationAttentionUpdates(reader, { clock: () => new Date(1_000_000), changed: () => { changed += 1; throw new Error("publish failed"); }, failed: () => { failures += 1; } });
    callback!();
    callback!();
    expect(changed).toBe(1);
    expect(failures).toBe(1);
  });
});
