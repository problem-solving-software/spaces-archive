import { create, type MessageShape } from "@bufbuild/protobuf";
import { describe, expect, test } from "bun:test";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";

import {
  AttentionSnapshotSchema,
  AttentionProjectionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import { DispatchStatus } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  CapabilityRequestSchema,
  ClientHelloSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { FakeHost } from "./fake-host.ts";

function attentionSnapshot(host: FakeHost): MessageShape<typeof AttentionSnapshotSchema> {
  const welcome = host.acceptClientHello(create(ClientHelloSchema, {
    revision: 1,
    requestedCapabilities: [create(CapabilityRequestSchema, {
      name: "core.attention",
      version: 1,
    })],
  }));
  expect(welcome.$typeName).toBe("spaces.v1.Welcome");
  const [, replay] = host.subscribe(create(SubscribeRequestSchema, {
    streams: [create(StreamSelectorSchema, {
      stream: create(StreamRefSchema, {
        kind: StreamKind.ATTENTION,
        scopeUid: host.serverHello().hostUid,
      }),
      start: { case: "fromNow", value: true },
    })],
  }));
  const snapshot = replay[0]?.event.case === "attention"
    ? replay[0].event.value
    : undefined;
  if (snapshot === undefined) throw new Error("attention snapshot missing");
  return snapshot;
}

describe("public AttentionSnapshot recent-results conformance", () => {
  test("orders terminal results deterministically and reports exact truncation", () => {
    const host = new FakeHost();
    host.seedAttentionRecentResults([
      {
        dispatchUid: "dsp_old",
        status: DispatchStatus.FAILED,
        completedAt: create(TimestampSchema, { seconds: 100n }),
        completedSeq: 99n,
      },
      {
        dispatchUid: "dsp_nanos_high",
        status: DispatchStatus.PARTIAL,
        completedAt: create(TimestampSchema, { seconds: 200n, nanos: 2 }),
        completedSeq: 1n,
      },
      {
        dispatchUid: "dsp_seq_high",
        status: DispatchStatus.COMPLETED,
        completedAt: create(TimestampSchema, { seconds: 200n, nanos: 1 }),
        completedSeq: 9n,
      },
      {
        dispatchUid: "dsp_seq_low",
        status: DispatchStatus.FAILED,
        completedAt: create(TimestampSchema, { seconds: 200n, nanos: 1 }),
        completedSeq: 8n,
      },
      {
        dispatchUid: "dsp_z",
        status: DispatchStatus.PARTIAL,
        completedAt: create(TimestampSchema, { seconds: 200n, nanos: 1 }),
        completedSeq: 7n,
      },
      {
        dispatchUid: "dsp_é",
        status: DispatchStatus.COMPLETED,
        completedAt: create(TimestampSchema, { seconds: 200n, nanos: 1 }),
        completedSeq: 7n,
      },
    ], 5);

    const snapshot = attentionSnapshot(host);
    expect(snapshot.recentResults.map((result) => [
      result.dispatchUid,
      result.completedAt?.seconds,
      result.completedAt?.nanos,
      result.completedSeq,
    ])).toEqual([
      ["dsp_nanos_high", 200n, 2, 1n],
      ["dsp_seq_high", 200n, 1, 9n],
      ["dsp_seq_low", 200n, 1, 8n],
      ["dsp_z", 200n, 1, 7n],
      ["dsp_é", 200n, 1, 7n],
    ]);
    expect(snapshot.recentResults.map((result) => result.status)).toEqual([
      DispatchStatus.PARTIAL,
      DispatchStatus.COMPLETED,
      DispatchStatus.FAILED,
      DispatchStatus.PARTIAL,
      DispatchStatus.COMPLETED,
    ]);
    expect(snapshot.projection).toEqual(create(AttentionProjectionSchema, {
      complete: false,
      omittedRecentResultCount: 1,
    }));
  });

  test("keeps quiet attention empty with zero omission", () => {
    const snapshot = attentionSnapshot(new FakeHost());
    expect(snapshot.recentResults).toEqual([]);
    expect(snapshot.projection).toEqual(create(AttentionProjectionSchema, {
      complete: true,
    }));
  });

  test("isolates seeded timestamps from caller mutation", () => {
    const host = new FakeHost();
    const completedAt = create(TimestampSchema, { seconds: 200n, nanos: 7 });
    host.seedAttentionRecentResults([{
      dispatchUid: "dsp_isolated",
      status: DispatchStatus.COMPLETED,
      completedAt,
      completedSeq: 1n,
    }]);

    completedAt.seconds = 999n;
    completedAt.nanos = 9;

    const result = attentionSnapshot(host).recentResults[0];
    expect(result?.completedAt?.seconds).toBe(200n);
    expect(result?.completedAt?.nanos).toBe(7);
  });

  test("requires negotiated core.attention before accepting the generated subscription", () => {
    const host = new FakeHost();
    const request = create(SubscribeRequestSchema, {
      streams: [create(StreamSelectorSchema, {
        stream: create(StreamRefSchema, {
          kind: StreamKind.ATTENTION,
          scopeUid: host.serverHello().hostUid,
        }),
        start: { case: "fromEarliest", value: true },
      })],
    });

    const [beforeNegotiation] = host.subscribe(request);
    expect(beforeNegotiation.streams[0]?.accepted).toBe(false);
    expect(beforeNegotiation.streams[0]?.error?.code).toBe(ErrorCode.PERMISSION_DENIED);

    const welcome = host.acceptClientHello(create(ClientHelloSchema, {
      revision: 1,
      requestedCapabilities: [create(CapabilityRequestSchema, {
        name: "core.attention",
        version: 1,
      })],
    }));
    expect(welcome.$typeName).toBe("spaces.v1.Welcome");
    if (welcome.$typeName !== "spaces.v1.Welcome") throw new Error("handshake failed");
    expect(welcome.grantedCapabilities.map((capability) => `${capability.name}/${capability.version}`))
      .toContain("core.attention/1");

    const [afterNegotiation, replay] = host.subscribe(request);
    expect(afterNegotiation.streams[0]?.accepted).toBe(true);
    expect(replay[0]?.event.case).toBe("attention");
  });
});
