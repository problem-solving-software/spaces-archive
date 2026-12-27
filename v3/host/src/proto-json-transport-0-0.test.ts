import { describe, expect, test } from "bun:test";
import {
  clone,
  create,
  fromJsonString,
} from "@bufbuild/protobuf";
import {
  anyPack,
  anyUnpack,
  DurationSchema,
} from "@bufbuild/protobuf/wkt";
import {
  ContentPartSchema,
  DispatchStatus,
  SpaceLedgerEventSchema,
  TextPartSchema,
  ThreadSchema,
  ThreadUpdatedSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CancelTurnRequestSchema,
  CancelTurnResponseSchema,
  CreateDispatchRequestSchema,
  CreateDispatchResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  FrameSchema,
} from "../../sdk/ts/src/gen/spaces/v1/frame_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  RequestSchema,
  ResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  StreamRefSchema,
  StreamSelectorSchema,
  SubscribeRequestSchema,
  SubscribeResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import type {
  RequestDispatcher,
} from "./proto-json-transport.ts";
import {
  offeredSpacesV1Subprotocol,
  ProtoJsonHostSession,
  spacesV1UpgradeRequiredResponse,
} from "./proto-json-transport.ts";
import {
  createTransportTestFixture,
  signedTransportClientHello,
  TRANSPORT_TEST_DATE,
  transportTestTimestamp,
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  DurableHostRouter,
} from "./host-router.ts";
import {
  HostWorkerExecutionCoordinator,
} from "./host-worker-execution-coordinator.ts";
import {
  HostWorkerTurnCancellationController,
} from "./host-worker-turn-cancellation.ts";
import {
  ManualTimers,
  MemorySocket,
  attentionEnvelope,
  authenticate,
  authenticateSnapshotHarness,
  createSpaceRequest,
  encodeFrame,
  flushTasks,
  frameUid,
  inboundFrame,
  registry,
  requestUid,
  sessionHarness,
  snapshotSessionHarness,
  subscribeSnapshotHarness,
} from "./proto-json-transport-helpers.ts";

describe("ProtoJsonHostSession framing and lifecycle", () => {
test("selects only the exact spaces.v1 token and emits an explicit 426", async () => {
    expect(offeredSpacesV1Subprotocol("other, spaces.v1")).toBe(true);
    expect(offeredSpacesV1Subprotocol("Spaces.v1")).toBe(false);
    expect(offeredSpacesV1Subprotocol(null)).toBe(false);
    const response = spacesV1UpgradeRequiredResponse();
    expect(response.status).toBe(426);
    expect(await response.text()).toContain("spaces.v1");
  });

test("sends ServerHello first, permits negotiating Ping, and authenticates", () => {
    const harness = sessionHarness();
    try {
      expect(harness.socket.frames().map((frame) => frame.kind.case)).toEqual(["serverHello"]);
      harness.session.receiveText(inboundFrame(1, {
        case: "ping",
        value: { $typeName: "spaces.v1.Ping", nonce: 123n },
      }));
      expect(harness.socket.frames().at(-1)?.kind.case).toBe("pong");
      authenticate(harness, 2);
      expect(harness.session.state).toBe("ready");
    } finally {
      harness.cleanup();
    }
  });

test("sends an authentication Error before closing an expired handshake", () => {
    const timers = new ManualTimers();
    const harness = sessionHarness({}, undefined, timers);
    try {
      timers.fireTimeout();
      const terminal = harness.socket.frames().at(-1);
      expect(terminal?.kind.case).toBe("error");
      expect(terminal?.kind.case === "error" ? terminal.kind.value.code : undefined)
        .toBe(ErrorCode.UNAUTHENTICATED);
      expect(harness.socket.closes.at(-1)?.code).toBe(4001);
    } finally {
      harness.cleanup();
    }
  });

test("rejects duplicate keys, unknown fields, trailing JSON, binary, and reused frame ids", () => {
    for (const malformed of [
      `{"frameUid":"${frameUid(1)}","frameUid":"${frameUid(2)}"}`,
      `{"frameUid":"${frameUid(1)}","unknown":true}`,
      `{"frameUid":"${frameUid(1)}"}{}`,
    ]) {
      const harness = sessionHarness();
      try {
        harness.session.receiveText(malformed);
        expect(harness.socket.frames().at(-1)?.kind.case).toBe("error");
        expect(harness.socket.closes.at(-1)?.code).toBe(4000);
      } finally {
        harness.cleanup();
      }
    }

    const binary = sessionHarness();
    try {
      binary.session.receiveBinary(new Uint8Array([1]));
      expect(binary.socket.closes.at(-1)?.code).toBe(4000);
    } finally {
      binary.cleanup();
    }

    const reused = sessionHarness();
    try {
      const ping = inboundFrame(7, {
        case: "ping",
        value: { $typeName: "spaces.v1.Ping", nonce: 0n },
      });
      reused.session.receiveText(ping);
      reused.session.receiveText(ping);
      expect(reused.socket.closes.at(-1)?.code).toBe(4000);
    } finally {
      reused.cleanup();
    }
  });

test("measures the UTF-8 wire bytes before parsing", () => {
    const harness = sessionHarness();
    try {
      harness.session.receiveText(`{"frameUid":"${frameUid(1)}","padding":"${"💥".repeat(300_000)}"}`);
      expect(harness.socket.frames().at(-1)?.kind.case).toBe("error");
      expect(harness.socket.closes.at(-1)?.code).toBe(4000);
    } finally {
      harness.cleanup();
    }
  });

test("closes before emitting an oversized response or releasing its barrier", async () => {
    let afterResponse = false;
    const dispatch: RequestDispatcher = (_connection, request) => ({
      response: create(ResponseSchema, {
        requestUid: request.requestUid,
        result: {
          case: "error",
          value: create(ErrorSchema, {
            code: ErrorCode.INTERNAL,
            message: "🙂".repeat(300_000),
          }),
        },
      }),
      events: [],
      afterResponse: () => {
        afterResponse = true;
      },
    });
    const harness = sessionHarness({}, dispatch);
    try {
      authenticate(harness);
      harness.session.receiveText(createSpaceRequest(2, 2));
      await flushTasks();
      expect(harness.socket.frames().some((frame) =>
        frame.kind.case === "response" &&
        frame.kind.value.requestUid === requestUid(2)
      )).toBe(false);
      expect(harness.socket.closes.at(-1)).toEqual({
        code: 4000,
        reason: "outbound frame exceeds max_frame_bytes",
      });
      expect(afterResponse).toBe(false);
    } finally {
      harness.cleanup();
    }
  });

test("returns one deadline response and suppresses a late dispatcher completion", async () => {
    let resolveDispatch: ((value: Awaited<ReturnType<RequestDispatcher>>) => void) | undefined;
    const dispatch: RequestDispatcher = () => new Promise((resolve) => {
      resolveDispatch = resolve;
    });
    const harness = sessionHarness({}, dispatch);
    try {
      authenticate(harness);
      const request = fromJsonString(FrameSchema, createSpaceRequest(2, 2), { registry });
      if (request.kind.case !== "request") throw new Error("missing request");
      request.kind.value.deadline = create(DurationSchema, { nanos: 1_000_000 });
      harness.session.receiveText(encodeFrame(request));
      await Bun.sleep(5);
      const deadlineResponses = harness.socket.frames().filter((frame) =>
        frame.kind.case === "response" &&
        frame.kind.value.requestUid === requestUid(2) &&
        frame.kind.value.result.case === "error" &&
        frame.kind.value.result.value.code === ErrorCode.DEADLINE_EXCEEDED
      );
      expect(deadlineResponses).toHaveLength(1);
      resolveDispatch?.({
        response: create(ResponseSchema, {
          requestUid: requestUid(2),
          result: {
            case: "error",
            value: create(ErrorSchema, {
              code: ErrorCode.DEADLINE_EXCEEDED,
              message: "late",
            }),
          },
        }),
        events: [],
      });
      await flushTasks();
      expect(harness.socket.frames().filter((frame) =>
        frame.kind.case === "response" && frame.kind.value.requestUid === requestUid(2)
      )).toHaveLength(1);
    } finally {
      harness.cleanup();
    }
  });

test("enforces inflight capacity and request uid uniqueness without blocking dispatch", async () => {
    const dispatch: RequestDispatcher = () => new Promise(() => {});
    const harness = sessionHarness({ maxInflightRequests: 1 }, dispatch);
    try {
      authenticate(harness);
      harness.session.receiveText(createSpaceRequest(2, 2));
      await Promise.resolve();
      harness.session.receiveText(createSpaceRequest(3, 3, "Beta"));
      harness.session.receiveText(createSpaceRequest(4, 3, "Gamma"));
      await flushTasks();
      const errors = harness.socket.frames().filter((frame) => frame.kind.case === "response")
        .map((frame) => frame.kind.case === "response" && frame.kind.value.result.case === "error"
          ? frame.kind.value.result.value.code
          : undefined);
      expect(errors).toContain(ErrorCode.RESOURCE_EXHAUSTED);
      expect(errors).toContain(ErrorCode.INVALID_ARGUMENT);
    } finally {
      harness.cleanup();
    }
  });

test("closes on a second ClientHello and terminates aggregate slow consumers", () => {
    const duplicateHello = sessionHarness();
    try {
      const first = duplicateHello.socket.frames()[0];
      if (first?.kind.case !== "serverHello") throw new Error("missing ServerHello");
      const hello = signedTransportClientHello(first.kind.value, duplicateHello.fixture.privateKey);
      duplicateHello.session.receiveText(inboundFrame(1, { case: "clientHello", value: hello }));
      duplicateHello.session.receiveText(inboundFrame(2, { case: "clientHello", value: hello }));
      expect(duplicateHello.socket.closes.at(-1)?.code).toBe(4000);
    } finally {
      duplicateHello.cleanup();
    }

    const slow = sessionHarness();
    try {
      authenticate(slow);
      slow.socket.bufferedAmount = 33 * 1_048_576;
      slow.session.receiveText(inboundFrame(2, {
        case: "ping",
        value: { $typeName: "spaces.v1.Ping", nonce: 42n },
      }));
      const terminal = slow.socket.frames().at(-1);
      expect(terminal?.kind.case).toBe("error");
      expect(terminal?.kind.case === "error" ? terminal.kind.value.code : undefined)
        .toBe(ErrorCode.SLOW_CONSUMER);
      expect(slow.socket.closes.at(-1)?.code).toBe(4009);
    } finally {
      slow.cleanup();
    }
  });
});

describe("ProtoJsonHostSession snapshot delivery", () => {
test("delivers the current snapshot at the acknowledged last sequence", async () => {
    const harness = snapshotSessionHarness();
    try {
      authenticateSnapshotHarness(harness);
      subscribeSnapshotHarness(harness);
      await flushTasks();

      const ordered = harness.socket.frames().filter((frame) =>
        frame.kind.case === "response" && frame.kind.value.requestUid === requestUid(2) ||
        frame.kind.case === "streamEvent"
      );
      expect(ordered.map((frame) => frame.kind.case)).toEqual([
        "response",
        "streamEvent",
      ]);
      const event = ordered[1];
      expect(event?.kind.case === "streamEvent" ? event.kind.value.seq : 0n).toBe(5n);
      expect(
        event?.kind.case === "streamEvent" && event.kind.value.event.case === "attention"
          ? event.kind.value.event.value.projection?.omittedThreadCount
          : undefined,
      ).toBe(5);
    } finally {
      harness.session.socketClosed();
    }
  });

test("conflates stalled updates to one current snapshot without a gap", async () => {
    const harness = snapshotSessionHarness();
    try {
      authenticateSnapshotHarness(harness);
      subscribeSnapshotHarness(harness);
      await flushTasks();

      harness.socket.nextStatus(-1);
      harness.session.receiveText(inboundFrame(3, {
        case: "ping",
        value: { $typeName: "spaces.v1.Ping", nonce: 99n },
      }));
      expect(harness.connection.emit(attentionEnvelope(harness.connection.stream, 6n, 6)))
        .toBe(true);
      expect(harness.connection.emit(attentionEnvelope(harness.connection.stream, 9n, 9)))
        .toBe(true);
      expect(harness.connection.emit(attentionEnvelope(harness.connection.stream, 12n, 12)))
        .toBe(true);

      expect(harness.socket.frames().filter((frame) => frame.kind.case === "streamEvent")
        .map((frame) => frame.kind.case === "streamEvent" ? frame.kind.value.seq : 0n))
        .toEqual([5n]);

      harness.session.drain();
      await flushTasks();
      const events = harness.socket.frames().filter((frame) => frame.kind.case === "streamEvent");
      expect(events.map((frame) => frame.kind.case === "streamEvent" ? frame.kind.value.seq : 0n))
        .toEqual([5n, 12n]);
      expect(events.every((frame) =>
        frame.kind.case === "streamEvent" && frame.kind.value.event.case === "attention"
      )).toBe(true);
      const current = events.at(-1);
      expect(
        current?.kind.case === "streamEvent" && current.kind.value.event.case === "attention"
          ? current.kind.value.event.value.projection?.omittedThreadCount
          : undefined,
      ).toBe(12);
      expect(harness.socket.closes).toEqual([]);
    } finally {
      harness.session.socketClosed();
    }
  });

test("rejects a snapshot that does not advance the last sent sequence", async () => {
    const harness = snapshotSessionHarness();
    try {
      authenticateSnapshotHarness(harness);
      subscribeSnapshotHarness(harness);
      await flushTasks();
      expect(harness.connection.emit(attentionEnvelope(harness.connection.stream, 8n, 8)))
        .toBe(true);
      expect(harness.connection.emit(attentionEnvelope(harness.connection.stream, 7n, 7)))
        .toBe(false);

      const sequences = harness.socket.frames()
        .filter((frame) => frame.kind.case === "streamEvent")
        .map((frame) => frame.kind.case === "streamEvent" ? frame.kind.value.seq : 0n);
      expect(sequences).toEqual([5n, 8n]);
      const terminal = harness.socket.frames().at(-1);
      expect(terminal?.kind.case).toBe("error");
      expect(harness.socket.closes.at(-1)?.code).toBe(4000);
    } finally {
      harness.session.socketClosed();
    }
  });

test("fails closed when a snapshot capability advertises a queue other than one", async () => {
    const harness = snapshotSessionHarness(2);
    try {
      authenticateSnapshotHarness(harness);
      subscribeSnapshotHarness(harness);
      await flushTasks();
      const terminal = harness.socket.frames().at(-1);
      expect(terminal?.kind.case).toBe("error");
      expect(terminal?.kind.case === "error" ? terminal.kind.value.code : undefined)
        .toBe(ErrorCode.INVALID_ARGUMENT);
      expect(harness.socket.closes.at(-1)?.code).toBe(4000);
    } finally {
      harness.session.socketClosed();
    }
  });
});

describe("ProtoJsonHostSession lossless delivery", () => {
test("sends SubscribeResponse before replay and then delivers live commits", async () => {
    const harness = sessionHarness();
    try {
      authenticate(harness);
      harness.session.receiveText(createSpaceRequest(2, 2));
      await flushTasks();
      const createResponse = harness.socket.frames().find((frame) =>
        frame.kind.case === "response" && frame.kind.value.requestUid === requestUid(2));
      if (createResponse?.kind.case !== "response" || createResponse.kind.value.result.case !== "payload") {
        throw new Error("missing CreateSpace response");
      }
      const created = anyUnpack(createResponse.kind.value.result.value, CreateSpaceResponseSchema);
      const spaceUid = created?.space?.spaceUid;
      const threadUid = created?.space?.defaultThreadUid;
      if (spaceUid === undefined || threadUid === undefined) throw new Error("missing created Space");

      const subscribe = create(SubscribeRequestSchema, {
        streams: [create(StreamSelectorSchema, {
          stream: create(StreamRefSchema, { kind: StreamKind.SPACE_LEDGER, scopeUid: spaceUid }),
          start: { case: "fromEarliest", value: true },
        })],
      });
      harness.session.receiveText(inboundFrame(3, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: requestUid(3),
          method: "spaces.v1.StreamControlService.Subscribe",
          payload: anyPack(SubscribeRequestSchema, subscribe),
        }),
      }));
      await flushTasks();
      const ordered = harness.socket.frames().filter((frame) =>
        frame.kind.case === "response" && frame.kind.value.requestUid === requestUid(3) ||
        frame.kind.case === "streamEvent");
      expect(ordered.map((frame) => frame.kind.case)).toEqual(["response", "streamEvent"]);
      const subscriptionResponse = ordered[0];
      if (subscriptionResponse?.kind.case !== "response" || subscriptionResponse.kind.value.result.case !== "payload") {
        throw new Error("missing SubscribeResponse");
      }
      expect(anyUnpack(subscriptionResponse.kind.value.result.value, SubscribeResponseSchema)?.streams[0]?.accepted)
        .toBe(true);

      const thread = harness.fixture.repository.findThread(threadUid);
      if (thread === undefined) throw new Error("missing default Thread");
      const updated = clone(ThreadSchema, thread);
      updated.title = "Live title";
      updated.updatedAt = transportTestTimestamp(10n);
      harness.fixture.repository.append(spaceUid, {
        event: create(SpaceLedgerEventSchema, {
          event: { case: "threadUpdated", value: create(ThreadUpdatedSchema, { thread: updated }) },
        }),
      });
      await flushTasks();
      const events = harness.socket.frames().filter((frame) => frame.kind.case === "streamEvent");
      expect(events.map((frame) => frame.kind.case === "streamEvent" ? frame.kind.value.seq : 0n))
        .toEqual([1n, 2n]);
    } finally {
      harness.cleanup();
    }
  });

test("orders default-path CancelTurn response before its durable stream event", async () => {
    const fixture = createTransportTestFixture();
    let releaseCancellation!: () => void;
    let cancellationCommitted!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseCancellation = resolve;
    });
    const committed = new Promise<void>((resolve) => {
      cancellationCommitted = resolve;
    });
    const durableCancellation = new HostWorkerTurnCancellationController(
      fixture.repository,
      {} as HostWorkerExecutionCoordinator,
    );
    const router = new DurableHostRouter({
      ...fixture.configuration,
      executionCancellation: {
        cancelTurn: async (turnUid, actorParticipantUid, signal) => {
          await durableCancellation.cancelTurn(turnUid, actorParticipantUid, signal);
          cancellationCommitted();
          await released;
        },
        cancelDispatch: async () => {
          throw new Error("unexpected CancelDispatch");
        },
      },
    });
    const socket = new MemorySocket();
    let outbound = 6_000;
    const session = new ProtoJsonHostSession({
      router,
      origin: "loopback",
      socket,
      frameUid: () => frameUid(outbound++),
      clock: () => TRANSPORT_TEST_DATE,
      reconciliationIntervalMilliseconds: 60_000,
    });
    const harness = { fixture, socket, session };
    try {
      authenticate(harness);
      session.receiveText(createSpaceRequest(2, 2));
      await flushTasks();
      const createFrame = socket.frames().find((frame) =>
        frame.kind.case === "response" &&
        frame.kind.value.requestUid === requestUid(2));
      if (
        createFrame?.kind.case !== "response" ||
        createFrame.kind.value.result.case !== "payload"
      ) throw new Error("missing CreateSpace response");
      const space = anyUnpack(
        createFrame.kind.value.result.value,
        CreateSpaceResponseSchema,
      )!.space!;
      const agent = create(ParticipantSchema, {
        participantUid: transportTestUid("prt", 600),
        kind: ParticipantKind.HOSTED_AGENT,
        displayName: "Cancellation Agent",
        principalUid: transportTestUid("pri", 601),
        agentUid: transportTestUid("agt", 602),
        createdAt: transportTestTimestamp(),
      });
      fixture.repository.admitParticipant(space.spaceUid, agent);
      session.receiveText(inboundFrame(3, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: requestUid(3),
          method: "spaces.v1.ConversationService.CreateDispatch",
          payload: anyPack(CreateDispatchRequestSchema, create(CreateDispatchRequestSchema, {
            spaceUid: space.spaceUid,
            threadUid: space.defaultThreadUid,
            parts: [create(ContentPartSchema, {
              part: {
                case: "text",
                value: create(TextPartSchema, { text: "cancel me" }),
              },
            })],
            targetParticipantUids: [agent.participantUid],
            idempotencyKey: "cancel-response-order",
          })),
        }),
      }));
      await flushTasks();
      const dispatchFrame = socket.frames().find((frame) =>
        frame.kind.case === "response" &&
        frame.kind.value.requestUid === requestUid(3));
      if (
        dispatchFrame?.kind.case !== "response" ||
        dispatchFrame.kind.value.result.case !== "payload"
      ) {
        const result = dispatchFrame?.kind.case === "response"
          ? dispatchFrame.kind.value.result
          : undefined;
        throw new Error(
          result?.case === "error"
            ? `CreateDispatch failed: ${result.value.code} ${result.value.message}`
            : "missing CreateDispatch response",
        );
      }
      const dispatch = anyUnpack(
        dispatchFrame.kind.value.result.value,
        CreateDispatchResponseSchema,
      )!.dispatch!;
      const turnUid = dispatch.targets[0]!.turnUid;
      const stream = create(StreamRefSchema, {
        kind: StreamKind.SPACE_LEDGER,
        scopeUid: space.spaceUid,
      });
      session.receiveText(inboundFrame(4, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: requestUid(4),
          method: "spaces.v1.StreamControlService.Subscribe",
          payload: anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
            streams: [create(StreamSelectorSchema, {
              stream,
              start: { case: "fromNow", value: true },
            })],
          })),
        }),
      }));
      await flushTasks();

      session.receiveText(inboundFrame(5, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: requestUid(5),
          method: "spaces.v1.ConversationService.CancelTurn",
          payload: anyPack(CancelTurnRequestSchema, create(CancelTurnRequestSchema, {
            turnUid,
          })),
        }),
      }));
      await committed;
      await flushTasks();
      expect(fixture.repository.findTurnView(turnUid)?.turn?.status)
        .toBe(TurnStatus.CANCELLED);
      expect(socket.frames().some((frame) =>
        frame.kind.case === "response" &&
        frame.kind.value.requestUid === requestUid(5))).toBe(false);
      expect(socket.frames().some((frame) => frame.kind.case === "streamEvent"))
        .toBe(false);

      releaseCancellation();
      await flushTasks();
      const ordered = socket.frames().filter((frame) =>
        frame.kind.case === "response" &&
          frame.kind.value.requestUid === requestUid(5) ||
        frame.kind.case === "streamEvent");
      expect(ordered.map((frame) => frame.kind.case)).toEqual([
        "response",
        "streamEvent",
      ]);
      const responseFrame = ordered[0];
      if (
        responseFrame?.kind.case !== "response" ||
        responseFrame.kind.value.result.case !== "payload"
      ) throw new Error("missing CancelTurn response");
      expect(anyUnpack(
        responseFrame.kind.value.result.value,
        CancelTurnResponseSchema,
      )?.turn?.status).toBe(TurnStatus.CANCELLED);
      expect(fixture.repository.findDispatch(dispatch.dispatchUid)?.status)
        .toBe(DispatchStatus.FAILED);
    } finally {
      releaseCancellation();
      session.socketClosed();
      fixture.cleanup();
    }
  });
});
