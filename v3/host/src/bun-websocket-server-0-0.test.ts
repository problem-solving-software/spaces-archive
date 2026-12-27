import { describe, expect, test } from "bun:test";
import {
  create,
} from "@bufbuild/protobuf";
import {
  anyPack,
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  AskState,
  ThreadSchema,
  ThreadStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  SetReadCursorRequestSchema,
  SetReadCursorResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  ReportPresenceRequestSchema,
  ReportPresenceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/attention_service_pb.ts";
import {
  HumanAttention,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import {
  GetHealthRequestSchema,
  GetHealthResponseSchema,
  HealthState,
} from "../../sdk/ts/src/gen/spaces/v1/health_service_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  BeginPttRequestSchema,
  BeginPttResponseSchema,
  CommitPttRequestSchema,
  CommitPttResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import {
  VoiceCaptureProvenanceSchema,
  VoiceCallState,
  VoiceRouteCandidateSchema,
  VoiceRouteKind,
  VoiceRouteSchema,
  VoiceSourceSurface,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import {
  CreateSpaceRequestSchema,
  CreateSpaceResponseSchema,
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
  VOICE_ROUTING_CONTROLLER_PARTICIPANT_UID,
} from "./transport-test-fixture.ts";
import {
  createIncompleteAskRouterForTesting,
} from "./host-router.ts";
import {
  voiceRouteCandidateDigest,
} from "../../shared/ts/voice-identity.ts";
import {
  FrameInbox,
  closed,
  encodeInbound,
  opened,
  websocketUrl,
} from "./bun-websocket-server-helpers.ts";

describe("serveSpacesWebSocket", () => {
test("returns 426 without spaces.v1 and explicitly selects it on upgrade", async () => {
    const fixture = createTransportTestFixture();
    let nextFrame = 1_000;
    const server = serveSpacesWebSocket({
      router: fixture.router,
      frameUid: () => transportTestUid("frm", nextFrame++),
      reconciliationIntervalMilliseconds: 60_000,
    });
    try {
      const response = await fetch(server.url);
      expect(response.status).toBe(426);
      expect(await response.text()).toContain("spaces.v1");

      const socket = new WebSocket(websocketUrl(server), ["other", "spaces.v1"]);
      const inbox = new FrameInbox(socket);
      await opened(socket);
      expect(socket.protocol).toBe("spaces.v1");
      expect((await inbox.next()).kind.case).toBe("serverHello");
      const closePromise = closed(socket);
      socket.close(1000, "test complete");
      expect((await closePromise).code).toBe(1000);
    } finally {
      await server.stop(true);
      fixture.cleanup();
    }
  });

test("authenticates and routes typed CreateSpace and Health over a real text WebSocket", async () => {
    const fixture = createTransportTestFixture();
    let nextFrame = 2_000;
    const server = serveSpacesWebSocket({
      router: fixture.router,
      frameUid: () => transportTestUid("frm", nextFrame++),
      reconciliationIntervalMilliseconds: 60_000,
    });
    try {
      const socket = new WebSocket(websocketUrl(server), "spaces.v1");
      const inbox = new FrameInbox(socket);
      await opened(socket);
      const first = await inbox.next();
      if (first.kind.case !== "serverHello") throw new Error("ServerHello was not first");
      socket.send(encodeInbound(1, {
        case: "clientHello",
        value: signedTransportClientHello(first.kind.value, fixture.privateKey),
      }));
      expect((await inbox.next()).kind.case).toBe("welcome");

      const requestUid = transportTestUid("req", 2);
      socket.send(encodeInbound(2, {
        case: "request",
        value: create(RequestSchema, {
          requestUid,
          method: "spaces.v1.SpaceService.CreateSpace",
          payload: anyPack(CreateSpaceRequestSchema, create(CreateSpaceRequestSchema, {
            name: "Black-box Space",
            idempotencyKey: "black-box-space",
          })),
        }),
      }));
      const response = await inbox.next();
      if (response.kind.case !== "response" || response.kind.value.result.case !== "payload") {
        throw new Error("CreateSpace did not return a payload");
      }
      expect(response.kind.value.requestUid).toBe(requestUid);
      const created = anyUnpack(response.kind.value.result.value, CreateSpaceResponseSchema);
      expect(created?.space?.name).toBe("Black-box Space");
      expect(created?.space?.spaceUid.startsWith("spc_")).toBe(true);

      const healthRequestUid = transportTestUid("req", 3);
      socket.send(encodeInbound(3, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: healthRequestUid,
          method: "spaces.v1.HealthService.GetHealth",
          payload: anyPack(GetHealthRequestSchema, create(GetHealthRequestSchema)),
        }),
      }));
      const healthFrame = await inbox.next();
      if (
        healthFrame.kind.case !== "response" ||
        healthFrame.kind.value.result.case !== "payload"
      ) throw new Error("GetHealth did not return a payload");
      const health = anyUnpack(
        healthFrame.kind.value.result.value,
        GetHealthResponseSchema,
      );
      expect(health?.state).toBe(HealthState.HEALTHY);
      expect(health?.subsystems.map((entry) => entry.subsystemRef))
        .toEqual(["host.store", "host.transport"]);

      const closePromise = closed(socket);
      socket.close(1000, "test complete");
      await closePromise;
    } finally {
      await server.stop(true);
      fixture.cleanup();
    }
  });

test("answers an ambiguous Voice route over a real text WebSocket", async () => {
    const fixture = createTransportTestFixture({
      enableVoiceRuntime: true,
      enableCliParityRuntime: true,
      enableIncompleteAskRuntime: true,
    });
    const principalUid = transportTestUid("pri", 1);
    const ownerParticipantUid = transportTestUid("prt", 2);
    const spaceUid = transportTestUid("spc", 2_101);
    const threadUid = transportTestUid("thr", 2_102);
    const targetParticipantUid = transportTestUid("prt", 2_103);
    const createdAt = transportTestTimestamp();
    fixture.repository.createSpace({
      space: create(SpaceSchema, {
        spaceUid,
        name: "Socket Voice",
        status: SpaceStatus.ACTIVE,
        defaultThreadUid: threadUid,
        createdByParticipantUid: ownerParticipantUid,
        createdAt,
        updatedAt: createdAt,
      }),
      defaultThread: create(ThreadSchema, {
        threadUid,
        spaceUid,
        title: "Voice",
        status: ThreadStatus.ACTIVE,
        createdByParticipantUid: ownerParticipantUid,
        createdAt,
        updatedAt: createdAt,
      }),
      creator: create(ParticipantSchema, {
        participantUid: ownerParticipantUid,
        principalUid,
        kind: ParticipantKind.HUMAN,
        displayName: "Owner",
        createdAt,
      }),
    });
    fixture.repository.admitParticipant(spaceUid, create(ParticipantSchema, {
      participantUid: targetParticipantUid,
      principalUid: transportTestUid("pri", 2_104),
      agentUid: transportTestUid("agt", 2_105),
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Voice target",
      createdAt,
    }));
    const conciergeParticipantUid = transportTestUid("prt", 2_109);
    fixture.repository.admitParticipant(spaceUid, create(ParticipantSchema, {
      participantUid: conciergeParticipantUid,
      principalUid: transportTestUid("pri", 2_110),
      agentUid: transportTestUid("agt", 2_111),
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Voice router",
      createdAt,
    }));
    fixture.repository.admitParticipant(spaceUid, create(ParticipantSchema, {
      participantUid: fixture.configuration.budgetControllerParticipantUid!,
      principalUid: transportTestUid("pri", 2_106),
      agentUid: transportTestUid("agt", 2_107),
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Budget controller",
      createdAt,
    }));
    let nextFrame = 2_100;
    const server = serveSpacesWebSocket({
      router: createIncompleteAskRouterForTesting({
        ...fixture.configuration,
        voiceRoutingControllerParticipantUid: conciergeParticipantUid,
      }),
      frameUid: () => transportTestUid("frm", nextFrame++),
      reconciliationIntervalMilliseconds: 60_000,
    });
    try {
      const socket = new WebSocket(websocketUrl(server), "spaces.v1");
      const inbox = new FrameInbox(socket);
      await opened(socket);
      const hello = await inbox.next();
      if (hello.kind.case !== "serverHello") throw new Error("ServerHello was not first");
      socket.send(encodeInbound(2_100, {
        case: "clientHello",
        value: signedTransportClientHello(
          hello.kind.value,
          fixture.privateKey,
          {
            clientUid: fixture.clientUid,
            privateKey: fixture.clientPrivateKey,
            publicKey: fixture.clientPublicKey,
          },
          { includeAsks: true, includeVoice: true },
        ),
      }));
      expect((await inbox.next()).kind.case).toBe("welcome");

      const commit = create(CommitPttRequestSchema, {
        captureIdempotencyKey: "socket-voice-admission",
        finalTranscript: "Prove Voice on the real transport",
        provenance: create(VoiceCaptureProvenanceSchema, {
          originatingClientUid: transportTestUid("cli", 2_108),
          sourceSurface: VoiceSourceSurface.APP,
          transcriptionEngineRef: "test.engine/1",
        }),
        routingAnchorSpaceUid: spaceUid,
        routingAnchorThreadUid: threadUid,
        clientRouteCandidates: [
          create(VoiceRouteCandidateSchema, {
            optionKey: "dispatch",
            route: create(VoiceRouteSchema, {
              kind: VoiceRouteKind.DISPATCH,
              spaceUid,
              threadUid,
              targetParticipantUids: [targetParticipantUid],
            }),
            label: "Dispatch",
          }),
          create(VoiceRouteCandidateSchema, {
            optionKey: "note",
            route: create(VoiceRouteSchema, {
              kind: VoiceRouteKind.NOTE,
              spaceUid,
              threadUid,
            }),
            label: "Note",
          }),
        ],
      });
      for (const candidate of commit.clientRouteCandidates) {
        candidate.candidateSha256 = voiceRouteCandidateDigest(candidate.route!);
      }
      socket.send(encodeInbound(2_101, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 2_101),
          method: "spaces.v1.VoiceService.CommitPtt",
          payload: anyPack(CommitPttRequestSchema, commit),
        }),
      }));
      const frame = await inbox.next();
      if (frame.kind.case !== "response" || frame.kind.value.result.case !== "payload") {
        throw new Error(`CommitPtt did not return a payload: ${
          frame.kind.case === "response"
            ? JSON.stringify(frame.kind.value.result)
            : frame.kind.case
        }`);
      }
      const committed = anyUnpack(
        frame.kind.value.result.value,
        CommitPttResponseSchema,
      )!;
      expect(committed.call?.state).toBe(VoiceCallState.AWAITING_ROUTE);
      expect(committed.routingAsk?.state).toBe(AskState.PENDING);
      socket.send(encodeInbound(2_102, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 2_102),
          method: "spaces.v1.AskService.AnswerAsk",
          payload: anyPack(AnswerAskRequestSchema, create(AnswerAskRequestSchema, {
            askUid: committed.routingAsk!.askUid,
            selectedOptionKey: "dispatch",
            idempotencyKey: "socket-voice-route-answer",
          })),
        }),
      }));
      const answerFrame = await inbox.next();
      if (
        answerFrame.kind.case !== "response" ||
        answerFrame.kind.value.result.case !== "payload"
      ) {
        throw new Error("AnswerAsk did not return a payload");
      }
      const answer = anyUnpack(
        answerFrame.kind.value.result.value,
        AnswerAskResponseSchema,
      )!;
      expect(answer.ask?.state).toBe(AskState.ANSWERED);
      const finalCall = fixture.repository.findVoiceCall(committed.call!.callUid)!;
      expect(finalCall.state).toBe(VoiceCallState.COMMITTED);
      expect(
        fixture.repository.findDispatch(finalCall.dispatchUid!)
          ?.effectiveUsageCaps?.targetCaps[0]?.caps?.maximumTokenCount,
      ).toBe(80n);

      const closePromise = closed(socket);
      socket.close(1000, "test complete");
      await closePromise;
    } finally {
      await server.stop(true);
      fixture.cleanup();
    }
  });

test("commits a singleton configured Concierge candidate over a real text WebSocket", async () => {
    const fixture = createTransportTestFixture({ enableVoiceRuntime: true });
    const principalUid = transportTestUid("pri", 1);
    const ownerParticipantUid = transportTestUid("prt", 2);
    const spaceUid = transportTestUid("spc", 7_502);
    const threadUid = transportTestUid("thr", 7_503);
    const createdAt = transportTestTimestamp();
    fixture.repository.createSpace({
      space: create(SpaceSchema, {
        spaceUid,
        name: "Socket Concierge",
        status: SpaceStatus.ACTIVE,
        defaultThreadUid: threadUid,
        createdByParticipantUid: ownerParticipantUid,
        createdAt,
        updatedAt: createdAt,
      }),
      defaultThread: create(ThreadSchema, {
        threadUid,
        spaceUid,
        title: "Concierge",
        status: ThreadStatus.ACTIVE,
        createdByParticipantUid: ownerParticipantUid,
        createdAt,
        updatedAt: createdAt,
      }),
      creator: create(ParticipantSchema, {
        participantUid: ownerParticipantUid,
        principalUid,
        kind: ParticipantKind.HUMAN,
        displayName: "Owner",
        createdAt,
      }),
    });
    fixture.repository.admitParticipant(spaceUid, create(ParticipantSchema, {
      participantUid: VOICE_ROUTING_CONTROLLER_PARTICIPANT_UID,
      principalUid: transportTestUid("pri", 7_504),
      agentUid: transportTestUid("agt", 7_505),
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Configured Concierge",
      createdAt,
    }));
    let nextFrame = 7_500;
    const server = serveSpacesWebSocket({
      router: fixture.router,
      frameUid: () => transportTestUid("frm", nextFrame++),
      reconciliationIntervalMilliseconds: 60_000,
    });
    try {
      const socket = new WebSocket(websocketUrl(server), "spaces.v1");
      const inbox = new FrameInbox(socket);
      await opened(socket);
      const hello = await inbox.next();
      if (hello.kind.case !== "serverHello") throw new Error("ServerHello was not first");
      socket.send(encodeInbound(7_500, {
        case: "clientHello",
        value: signedTransportClientHello(
          hello.kind.value,
          fixture.privateKey,
          {
            clientUid: fixture.clientUid,
            privateKey: fixture.clientPrivateKey,
            publicKey: fixture.clientPublicKey,
          },
          { includeVoice: true },
        ),
      }));
      expect((await inbox.next()).kind.case).toBe("welcome");

      const route = create(VoiceRouteSchema, {
        kind: VoiceRouteKind.CONCIERGE,
        spaceUid,
        threadUid,
        targetParticipantUids: [VOICE_ROUTING_CONTROLLER_PARTICIPANT_UID],
      });
      const provenance = create(VoiceCaptureProvenanceSchema, {
        originatingClientUid: transportTestUid("cli", 7_506),
        sourceSurface: VoiceSourceSurface.APP,
        transcriptionEngineRef: "test.engine/1",
      });
      const beginRequest = create(BeginPttRequestSchema, {
        captureIdempotencyKey: "socket-concierge-candidate",
        provenance,
      });
      socket.send(encodeInbound(7_501, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 7_501),
          method: "spaces.v1.VoiceService.BeginPtt",
          payload: anyPack(BeginPttRequestSchema, beginRequest),
        }),
      }));
      const beginFrame = await inbox.next();
      if (beginFrame.kind.case !== "response" || beginFrame.kind.value.result.case !== "payload") {
        throw new Error("BeginPtt did not return a payload");
      }
      const begun = anyUnpack(
        beginFrame.kind.value.result.value,
        BeginPttResponseSchema,
      )!;
      expect(begun.call?.state).toBe(VoiceCallState.CAPTURING);

      const commitRequest = create(CommitPttRequestSchema, {
        callUid: begun.call!.callUid,
        captureIdempotencyKey: beginRequest.captureIdempotencyKey,
        finalTranscript: "Ask the Concierge over the real transport",
        provenance,
        clientRouteCandidates: [create(VoiceRouteCandidateSchema, {
          optionKey: "concierge",
          route,
          label: "Concierge",
          reason: "Private answer",
          candidateSha256: voiceRouteCandidateDigest(route),
        })],
      });
      socket.send(encodeInbound(7_502, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 7_502),
          method: "spaces.v1.VoiceService.CommitPtt",
          payload: anyPack(CommitPttRequestSchema, commitRequest),
        }),
      }));
      const commitFrame = await inbox.next();
      if (commitFrame.kind.case !== "response" || commitFrame.kind.value.result.case !== "payload") {
        throw new Error("CommitPtt did not return a payload");
      }
      const committed = anyUnpack(
        commitFrame.kind.value.result.value,
        CommitPttResponseSchema,
      )!;
      expect(committed.call?.state).toBe(VoiceCallState.COMMITTED);
      expect(committed.call?.route?.targetParticipantUids)
        .toEqual([VOICE_ROUTING_CONTROLLER_PARTICIPANT_UID]);
      const dispatch = fixture.repository.findDispatch(committed.call!.dispatchUid!);
      expect(dispatch?.targets.map((target) => target.participantUid))
        .toEqual([VOICE_ROUTING_CONTROLLER_PARTICIPANT_UID]);

      const closePromise = closed(socket);
      socket.close(1000, "test complete");
      await closePromise;
    } finally {
      await server.stop(true);
      fixture.cleanup();
    }
  });

test("delivers personalized Attention snapshots for presence and durable cursors", async () => {
    const fixture = createTransportTestFixture();
    let nextFrame = 2_250;
    const server = serveSpacesWebSocket({
      router: fixture.router,
      frameUid: () => transportTestUid("frm", nextFrame++),
      reconciliationIntervalMilliseconds: 60_000,
    });
    try {
      const socket = new WebSocket(websocketUrl(server), "spaces.v1");
      const inbox = new FrameInbox(socket);
      await opened(socket);
      const hello = await inbox.next();
      if (hello.kind.case !== "serverHello") throw new Error("ServerHello was not first");
      socket.send(encodeInbound(10, {
        case: "clientHello",
        value: signedTransportClientHello(hello.kind.value, fixture.privateKey, {
          clientUid: fixture.clientUid,
          privateKey: fixture.clientPrivateKey,
          publicKey: fixture.clientPublicKey,
        }),
      }));
      expect((await inbox.next()).kind.case).toBe("welcome");

      socket.send(encodeInbound(11, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 11),
          method: "spaces.v1.SpaceService.CreateSpace",
          payload: anyPack(CreateSpaceRequestSchema, create(CreateSpaceRequestSchema, {
            name: "Attention Space",
            idempotencyKey: "attention-space",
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

      socket.send(encodeInbound(12, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 12),
          method: "spaces.v1.StreamControlService.Subscribe",
          payload: anyPack(SubscribeRequestSchema, create(SubscribeRequestSchema, {
            streams: [create(StreamSelectorSchema, {
              stream: create(StreamRefSchema, {
                kind: StreamKind.ATTENTION,
                scopeUid: fixture.configuration.serverHello.hostUid,
              }),
              start: { case: "fromNow", value: true },
            })],
          })),
        }),
      }));
      const subscribed = await inbox.next();
      if (subscribed.kind.case !== "response" || subscribed.kind.value.result.case !== "payload") {
        throw new Error("Attention Subscribe did not return a payload");
      }
      const acknowledgement = anyUnpack(
        subscribed.kind.value.result.value,
        SubscribeResponseSchema,
      )!.streams[0]!;
      const initial = await inbox.next();
      if (
        initial.kind.case !== "streamEvent" ||
        initial.kind.value.event.case !== "attention"
      ) throw new Error("initial Attention snapshot was not delivered");
      expect(initial.kind.value.seq).toBe(acknowledgement.lastSeq);
      expect(acknowledgement.retentionFloorSeq).toBe(acknowledgement.lastSeq);
      expect(initial.kind.value.event.value.threads[0]?.spaceUid).toBe(space.spaceUid);
      expect(initial.kind.value.event.value.threads[0]?.unreadEventCount).toBe(1);

      socket.send(encodeInbound(13, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 13),
          method: "spaces.v1.AttentionService.ReportPresence",
          payload: anyPack(ReportPresenceRequestSchema, create(ReportPresenceRequestSchema, {
            attention: HumanAttention.ACTIVE,
            focusedSpaceUid: space.spaceUid,
            focusedThreadUid: space.defaultThreadUid,
          })),
        }),
      }));
      const presenceResponse = await inbox.next();
      if (
        presenceResponse.kind.case !== "response" ||
        presenceResponse.kind.value.result.case !== "payload"
      ) throw new Error("ReportPresence did not return a payload");
      expect(anyUnpack(
        presenceResponse.kind.value.result.value,
        ReportPresenceResponseSchema,
      )).toBeDefined();
      const presence = await inbox.next();
      if (
        presence.kind.case !== "streamEvent" ||
        presence.kind.value.event.case !== "attention"
      ) throw new Error("presence Attention snapshot was not delivered");
      expect(presence.kind.value.seq).toBeGreaterThan(initial.kind.value.seq);
      expect(presence.kind.value.event.value.humans[0]?.clientUid).toBe(fixture.clientUid);
      expect(presence.kind.value.event.value.humans[0]?.focusedThreadUid)
        .toBe(space.defaultThreadUid);

      socket.send(encodeInbound(14, {
        case: "request",
        value: create(RequestSchema, {
          requestUid: transportTestUid("req", 14),
          method: "spaces.v1.ConversationService.SetReadCursor",
          payload: anyPack(SetReadCursorRequestSchema, create(SetReadCursorRequestSchema, {
            spaceUid: space.spaceUid,
            threadUid: space.defaultThreadUid,
            seenSeq: 1n,
          })),
        }),
      }));
      const cursorResponse = await inbox.next();
      if (
        cursorResponse.kind.case !== "response" ||
        cursorResponse.kind.value.result.case !== "payload"
      ) throw new Error("SetReadCursor did not return a payload");
      expect(anyUnpack(
        cursorResponse.kind.value.result.value,
        SetReadCursorResponseSchema,
      )?.cursor?.seenSeq).toBe(1n);
      const cursor = await inbox.next();
      if (
        cursor.kind.case !== "streamEvent" ||
        cursor.kind.value.event.case !== "attention"
      ) throw new Error("cursor Attention snapshot was not delivered");
      expect(cursor.kind.value.seq).toBeGreaterThan(presence.kind.value.seq);
      expect(cursor.kind.value.event.value.readCursors[0]?.seenSeq).toBe(1n);
      expect(cursor.kind.value.event.value.threads[0]?.unreadEventCount).toBe(0);

      const closePromise = closed(socket);
      socket.close(1000, "test complete");
      await closePromise;
    } finally {
      await server.stop(true);
      fixture.cleanup();
    }
  });
});
