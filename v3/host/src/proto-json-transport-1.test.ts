import { describe, expect, test } from "bun:test";
import {
  join,
} from "node:path";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import {
  anyPack,
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  SpaceLedgerEventSchema,
  ThreadSchema,
  ThreadUpdatedSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  RequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  ProtoJsonHostSession,
} from "./proto-json-transport.ts";
import {
  createTransportTestFixture,
  TRANSPORT_TEST_DATE,
  transportTestTimestamp,
} from "./transport-test-fixture.ts";
import {
  MemorySocket,
  authenticate,
  createSpaceRequest,
  flushTasks,
  frameUid,
  inboundFrame,
  requestUid,
  sessionHarness,
} from "./proto-json-transport-helpers.ts";

describe("ProtoJsonHostSession lossless delivery", () => {
test("reconciles durable commits made by an independent repository instance", async () => {
    const harness = sessionHarness();
    let second: DurableSpaceLedgerRepository | undefined;
    try {
      authenticate(harness);
      harness.session.receiveText(createSpaceRequest(2, 2));
      await flushTasks();
      const result = harness.socket.frames().find((frame) =>
        frame.kind.case === "response" && frame.kind.value.requestUid === requestUid(2));
      if (result?.kind.case !== "response" || result.kind.value.result.case !== "payload") throw new Error("missing result");
      const created = anyUnpack(result.kind.value.result.value, CreateSpaceResponseSchema);
      const spaceUid = created?.space?.spaceUid;
      const threadUid = created?.space?.defaultThreadUid;
      if (spaceUid === undefined || threadUid === undefined) throw new Error("missing Space");
      const stream = create(StreamRefSchema, {
        kind: StreamKind.SPACE_LEDGER,
        scopeUid: spaceUid,
      });
      harness.session.receiveText(inboundFrame(3, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: requestUid(3),
          method: "spaces.v1.StreamControlService.Subscribe",
          payload: anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
            streams: [create(StreamSelectorSchema, { stream })],
          })),
        }),
      }));
      await flushTasks();

      const directory = harness.fixture.directory;
      if (directory === undefined) throw new Error("test fixture has no directory");
      second = new DurableSpaceLedgerRepository(
        join(directory, "host.sqlite3"),
        () => TRANSPORT_TEST_DATE,
      );
      const thread = second.findThread(threadUid);
      if (thread === undefined) throw new Error("missing Thread");
      const updated = clone(ThreadSchema, thread);
      updated.title = "Independent commit";
      updated.updatedAt = transportTestTimestamp(5n);
      second.append(spaceUid, {
        event: create(SpaceLedgerEventSchema, {
          event: { case: "threadUpdated", value: create(ThreadUpdatedSchema, { thread: updated }) },
        }),
      });
      await flushTasks();
      expect(harness.socket.frames().some((frame) => frame.kind.case === "streamEvent"))
        .toBe(false);
      harness.session.reconcile();
      await flushTasks();
      const events = harness.socket.frames().filter((frame) => frame.kind.case === "streamEvent");
      expect(events).toHaveLength(1);
      expect(events[0]?.kind.case === "streamEvent" ? events[0].kind.value.seq : 0n).toBe(2n);
    } finally {
      second?.close();
      harness.cleanup();
    }
  });

test("isolates a slow subscriber while a fast subscriber receives the same live commits", async () => {
    const fixture = createTransportTestFixture({ maxQueueEvents: 1 });
    const fastSocket = new MemorySocket();
    const slowSocket = new MemorySocket();
    let fastFrame = 4_000;
    let slowFrame = 5_000;
    const fast = new ProtoJsonHostSession({
      router: fixture.router,
      origin: "loopback",
      socket: fastSocket,
      frameUid: () => frameUid(fastFrame++),
      clock: () => TRANSPORT_TEST_DATE,
      reconciliationIntervalMilliseconds: 60_000,
    });
    const slow = new ProtoJsonHostSession({
      router: fixture.router,
      origin: "loopback",
      socket: slowSocket,
      frameUid: () => frameUid(slowFrame++),
      clock: () => TRANSPORT_TEST_DATE,
      reconciliationIntervalMilliseconds: 60_000,
    });
    try {
      authenticate({ fixture, session: fast, socket: fastSocket });
      authenticate({ fixture, session: slow, socket: slowSocket });
      fast.receiveText(createSpaceRequest(2, 2));
      await flushTasks();
      const result = fastSocket.frames().find((frame) =>
        frame.kind.case === "response" && frame.kind.value.requestUid === requestUid(2));
      if (result?.kind.case !== "response" || result.kind.value.result.case !== "payload") throw new Error("missing result");
      const created = anyUnpack(result.kind.value.result.value, CreateSpaceResponseSchema);
      const spaceUid = created?.space?.spaceUid;
      const threadUid = created?.space?.defaultThreadUid;
      if (spaceUid === undefined || threadUid === undefined) throw new Error("missing Space");
      const stream = create(StreamRefSchema, {
        kind: StreamKind.SPACE_LEDGER,
        scopeUid: spaceUid,
      });
      const subscribeFrame = (number: number) => inboundFrame(3, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: requestUid(number),
          method: "spaces.v1.StreamControlService.Subscribe",
          payload: anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
            streams: [create(StreamSelectorSchema, { stream })],
          })),
        }),
      });
      fast.receiveText(subscribeFrame(3));
      slow.receiveText(subscribeFrame(4));
      await flushTasks();

      slowSocket.nextStatus(-1);
      slow.receiveText(inboundFrame(4, {
        case: "ping",
        value: { $typeName: "spaces.v1.Ping", nonce: 99n },
      }));
      for (const [offset, title] of [[5n, "First live"], [6n, "Second live"]] as const) {
        const thread = fixture.repository.findThread(threadUid);
        if (thread === undefined) throw new Error("missing Thread");
        const updated = clone(ThreadSchema, thread);
        updated.title = title;
        updated.updatedAt = transportTestTimestamp(offset);
        fixture.repository.append(spaceUid, {
          event: create(SpaceLedgerEventSchema, {
            event: { case: "threadUpdated", value: create(ThreadUpdatedSchema, { thread: updated }) },
          }),
        });
      }
      await flushTasks();
      const fastSequences = fastSocket.frames().filter((frame) => frame.kind.case === "streamEvent")
        .map((frame) => frame.kind.case === "streamEvent" ? frame.kind.value.seq : 0n);
      expect(fastSequences).toEqual([2n, 3n]);
      expect(slowSocket.frames().some((frame) => frame.kind.case === "streamEvent")).toBe(false);
      slow.drain();
      await flushTasks();
      const slowSequences = slowSocket.frames().filter((frame) => frame.kind.case === "streamEvent")
        .map((frame) => frame.kind.case === "streamEvent" ? frame.kind.value.seq : 0n);
      expect(slowSequences).toEqual([2n, 3n]);
    } finally {
      fast.socketClosed();
      slow.socketClosed();
      fixture.cleanup();
    }
  });
});
