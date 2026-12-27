import { describe, expect, test } from "bun:test";
import {
  create,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  GrantLevel as GrantLevelValue,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateThreadResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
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
  DurableHostRouter,
} from "./host-router.ts";
import {
  authenticateWithClient,
  createDispatchRequest,
  createSpaceRequest,
  createThreadRequest,
  ed25519KeyPair,
  fixture,
  request,
  setReadCursorRequest,
  successPayload,
  timestamp,
  uid,
} from "./host-router-helpers.ts";

describe("DurableHostRouter", () => {
test("caps personalized ReadCursors exactly and updates every client of one participant", () => {
    const values = fixture();
    const attentionCapability = values.configuration.serverHello.capabilities.find(
      ({ name, version }) => name === "core.attention" && version === 1,
    )!;
    attentionCapability.limits.max_attention_read_cursors = 1n;
    const firstClientPair = ed25519KeyPair();
    const secondClientPair = ed25519KeyPair();
    const firstClientUid = uid("clt", 463);
    const secondClientUid = uid("clt", 464);
    values.clients.set(firstClientUid, {
      clientUid: firstClientUid,
      principalUid: values.principal.principalUid,
      authenticationKey: firstClientPair.publicKey,
      revoked: false,
    });
    values.clients.set(secondClientUid, {
      clientUid: secondClientUid,
      principalUid: values.principal.principalUid,
      authenticationKey: secondClientPair.publicKey,
      revoked: false,
    });
    try {
      const router = new DurableHostRouter(values.configuration);
      const first = authenticateWithClient(
        router,
        values.configuration,
        values.pair.privateKey,
        firstClientUid,
        firstClientPair,
      ).connection;
      const second = authenticateWithClient(
        router,
        values.configuration,
        values.pair.privateKey,
        secondClientUid,
        secondClientPair,
      ).connection;
      const space = anyUnpack(successPayload(first.handleRequest(
        createSpaceRequest(uid("req", 463), "cursor-cap", "Cursor cap"),
      )), CreateSpaceResponseSchema)!.space!;
      const threadTwo = anyUnpack(successPayload(first.handleRequest(
        createThreadRequest(uid("req", 464), space.spaceUid, "Two", "cursor-cap-two"),
      )), CreateThreadResponseSchema)!.thread!;
      const threadThree = anyUnpack(successPayload(first.handleRequest(
        createThreadRequest(uid("req", 465), space.spaceUid, "Three", "cursor-cap-three"),
      )), CreateThreadResponseSchema)!.thread!;
      const initialHead = values.repository.lastSequence(space.spaceUid);
      for (const [index, threadUid] of [
        space.defaultThreadUid,
        threadTwo.threadUid,
        threadThree.threadUid,
      ].entries()) {
        expect(first.handleRequest(setReadCursorRequest(
          uid("req", 466 + index),
          space.spaceUid,
          threadUid,
          initialHead,
        )).response.result.case).toBe("payload");
      }

      const other = create(ParticipantSchema, {
        participantUid: uid("prt", 469),
        kind: ParticipantKind.HUMAN,
        displayName: "Other human",
        principalUid: uid("pri", 469),
        createdAt: timestamp(),
      });
      values.repository.admitParticipant(space.spaceUid, other);
      for (const threadUid of [
        space.defaultThreadUid,
        threadTwo.threadUid,
        threadThree.threadUid,
      ]) {
        values.repository.setReadCursor(space.spaceUid, threadUid, other.participantUid, 0n);
      }

      const attentionSelector = () => create(StreamSelectorSchema, {
        stream: create(StreamRefSchema, {
          kind: StreamKind.ATTENTION,
          scopeUid: values.configuration.serverHello.hostUid,
        }),
        start: { case: "fromNow", value: true },
      });
      values.authorization.deniedLevels.add(GrantLevelValue.READ);
      const deniedSubscription = first.handleRequest(request(
        uid("req", 470),
        "spaces.v1.StreamControlService.Subscribe",
        SubscribeRequestSchema,
        create(SubscribeRequestSchema, { streams: [attentionSelector()] }),
      ));
      expect(anyUnpack(
        successPayload(deniedSubscription),
        SubscribeResponseSchema,
      )?.streams[0]?.error?.code).toBe(ErrorCode.PERMISSION_DENIED);
      expect(values.authorization.requests.at(-1)).toMatchObject({
        capability: "core.attention",
        level: GrantLevelValue.READ,
        scope: { hostWide: true },
      });
      values.authorization.deniedLevels.clear();

      const firstEvents: EventEnvelope[] = [];
      const secondEvents: EventEnvelope[] = [];
      first.attachEventSink((event) => {
        firstEvents.push(event);
        return true;
      });
      second.attachEventSink((event) => {
        secondEvents.push(event);
        return true;
      });
      for (const [index, connection] of [first, second].entries()) {
        const subscribed = connection.handleRequest(request(
          uid("req", 472 + index),
          "spaces.v1.StreamControlService.Subscribe",
          SubscribeRequestSchema,
          create(SubscribeRequestSchema, {
            streams: [attentionSelector()],
          }),
        ));
        expect(subscribed.response.result.case).toBe("payload");
        subscribed.afterResponse?.();
      }

      for (const events of [firstEvents, secondEvents]) {
        const envelope = events.at(-1);
        const snapshot = envelope?.event.case === "attention"
          ? envelope.event.value
          : undefined;
        expect(snapshot?.readCursors).toHaveLength(1);
        expect(snapshot?.readCursors[0]?.participantUid)
          .toBe(values.participant.participantUid);
        expect(snapshot?.projection?.omittedReadCursorCount).toBe(2);
        expect(snapshot?.projection?.complete).toBe(false);
      }

      const initialEnvelope = firstEvents.at(-1);
      const projectedThreadUid = initialEnvelope?.event.case === "attention"
        ? initialEnvelope.event.value.readCursors[0]?.threadUid
        : undefined;
      expect(projectedThreadUid).toBeDefined();
      expect(first.handleRequest(createDispatchRequest(
        uid("req", 474),
        space.spaceUid,
        projectedThreadUid!,
        [],
        "cursor-cap-new-activity",
      )).response.result.case).toBe("payload");
      first.pumpSubscriptions();
      second.pumpSubscriptions();
      firstEvents.length = 0;
      secondEvents.length = 0;
      const head = values.repository.lastSequence(space.spaceUid);
      expect(first.handleRequest(setReadCursorRequest(
        uid("req", 475),
        space.spaceUid,
        projectedThreadUid!,
        head,
      )).response.result.case).toBe("payload");
      first.pumpSubscriptions();
      second.pumpSubscriptions();

      for (const events of [firstEvents, secondEvents]) {
        expect(events).toHaveLength(1);
        const snapshot = events[0]?.event.case === "attention"
          ? events[0].event.value
          : undefined;
        expect(snapshot?.readCursors).toHaveLength(1);
        expect(snapshot?.readCursors[0]).toMatchObject({
          participantUid: values.participant.participantUid,
          threadUid: projectedThreadUid,
          seenSeq: head,
        });
        expect(snapshot?.projection?.omittedReadCursorCount).toBe(2);
      }
      first.close();
      second.close();
    } finally {
      values.repository.close();
    }
  });
});
