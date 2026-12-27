import { afterEach, describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { anyPack, anyUnpack } from "@bufbuild/protobuf/wkt";

import { GrantLevel } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { RequestSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { ThreadSchema, ThreadStatus } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  BeginPttRequestSchema,
  BeginPttResponseSchema,
  CommitPttRequestSchema,
  CommitPttResponseSchema,
  GetVoiceCallRequestSchema,
  GetVoiceCallResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import {
  VoiceCallSchema,
  VoiceCallState,
  VoiceCaptureProvenanceSchema,
  VoiceLimitsSchema,
  VoiceRouteCandidateSchema,
  VoiceRouteKind,
  VoiceRouteSchema,
  VoiceSourceSurface,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import {
  canonicalBeginPttRequestBytes,
  voiceCaptureIdempotencyKey,
  voiceRouteCandidateDigest,
} from "../../shared/ts/voice-identity.ts";
import {
  createIncompleteAskRouterForTesting,
  DurableHostRouter,
  defaultDeniedGrant,
  type GrantRequest,
  type HostAuthorizationPolicy,
} from "./host-router.ts";
import {
  createTransportTestFixture,
  signedTransportClientHello,
  transportTestTimestamp,
  transportTestUid,
  type TransportTestFixture,
  VOICE_ROUTING_CONTROLLER_PARTICIPANT_UID,
} from "./transport-test-fixture.ts";

const fixtures: TransportTestFixture[] = [];
const GET = "spaces.v1.VoiceService.GetVoiceCall";

afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

function fixture(enableVoiceRuntime = true, enableIncompleteAskRuntime = false) {
  const value = createTransportTestFixture({
    enableVoiceRuntime,
    enableIncompleteAskRuntime,
  });
  fixtures.push(value);
  return value;
}

function connect(
  value: TransportTestFixture,
  router = value.router,
  includeVoice = true,
  includeAsks = false,
) {
  const connection = router.openConnection("loopback");
  const accepted = connection.acceptClientHello(signedTransportClientHello(
    connection.serverHello(),
    value.privateKey,
    {
      clientUid: value.clientUid,
      privateKey: value.clientPrivateKey,
      publicKey: value.clientPublicKey,
    },
    { includeVoice, includeAsks },
  ));
  if (!("welcome" in accepted)) throw new Error("authentication failed");
  return connection;
}

function request(callUid: string, requestNumber: number) {
  return create(RequestSchema, {
    requestUid: transportTestUid("req", requestNumber),
    method: GET,
    payload: anyPack(
      GetVoiceCallRequestSchema,
      create(GetVoiceCallRequestSchema, { callUid }),
    ),
  });
}

function commitRequest(
  input: ReturnType<typeof create<typeof CommitPttRequestSchema>>,
  requestNumber: number,
) {
  return create(RequestSchema, {
    requestUid: transportTestUid("req", requestNumber),
    method: "spaces.v1.VoiceService.CommitPtt",
    payload: anyPack(CommitPttRequestSchema, input),
  });
}

function committedCall(
  result: ReturnType<ReturnType<typeof connect>["handleRequest"]>,
) {
  if (result.response.result.case !== "payload") {
    throw new Error(`expected CommitPtt payload, got ${result.response.result.case}`);
  }
  return anyUnpack(result.response.result.value, CommitPttResponseSchema)?.call;
}

function addSpace(value: TransportTestFixture, offset: number) {
  const principalUid = transportTestUid("pri", 1);
  const participantUid = transportTestUid("prt", offset + 1);
  const spaceUid = transportTestUid("spc", offset + 2);
  const threadUid = transportTestUid("thr", offset + 3);
  const creator = create(ParticipantSchema, {
    participantUid,
    principalUid,
    kind: ParticipantKind.HUMAN,
    displayName: "Voice reader",
    createdAt: transportTestTimestamp(),
  });
  const thread = create(ThreadSchema, {
    threadUid,
    spaceUid,
    title: "Voice retrieval",
    status: ThreadStatus.ACTIVE,
    createdByParticipantUid: participantUid,
    createdAt: transportTestTimestamp(),
    updatedAt: transportTestTimestamp(),
  });
  value.repository.createSpace({
    creator,
    defaultThread: thread,
    space: create(SpaceSchema, {
      spaceUid,
      name: "Voice retrieval",
      status: SpaceStatus.ACTIVE,
      defaultThreadUid: threadUid,
      createdByParticipantUid: participantUid,
      createdAt: transportTestTimestamp(),
      updatedAt: transportTestTimestamp(),
    }),
  });
  return { principalUid, participantUid, spaceUid, threadUid };
}

function admitVoiceActors(
  value: TransportTestFixture,
  spaceUid: string,
  includeController = false,
) {
  value.repository.admitParticipant(spaceUid, create(ParticipantSchema, {
    participantUid: transportTestUid("prt", 2),
    principalUid: transportTestUid("pri", 1),
    kind: ParticipantKind.HUMAN,
    displayName: "Transport Test Owner",
    createdAt: transportTestTimestamp(),
  }));
  if (includeController) {
    value.repository.admitParticipant(spaceUid, create(ParticipantSchema, {
      participantUid: VOICE_ROUTING_CONTROLLER_PARTICIPANT_UID,
      principalUid: transportTestUid("pri", 60_500),
      agentUid: transportTestUid("agt", 60_501),
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Routing Concierge",
      createdAt: transportTestTimestamp(),
    }));
  }
}

function seedCapturing(
  value: TransportTestFixture,
  number: number,
  options: {
    principalUid?: string;
    participantUid?: string;
    route?: ReturnType<typeof create<typeof VoiceRouteSchema>>;
    routingAnchorSpaceUid?: string;
    routingAnchorThreadUid?: string;
  } = {},
) {
  const callUid = transportTestUid("call", number);
  const principalUid = options.principalUid ?? transportTestUid("pri", 1);
  const participantUid = options.participantUid ?? transportTestUid("prt", 2);
  const provenance = create(VoiceCaptureProvenanceSchema, {
    originatingClientUid: transportTestUid("cli", number),
    sourceSurface: VoiceSourceSurface.APP,
    transcriptionEngineRef: "test.engine/1",
  });
  const captureIdempotencyKey = `get-voice-call-${number}`;
  const begin = create(BeginPttRequestSchema, {
    provenance,
    captureIdempotencyKey,
    explicitRoute: options.route,
    routingAnchorSpaceUid: options.routingAnchorSpaceUid,
    routingAnchorThreadUid: options.routingAnchorThreadUid,
  });
  const call = create(VoiceCallSchema, {
    callUid,
    principalUid,
    participantUid,
    state: VoiceCallState.CAPTURING,
    provenance,
    route: options.route,
    captureIdempotencyKey,
    routingAnchorSpaceUid: options.routingAnchorSpaceUid,
    routingAnchorThreadUid: options.routingAnchorThreadUid,
    createdAt: transportTestTimestamp(),
    updatedAt: transportTestTimestamp(),
  });
  value.repository.beginPttIdempotent(
    call,
    create(BeginPttResponseSchema, {
      call,
      limits: create(VoiceLimitsSchema),
    }),
    {
      principalUid,
      method: "spaces.v1.VoiceService.BeginPtt",
      key: voiceCaptureIdempotencyKey(provenance.originatingClientUid, captureIdempotencyKey),
      requestBytes: canonicalBeginPttRequestBytes(begin),
    },
  );
  return call;
}

function responseCall(result: ReturnType<ReturnType<typeof connect>["handleRequest"]>) {
  if (result.response.result.case !== "payload") {
    throw new Error(`expected payload, got ${result.response.result.case}`);
  }
  return anyUnpack(result.response.result.value, GetVoiceCallResponseSchema)?.call;
}

describe("VoiceService.GetVoiceCall", () => {
  test("is gated by negotiated profile.voice/1", () => {
    const value = fixture(false);
    const result = connect(value).handleRequest(request(transportTestUid("call", 60_001), 60_002));
    expect(result.response.result.case).toBe("error");
    const error = result.response.result.case === "error" ? result.response.result.value : undefined;
    expect(error?.code).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
    expect(error?.message).toBe("profile.voice/1 was not granted");
  });

  test("validates call_uid before lookup and returns NOT_FOUND only for a valid missing uid", () => {
    const value = fixture();
    const repository = value.repository as typeof value.repository & {
      findVoiceCall(callUid: string): ReturnType<typeof value.repository.findVoiceCall>;
    };
    const original = repository.findVoiceCall.bind(repository);
    let lookups = 0;
    repository.findVoiceCall = (callUid) => {
      lookups += 1;
      return original(callUid);
    };
    const connection = connect(value);
    const invalid = connection.handleRequest(request("call_invalid", 60_010));
    expect(invalid.response.result.case).toBe("error");
    expect(invalid.response.result.case === "error" && invalid.response.result.value.code)
      .toBe(ErrorCode.INVALID_ARGUMENT);
    expect(lookups).toBe(0);

    const missing = connection.handleRequest(request(transportTestUid("call", 60_011), 60_012));
    expect(missing.response.result.case).toBe("error");
    expect(missing.response.result.case === "error" && missing.response.result.value.code)
      .toBe(ErrorCode.NOT_FOUND);
    expect(lookups).toBe(1);
  });

  test("uses an explicit CAPTURING route's exact Space READ instead of its anchor or host-wide scope", () => {
    const value = fixture();
    const space = addSpace(value, 60_100);
    const unrelatedSpace = addSpace(value, 60_120);
    const route = create(VoiceRouteSchema, {
      kind: VoiceRouteKind.NOTE,
      spaceUid: space.spaceUid,
      threadUid: space.threadUid,
    });
    const call = seedCapturing(value, 60_110, {
      route,
      routingAnchorSpaceUid: space.spaceUid,
      routingAnchorThreadUid: space.threadUid,
    });
    const seen: GrantRequest[] = [];
    const authorization: HostAuthorizationPolicy = {
      grantCapability: () => true,
      authorize: (grant) => {
        seen.push(grant);
        return "spaceUid" in grant.scope && grant.scope.spaceUid === space.spaceUid
          ? { allowed: true }
          : defaultDeniedGrant;
      },
    };
    const router = new DurableHostRouter({ ...value.configuration, authorization });
    const result = connect(value, router).handleRequest(request(call.callUid, 60_111));
    expect(responseCall(result)).toEqual(call);
    expect(seen).toEqual([{
      principalUid: transportTestUid("pri", 1),
      participantUid: transportTestUid("prt", 2),
      capability: "profile.voice",
      level: GrantLevel.READ,
      scope: { spaceUid: space.spaceUid },
    }]);

    for (const [requestNumber, authorize] of [
      [60_112, (grant: GrantRequest) => "hostWide" in grant.scope],
      [60_113, (grant: GrantRequest) =>
        "spaceUid" in grant.scope && grant.scope.spaceUid === unrelatedSpace.spaceUid],
    ] as const) {
      const denied = connect(value, new DurableHostRouter({
        ...value.configuration,
        authorization: {
          grantCapability: () => true,
          authorize: (grant) => authorize(grant) ? { allowed: true } : defaultDeniedGrant,
        },
      })).handleRequest(request(call.callUid, requestNumber));
      expect(denied.response.result.case).toBe("error");
      expect(denied.response.result.case === "error" && denied.response.result.value.code)
        .toBe(ErrorCode.PERMISSION_DENIED);
    }
  });

  test("uses the exact selected route Space for a durably COMMITTED call", () => {
    const value = fixture();
    const space = addSpace(value, 60_140);
    admitVoiceActors(value, space.spaceUid);
    const route = create(VoiceRouteSchema, {
      kind: VoiceRouteKind.NOTE,
      spaceUid: space.spaceUid,
      threadUid: space.threadUid,
    });
    const capturing = seedCapturing(value, 60_150, { route });
    const committed = committedCall(connect(value).handleRequest(commitRequest(
      create(CommitPttRequestSchema, {
        callUid: capturing.callUid,
        captureIdempotencyKey: capturing.captureIdempotencyKey,
        finalTranscript: "Store this note",
        provenance: capturing.provenance,
        explicitRoute: route,
      }),
      60_151,
    )))!;
    expect(committed.state).toBe(VoiceCallState.COMMITTED);

    const seen: GrantRequest[] = [];
    const result = connect(value, new DurableHostRouter({
      ...value.configuration,
      authorization: {
        grantCapability: () => true,
        authorize: (grant) => {
          seen.push(grant);
          return "spaceUid" in grant.scope && grant.scope.spaceUid === space.spaceUid
            ? { allowed: true }
            : defaultDeniedGrant;
        },
      },
    })).handleRequest(request(committed.callUid, 60_152));
    expect(responseCall(result)).toEqual(committed);
    expect(seen).toEqual([{
      principalUid: transportTestUid("pri", 1),
      participantUid: transportTestUid("prt", 2),
      capability: "profile.voice",
      level: GrantLevel.READ,
      scope: { spaceUid: space.spaceUid },
    }]);
  });

  test("uses host-wide READ for a durably AWAITING_ROUTE call without treating its anchor as scope", () => {
    const value = fixture(true, true);
    const space = addSpace(value, 60_500);
    admitVoiceActors(value, space.spaceUid, true);
    const noteRoute = create(VoiceRouteSchema, {
      kind: VoiceRouteKind.NOTE,
      spaceUid: space.spaceUid,
      threadUid: space.threadUid,
    });
    const conciergeRoute = create(VoiceRouteSchema, {
      kind: VoiceRouteKind.CONCIERGE,
      spaceUid: space.spaceUid,
      threadUid: space.threadUid,
      targetParticipantUids: [VOICE_ROUTING_CONTROLLER_PARTICIPANT_UID],
    });
    const provenance = create(VoiceCaptureProvenanceSchema, {
      originatingClientUid: transportTestUid("cli", 60_510),
      sourceSurface: VoiceSourceSurface.APP,
      transcriptionEngineRef: "test.engine/1",
    });
    const awaiting = committedCall(connect(value, value.router, true, true).handleRequest(
      commitRequest(create(CommitPttRequestSchema, {
        captureIdempotencyKey: "get-awaiting-route",
        finalTranscript: "Where should this go?",
        provenance,
        routingAnchorSpaceUid: space.spaceUid,
        routingAnchorThreadUid: space.threadUid,
        clientRouteCandidates: [
          create(VoiceRouteCandidateSchema, {
            optionKey: "note",
            route: noteRoute,
            label: "Save note",
            reason: "Keep as context",
            candidateSha256: voiceRouteCandidateDigest(noteRoute),
          }),
          create(VoiceRouteCandidateSchema, {
            optionKey: "concierge",
            route: conciergeRoute,
            label: "Ask Concierge",
            reason: "Needs routing help",
            candidateSha256: voiceRouteCandidateDigest(conciergeRoute),
          }),
        ],
      }), 60_511),
    ))!;
    expect(awaiting.state).toBe(VoiceCallState.AWAITING_ROUTE);
    expect(awaiting.route).toBeUndefined();

    const hostWideOnly: HostAuthorizationPolicy = {
      grantCapability: () => true,
      authorize: (grant) => "hostWide" in grant.scope
        ? { allowed: true }
        : defaultDeniedGrant,
    };
    const allowedRouter = createIncompleteAskRouterForTesting({
      ...value.configuration,
      authorization: hostWideOnly,
    });
    expect(responseCall(connect(value, allowedRouter).handleRequest(
      request(awaiting.callUid, 60_512),
    ))).toEqual(awaiting);

    const anchorOnlyRouter = createIncompleteAskRouterForTesting({
      ...value.configuration,
      authorization: {
        grantCapability: () => true,
        authorize: (grant) =>
          "spaceUid" in grant.scope && grant.scope.spaceUid === space.spaceUid
            ? { allowed: true }
            : defaultDeniedGrant,
      },
    });
    const denied = connect(value, anchorOnlyRouter).handleRequest(
      request(awaiting.callUid, 60_513),
    );
    expect(denied.response.result.case).toBe("error");
    expect(denied.response.result.case === "error" && denied.response.result.value.code)
      .toBe(ErrorCode.PERMISSION_DENIED);
  });

  test("uses the stored route Space for terminal calls and emits only GrantDenial on mismatch", () => {
    const value = fixture();
    const allowedSpace = addSpace(value, 60_200);
    const unrelatedSpace = addSpace(value, 60_300);
    const capturing = seedCapturing(value, 60_210, {
      route: create(VoiceRouteSchema, {
        kind: VoiceRouteKind.NOTE,
        spaceUid: allowedSpace.spaceUid,
        threadUid: allowedSpace.threadUid,
      }),
    });
    const call = value.repository.cancelVoiceCall(
      capturing.callUid,
      capturing.principalUid,
      "user_cancelled",
      transportTestTimestamp(1n),
    );
    const scoped = (spaceUid: string): HostAuthorizationPolicy => ({
      grantCapability: () => true,
      authorize: (grant) => "spaceUid" in grant.scope && grant.scope.spaceUid === spaceUid
        ? { allowed: true }
        : defaultDeniedGrant,
    });
    const allowed = connect(value, new DurableHostRouter({
      ...value.configuration,
      authorization: scoped(allowedSpace.spaceUid),
    })).handleRequest(request(call.callUid, 60_211));
    expect(responseCall(allowed)).toEqual(call);

    const denied = connect(value, new DurableHostRouter({
      ...value.configuration,
      authorization: scoped(unrelatedSpace.spaceUid),
    })).handleRequest(request(call.callUid, 60_212));
    expect(denied.response.result.case).toBe("error");
    const error = denied.response.result.case === "error" ? denied.response.result.value : undefined;
    expect(error?.code).toBe(ErrorCode.PERMISSION_DENIED);
    expect(error?.details).toHaveLength(1);
    expect(error?.details[0]?.typeUrl).toBe("type.googleapis.com/spaces.v1.GrantDenial");
  });

  test("returns exact stored calls across principals without mutating snapshots or sequence", () => {
    const value = fixture();
    const space = addSpace(value, 60_400);
    const foreign = seedCapturing(value, 60_410, {
      principalUid: transportTestUid("pri", 60_411),
      participantUid: transportTestUid("prt", 60_412),
    });
    const routedCapturing = seedCapturing(value, 60_420, {
      route: create(VoiceRouteSchema, {
        kind: VoiceRouteKind.NOTE,
        spaceUid: space.spaceUid,
        threadUid: space.threadUid,
      }),
    });
    const cancelled = value.repository.cancelVoiceCall(
      routedCapturing.callUid,
      routedCapturing.principalUid,
      "user_cancelled",
      transportTestTimestamp(2n),
    );
    const before = value.repository.snapshot(space.spaceUid);
    const connection = connect(value);
    expect(responseCall(connection.handleRequest(request(foreign.callUid, 60_421))))
      .toEqual(foreign);
    expect(responseCall(connection.handleRequest(request(cancelled.callUid, 60_422))))
      .toEqual(cancelled);
    expect(value.repository.snapshot(space.spaceUid)).toEqual(before);
  });
});
