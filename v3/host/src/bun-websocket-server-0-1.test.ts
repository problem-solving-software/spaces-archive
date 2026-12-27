import { describe, expect, test } from "bun:test";
import {
  create,
} from "@bufbuild/protobuf";
import {
  anyPack,
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  AnnotationKind,
  ContentPartSchema,
  TextPartSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateDispatchRequestSchema,
  CreateDispatchResponseSchema,
  RegenerateTurnRequestSchema,
  RegenerateTurnResponseSchema,
  SetAnnotationRequestSchema,
  SetAnnotationResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  CreateSpaceRequestSchema,
  CreateSpaceResponseSchema,
  DeleteSpaceRequestSchema,
  DeleteSpaceResponseSchema,
  UpdateSpaceRequestSchema,
  UpdateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  RequestSchema,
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
import {
  serveSpacesWebSocket,
} from "./bun-websocket-server.ts";
import {
  createTransportTestFixture,
  signedTransportClientHello,
  transportTestTimestamp,
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  FrameInbox,
  closed,
  encodeInbound,
  opened,
  websocketUrl,
} from "./bun-websocket-server-helpers.ts";

describe("serveSpacesWebSocket", () => {
test("hands off a typed CreateDispatch response before its live durable event", async () => {
    const fixture = createTransportTestFixture();
    let nextFrame = 2_500;
    const server = serveSpacesWebSocket({
      router: fixture.router,
      frameUid: () => transportTestUid("frm", nextFrame++),
      port: 0,
      reconciliationIntervalMilliseconds: 60_000,
    });
    try {
      const socket = new WebSocket(websocketUrl(server), "spaces.v1");
      const inbox = new FrameInbox(socket);
      await opened(socket);
      const hello = await inbox.next();
      if (hello.kind.case !== "serverHello") throw new Error("ServerHello was not first");
      socket.send(encodeInbound(20, {
        case: "clientHello",
        value: signedTransportClientHello(hello.kind.value, fixture.privateKey),
      }));
      expect((await inbox.next()).kind.case).toBe("welcome");

      socket.send(encodeInbound(21, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 21),
          method: "spaces.v1.SpaceService.CreateSpace",
          payload: anyPack(CreateSpaceRequestSchema, create(CreateSpaceRequestSchema, {
            name: "Live Dispatch Space",
            idempotencyKey: "live-dispatch-space",
          })),
        }),
      }));
      const createdFrame = await inbox.next();
      if (
        createdFrame.kind.case !== "response" ||
        createdFrame.kind.value.result.case !== "payload"
      ) throw new Error("CreateSpace did not return a payload");
      const space = anyUnpack(
        createdFrame.kind.value.result.value,
        CreateSpaceResponseSchema,
      )!.space!;
      const agent = create(ParticipantSchema, {
        participantUid: transportTestUid("prt", 220),
        kind: ParticipantKind.HOSTED_AGENT,
        displayName: "Deterministic Debug Agent",
        agentUid: transportTestUid("agt", 220),
        principalUid: transportTestUid("pri", 220),
        createdAt: transportTestTimestamp(1n),
      });
      fixture.repository.admitParticipant(space.spaceUid, agent);

      socket.send(encodeInbound(22, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 22),
          method: "spaces.v1.StreamControlService.Subscribe",
          payload: anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
            streams: [create(StreamSelectorSchema, {
              stream: create(StreamRefSchema, {
                scopeUid: space.spaceUid,
                kind: StreamKind.SPACE_LEDGER,
              }),
              start: { case: "fromNow", value: true },
            })],
          })),
        }),
      }));
      const subscribed = await inbox.next();
      if (
        subscribed.kind.case !== "response" ||
        subscribed.kind.value.result.case !== "payload"
      ) throw new Error("Subscribe did not return a payload");
      expect(anyUnpack(
        subscribed.kind.value.result.value,
        SubscribeResponseSchema,
      )?.streams[0]?.accepted).toBe(true);

      const dispatchRequestUid = transportTestUid("req", 23);
      socket.send(encodeInbound(23, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: dispatchRequestUid,
          method: "spaces.v1.ConversationService.CreateDispatch",
          payload: anyPack(CreateDispatchRequestSchema, create(CreateDispatchRequestSchema, {
            spaceUid: space.spaceUid,
            threadUid: space.defaultThreadUid,
            parts: [create(ContentPartSchema, {
              part: {
                case: "text",
                value: create(TextPartSchema, { text: "black-box input" }),
              },
            })],
            targetParticipantUids: [agent.participantUid],
            idempotencyKey: "black-box-dispatch",
          })),
        }),
      }));
      const response = await inbox.next();
      expect(response.kind.case).toBe("response");
      if (response.kind.case !== "response" || response.kind.value.result.case !== "payload") {
        throw new Error("CreateDispatch did not return a payload");
      }
      expect(response.kind.value.requestUid).toBe(dispatchRequestUid);
      const dispatch = anyUnpack(
        response.kind.value.result.value,
        CreateDispatchResponseSchema,
      )!.dispatch!;
      const live = await inbox.next();
      expect(live.kind.case).toBe("streamEvent");
      if (
        live.kind.case !== "streamEvent" ||
        live.kind.value.event.case !== "ledger" ||
        live.kind.value.event.value.event.case !== "dispatchCreated"
      ) throw new Error("DispatchCreated was not delivered live");
      expect(live.kind.value.event.value.event.value.dispatch?.dispatchUid)
        .toBe(dispatch.dispatchUid);
      expect(live.kind.value.participantUid).toBe(transportTestUid("prt", 2));

      const closePromise = closed(socket);
      socket.close(1000, "test complete");
      await closePromise;
    } finally {
      await server.stop(true);
      fixture.cleanup();
    }
  });

test("hands off regeneration and annotation responses before their durable events", async () => {
    const fixture = createTransportTestFixture();
    let nextFrame = 2_500;
    const server = serveSpacesWebSocket({
      router: fixture.router,
      frameUid: () => transportTestUid("frm", nextFrame++),
      port: 0,
      reconciliationIntervalMilliseconds: 60_000,
    });
    try {
      const socket = new WebSocket(websocketUrl(server), "spaces.v1");
      const inbox = new FrameInbox(socket);
      await opened(socket);
      const hello = await inbox.next();
      if (hello.kind.case !== "serverHello") throw new Error("ServerHello was not first");
      socket.send(encodeInbound(50, {
        case: "clientHello",
        value: signedTransportClientHello(hello.kind.value, fixture.privateKey),
      }));
      expect((await inbox.next()).kind.case).toBe("welcome");

      socket.send(encodeInbound(51, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 51),
          method: "spaces.v1.SpaceService.CreateSpace",
          payload: anyPack(CreateSpaceRequestSchema, create(CreateSpaceRequestSchema, {
            name: "Mutation ordering",
            idempotencyKey: "mutation-ordering-space",
          })),
        }),
      }));
      const created = await inbox.next();
      if (created.kind.case !== "response" || created.kind.value.result.case !== "payload") {
        throw new Error("CreateSpace did not return a payload");
      }
      const space = anyUnpack(
        created.kind.value.result.value,
        CreateSpaceResponseSchema,
      )!.space!;
      socket.send(encodeInbound(52, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 52),
          method: "spaces.v1.StreamControlService.Subscribe",
          payload: anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
            streams: [create(StreamSelectorSchema, {
              stream: create(StreamRefSchema, {
                kind: StreamKind.SPACE_LEDGER,
                scopeUid: space.spaceUid,
              }),
              start: { case: "fromNow", value: true },
            })],
          })),
        }),
      }));
      expect((await inbox.next()).kind.case).toBe("response");

      socket.send(encodeInbound(53, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 53),
          method: "spaces.v1.ConversationService.CreateDispatch",
          payload: anyPack(CreateDispatchRequestSchema, create(CreateDispatchRequestSchema, {
            spaceUid: space.spaceUid,
            threadUid: space.defaultThreadUid,
            parts: [create(ContentPartSchema, {
              part: {
                case: "text",
                value: create(TextPartSchema, { text: "regenerate me" }),
              },
            })],
            idempotencyKey: "mutation-ordering-note",
          })),
        }),
      }));
      const noteResponse = await inbox.next();
      if (
        noteResponse.kind.case !== "response" ||
        noteResponse.kind.value.result.case !== "payload"
      ) throw new Error("CreateDispatch did not return a payload");
      const note = anyUnpack(
        noteResponse.kind.value.result.value,
        CreateDispatchResponseSchema,
      )!.dispatch!;
      const noteEvent = await inbox.next();
      expect(noteEvent.kind.case).toBe("streamEvent");
      if (noteEvent.kind.case !== "streamEvent") {
        throw new Error("CreateDispatch event was not delivered");
      }

      socket.send(encodeInbound(54, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 54),
          method: "spaces.v1.ConversationService.RegenerateTurn",
          payload: anyPack(RegenerateTurnRequestSchema, create(RegenerateTurnRequestSchema, {
            replyToTurnUid: note.inputTurnUid,
            idempotencyKey: "mutation-ordering-regenerate",
          })),
        }),
      }));
      const regenerateResponse = await inbox.next();
      if (
        regenerateResponse.kind.case !== "response" ||
        regenerateResponse.kind.value.result.case !== "payload"
      ) throw new Error("RegenerateTurn did not return a payload");
      const regenerated = anyUnpack(
        regenerateResponse.kind.value.result.value,
        RegenerateTurnResponseSchema,
      )!.dispatch!;
      expect(regenerated.inputTurnUid).toBe(note.inputTurnUid);
      const regeneratedEvent = await inbox.next();
      if (
        regeneratedEvent.kind.case !== "streamEvent" ||
        regeneratedEvent.kind.value.event.case !== "ledger"
      ) throw new Error("RegenerateTurn event was not delivered");
      const regeneratedLedgerEvent = regeneratedEvent.kind.value.event.value.event;
      expect(regeneratedLedgerEvent.case).toBe("dispatchCreated");
      expect(
        regeneratedLedgerEvent.case === "dispatchCreated"
          ? regeneratedLedgerEvent.value.dispatch
          : undefined,
      ).toEqual(regenerated);
      expect(
        regeneratedLedgerEvent.case === "dispatchCreated"
          ? regeneratedLedgerEvent.value.inputTurn?.turnUid
          : undefined,
      ).toBe(note.inputTurnUid);
      expect(regeneratedEvent.kind.value.participantUid)
        .toBe(transportTestUid("prt", 2));
      expect(regeneratedEvent.kind.value.seq).toBe(noteEvent.kind.value.seq + 1n);

      socket.send(encodeInbound(55, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 55),
          method: "spaces.v1.ConversationService.SetAnnotation",
          payload: anyPack(SetAnnotationRequestSchema, create(SetAnnotationRequestSchema, {
            turnUid: note.inputTurnUid,
            kind: AnnotationKind.PIN,
            active: true,
          })),
        }),
      }));
      const annotationResponse = await inbox.next();
      if (
        annotationResponse.kind.case !== "response" ||
        annotationResponse.kind.value.result.case !== "payload"
      ) throw new Error("SetAnnotation did not return a payload");
      const annotations = anyUnpack(
        annotationResponse.kind.value.result.value,
        SetAnnotationResponseSchema,
      )!.annotations;
      expect(annotations).toHaveLength(1);
      const annotationEvent = await inbox.next();
      if (
        annotationEvent.kind.case !== "streamEvent" ||
        annotationEvent.kind.value.event.case !== "ledger"
      ) throw new Error("SetAnnotation event was not delivered");
      const annotationLedgerEvent = annotationEvent.kind.value.event.value.event;
      expect(annotationLedgerEvent.case).toBe("annotationChanged");
      expect(
        annotationLedgerEvent.case === "annotationChanged"
          ? annotationLedgerEvent.value.annotation
          : undefined,
      ).toEqual(annotations[0]);
      expect(
        annotationLedgerEvent.case === "annotationChanged"
          ? annotationLedgerEvent.value.active
          : undefined,
      ).toBe(true);
      expect(annotationEvent.kind.value.participantUid)
        .toBe(transportTestUid("prt", 2));
      expect(annotationEvent.kind.value.seq).toBe(regeneratedEvent.kind.value.seq + 1n);

      const closePromise = closed(socket);
      socket.close(1000, "test complete");
      await closePromise;
    } finally {
      await server.stop(true);
      fixture.cleanup();
    }
  });

test("hands off terminal streams and retires them before deletion reconciliation", async () => {
    const fixture = createTransportTestFixture();
    let nextFrame = 2_750;
    const server = serveSpacesWebSocket({
      router: fixture.router,
      frameUid: () => transportTestUid("frm", nextFrame++),
      port: 0,
      reconciliationIntervalMilliseconds: 10,
    });
    try {
      const socket = new WebSocket(websocketUrl(server), "spaces.v1");
      const inbox = new FrameInbox(socket);
      await opened(socket);
      const hello = await inbox.next();
      if (hello.kind.case !== "serverHello") throw new Error("ServerHello was not first");
      socket.send(encodeInbound(40, {
        case: "clientHello",
        value: signedTransportClientHello(hello.kind.value, fixture.privateKey),
      }));
      expect((await inbox.next()).kind.case).toBe("welcome");

      const createRequestUid = transportTestUid("req", 41);
      socket.send(encodeInbound(41, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: createRequestUid,
          method: "spaces.v1.SpaceService.CreateSpace",
          payload: anyPack(CreateSpaceRequestSchema, create(CreateSpaceRequestSchema, {
            name: "Archive ordering",
            idempotencyKey: "archive-ordering-space",
          })),
        }),
      }));
      const createResponse = await inbox.next();
      if (
        createResponse.kind.case !== "response" ||
        createResponse.kind.value.result.case !== "payload"
      ) throw new Error("CreateSpace did not return a payload");
      const space = anyUnpack(
        createResponse.kind.value.result.value,
        CreateSpaceResponseSchema,
      )!.space!;

      socket.send(encodeInbound(42, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 42),
          method: "spaces.v1.StreamControlService.Subscribe",
          payload: anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
            streams: [create(StreamSelectorSchema, {
              stream: create(StreamRefSchema, {
                kind: StreamKind.SPACE_LEDGER,
                scopeUid: space.spaceUid,
              }),
              start: { case: "fromNow", value: true },
            })],
          })),
        }),
      }));
      const subscribed = await inbox.next();
      expect(subscribed.kind.case).toBe("response");

      const archiveRequestUid = transportTestUid("req", 43);
      socket.send(encodeInbound(43, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: archiveRequestUid,
          method: "spaces.v1.SpaceService.UpdateSpace",
          payload: anyPack(UpdateSpaceRequestSchema, create(UpdateSpaceRequestSchema, {
            spaceUid: space.spaceUid,
            status: SpaceStatus.ARCHIVED,
          })),
        }),
      }));
      const response = await inbox.next();
      expect(response.kind.case).toBe("response");
      if (response.kind.case !== "response" || response.kind.value.result.case !== "payload") {
        throw new Error("UpdateSpace did not return a payload");
      }
      expect(response.kind.value.requestUid).toBe(archiveRequestUid);
      expect(anyUnpack(
        response.kind.value.result.value,
        UpdateSpaceResponseSchema,
      )?.space?.status).toBe(SpaceStatus.ARCHIVED);
      const end = await inbox.next();
      expect(end.kind.case).toBe("streamEvent");
      if (end.kind.case !== "streamEvent" || end.kind.value.event.case !== "end") {
        throw new Error("archive StreamEnd was not delivered live");
      }
      expect(end.kind.value.event.value.reason).toBe("space_archived");
      expect(end.kind.value.participantUid).toBe(transportTestUid("prt", 2));

      socket.send(encodeInbound(44, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 44),
          method: "spaces.v1.StreamControlService.Subscribe",
          payload: anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
            streams: [create(StreamSelectorSchema, {
              stream: create(StreamRefSchema, {
                kind: StreamKind.SPACE_LEDGER,
                scopeUid: space.spaceUid,
              }),
              start: { case: "fromEarliest", value: true },
            })],
          })),
        }),
      }));
      expect((await inbox.next()).kind.case).toBe("response");
      const retained = await inbox.next();
      expect(retained.kind.case).toBe("streamEvent");
      if (retained.kind.case !== "streamEvent") throw new Error("missing retained event");
      expect(retained.kind.value.seq).toBe(1n);
      const replayedEnd = await inbox.next();
      if (replayedEnd.kind.case !== "streamEvent") throw new Error("missing replayed end");
      expect(replayedEnd.kind.value.seq).toBe(2n);
      expect(replayedEnd.kind.value.event.case).toBe("end");

      socket.send(encodeInbound(45, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 45),
          method: "spaces.v1.SpaceService.DeleteSpace",
          payload: anyPack(DeleteSpaceRequestSchema, create(DeleteSpaceRequestSchema, {
            spaceUid: space.spaceUid,
            idempotencyKey: "archive-ordering-delete",
          })),
        }),
      }));
      const deleted = await inbox.next();
      if (deleted.kind.case !== "response" || deleted.kind.value.result.case !== "payload") {
        throw new Error("DeleteSpace did not return a payload");
      }
      expect(anyUnpack(
        deleted.kind.value.result.value,
        DeleteSpaceResponseSchema,
      )?.spaceUid).toBe(space.spaceUid);
      socket.send(encodeInbound(46, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 46),
          method: "spaces.v1.SpaceService.CreateSpace",
          payload: anyPack(CreateSpaceRequestSchema, create(CreateSpaceRequestSchema, {
            name: "Pipelined archive",
            idempotencyKey: "pipelined-archive-space",
          })),
        }),
      }));
      const secondCreate = await inbox.next();
      expect(socket.readyState).toBe(WebSocket.OPEN);
      if (
        secondCreate.kind.case !== "response" ||
        secondCreate.kind.value.result.case !== "payload"
      ) throw new Error("second CreateSpace did not return a payload");
      const secondSpace = anyUnpack(
        secondCreate.kind.value.result.value,
        CreateSpaceResponseSchema,
      )!.space!;
      socket.send(encodeInbound(47, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 47),
          method: "spaces.v1.StreamControlService.Subscribe",
          payload: anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
            streams: [create(StreamSelectorSchema, {
              stream: create(StreamRefSchema, {
                kind: StreamKind.SPACE_LEDGER,
                scopeUid: secondSpace.spaceUid,
              }),
              start: { case: "fromNow", value: true },
            })],
          })),
        }),
      }));
      expect((await inbox.next()).kind.case).toBe("response");

      socket.send(encodeInbound(48, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 48),
          method: "spaces.v1.SpaceService.UpdateSpace",
          payload: anyPack(UpdateSpaceRequestSchema, create(UpdateSpaceRequestSchema, {
            spaceUid: secondSpace.spaceUid,
            status: SpaceStatus.ARCHIVED,
          })),
        }),
      }));
      socket.send(encodeInbound(49, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 49),
          method: "spaces.v1.SpaceService.DeleteSpace",
          payload: anyPack(DeleteSpaceRequestSchema, create(DeleteSpaceRequestSchema, {
            spaceUid: secondSpace.spaceUid,
            idempotencyKey: "pipelined-archive-delete",
          })),
        }),
      }));
      const pipelinedArchive = await inbox.next();
      const pipelinedDelete = await inbox.next();
      expect(pipelinedArchive.kind.case).toBe("response");
      expect(pipelinedDelete.kind.case).toBe("response");
      const pipelinedEnd = await inbox.next();
      if (pipelinedEnd.kind.case !== "streamEvent") {
        throw new Error("pipelined deletion stranded the terminal event");
      }
      expect(pipelinedEnd.kind.value.event.case).toBe("end");
      expect(pipelinedEnd.kind.value.event.case === "end"
        ? pipelinedEnd.kind.value.event.value.reason
        : undefined).toBe("space_archived");
      const closePromise = closed(socket);
      socket.close(1000, "test complete");
      await closePromise;
    } finally {
      await server.stop(true);
      fixture.cleanup();
    }
  });
});
