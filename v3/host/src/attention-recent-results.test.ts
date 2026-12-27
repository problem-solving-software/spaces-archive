import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { describe, expect, test } from "bun:test";

import {
  collectRecentResults,
} from "./attention-recent-results.ts";
import {
  DispatchSchema,
  DispatchStatus,
  DispatchStatusChangedSchema,
  ReadCursorSchema,
  SpaceLedgerEventSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { EventEnvelopeSchema } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

const at = (seconds: bigint, nanos = 0) => create(TimestampSchema, { seconds, nanos });

function terminalEnvelope(
  seq: bigint,
  seconds: bigint,
  dispatchUid: string,
  status: DispatchStatus,
  nanos = 0,
) {
  return create(EventEnvelopeSchema, {
    seq,
    emittedAt: at(seconds, nanos),
    event: {
      case: "ledger",
      value: create(SpaceLedgerEventSchema, {
        event: {
          case: "dispatchStatusChanged",
          value: create(DispatchStatusChangedSchema, { dispatchUid, status }),
        },
      }),
    },
  });
}

function dispatch(dispatchUid: string, threadUid = "thr_a") {
  return create(DispatchSchema, {
    dispatchUid,
    spaceUid: "spc_a",
    threadUid,
    completedAt: at(1n),
  });
}

describe("attention recent results", () => {
  test("sources all terminal status facts from envelope time and ignores nonterminal facts", () => {
    const dispatches = new Map([
      ["dsp_completed", dispatch("dsp_completed")],
      ["dsp_partial", dispatch("dsp_partial")],
      ["dsp_failed", dispatch("dsp_failed")],
      ["dsp_running", dispatch("dsp_running")],
    ]);
    const result = collectRecentResults(
      [
        terminalEnvelope(1n, 900n, "dsp_completed", DispatchStatus.COMPLETED),
        terminalEnvelope(2n, 901n, "dsp_partial", DispatchStatus.PARTIAL),
        terminalEnvelope(3n, 902n, "dsp_failed", DispatchStatus.FAILED),
        terminalEnvelope(4n, 903n, "dsp_running", DispatchStatus.RUNNING),
      ],
      dispatches,
      new Map(),
      at(1_000n),
      10,
    );

    expect(result.results.map((item) => [item.dispatchUid, item.status])).toEqual([
      ["dsp_failed", DispatchStatus.FAILED],
      ["dsp_partial", DispatchStatus.PARTIAL],
      ["dsp_completed", DispatchStatus.COMPLETED],
    ]);
    expect(result.results[0]?.completedAt?.seconds).toBe(902n);
    expect(result.results[0]?.completedSeq).toBe(3n);
  });

  test("enforces the ten-minute window and subscriber thread cursor suppression", () => {
    const result = collectRecentResults(
      [
        terminalEnvelope(1n, 399n, "dsp_expired", DispatchStatus.FAILED),
        terminalEnvelope(2n, 400n, "dsp_visible", DispatchStatus.FAILED),
        terminalEnvelope(3n, 401n, "dsp_seen", DispatchStatus.COMPLETED),
      ],
      new Map([
        ["dsp_expired", dispatch("dsp_expired")],
        ["dsp_visible", dispatch("dsp_visible")],
        ["dsp_seen", dispatch("dsp_seen")],
      ]),
      new Map([
        ["thr_a", create(ReadCursorSchema, { threadUid: "thr_a", seenSeq: 2n })],
      ]),
      at(1_000n),
      10,
    );

    expect(result.results.map((item) => item.dispatchUid)).toEqual(["dsp_seen"]);
  });

  test("uses nanosecond precision at the strict ten-minute boundary", () => {
    const result = collectRecentResults(
      [
        terminalEnvelope(1n, 400n, "dsp_before", DispatchStatus.FAILED, 499),
        terminalEnvelope(2n, 400n, "dsp_exact", DispatchStatus.FAILED, 500),
        terminalEnvelope(3n, 400n, "dsp_after", DispatchStatus.FAILED, 501),
      ],
      new Map([
        ["dsp_before", dispatch("dsp_before")],
        ["dsp_exact", dispatch("dsp_exact")],
        ["dsp_after", dispatch("dsp_after")],
      ]),
      new Map(),
      at(1_000n, 500),
      10,
    );

    expect(result.results.map((item) => item.dispatchUid)).toEqual([
      "dsp_after",
      "dsp_exact",
    ]);
  });

  test("sorts before applying the cap and reports omitted rows", () => {
    const dispatches = new Map([
      ["dsp_b", dispatch("dsp_b")],
      ["dsp_a", dispatch("dsp_a")],
      ["dsp_old", dispatch("dsp_old")],
    ]);
    const result = collectRecentResults(
      [
        terminalEnvelope(2n, 900n, "dsp_b", DispatchStatus.FAILED),
        terminalEnvelope(1n, 900n, "dsp_a", DispatchStatus.FAILED),
        terminalEnvelope(3n, 899n, "dsp_old", DispatchStatus.COMPLETED),
      ],
      dispatches,
      new Map(),
      at(1_000n),
      2,
    );

    expect(result.results.map((item) => item.dispatchUid)).toEqual(["dsp_b", "dsp_a"]);
    expect(result.omittedCount).toBe(1);
  });

  test("coalesces duplicate terminal facts to the newest result", () => {
    const result = collectRecentResults(
      [
        terminalEnvelope(1n, 900n, "dsp_duplicate", DispatchStatus.COMPLETED),
        terminalEnvelope(2n, 901n, "dsp_duplicate", DispatchStatus.FAILED),
        terminalEnvelope(3n, 899n, "dsp_other", DispatchStatus.PARTIAL),
      ],
      new Map([
        ["dsp_duplicate", dispatch("dsp_duplicate")],
        ["dsp_other", dispatch("dsp_other")],
      ]),
      new Map(),
      at(1_000n),
      1,
    );

    expect(result.results.map((item) => [item.dispatchUid, item.status])).toEqual([
      ["dsp_duplicate", DispatchStatus.FAILED],
    ]);
    expect(result.results[0]?.completedSeq).toBe(2n);
    expect(result.omittedCount).toBe(1);
  });
});
