import { describe, expect, test } from "bun:test";
import {
  create,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  AskState,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  BeginPttRequestSchema,
  CommitPttRequestSchema,
  CommitPttResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import {
  VoiceCaptureProvenanceSchema,
  VoiceCallState,
  VoiceFailureReason,
  VoiceFailureSchema,
  VoiceRouteCandidateSchema,
  VoiceRouteKind,
  VoiceRouteSchema,
  VoiceSourceSurface,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import {
  createTransportTestFixture,
  transportTestTimestamp,
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  createIncompleteAskRouterForTesting,
  DurableHostRouter,
  defaultDeniedGrant,
} from "./host-router.ts";
import {
  voiceRouteCandidateDigest,
} from "../../shared/ts/voice-identity.ts";
import {
  connect,
  fixtures,
  foundation,
  payload,
  rpc,
} from "./voice-service-helpers.ts";

describe("profile.voice/1 Host core", () => {
test("rejects zero or two Concierge targets with typed route failure and leaves the capture key reusable", () => {
    const fixture = createTransportTestFixture({ enableVoiceRuntime: true });
    fixtures.push(fixture);
    const values = foundation(fixture);
    const controllerUid = transportTestUid("prt", 50_610);
    fixture.repository.admitParticipant(values.spaceUid, create(ParticipantSchema, {
      participantUid: controllerUid,
      principalUid: transportTestUid("pri", 50_611),
      agentUid: transportTestUid("agt", 50_612),
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Configured Concierge",
      createdAt: transportTestTimestamp(),
    }));
    const router = new DurableHostRouter({
      ...fixture.configuration,
      voiceRoutingControllerParticipantUid: controllerUid,
    });
    const connection = connect(fixture, router);
    const provenance = create(VoiceCaptureProvenanceSchema, {
      originatingClientUid: transportTestUid("cli", 50_613),
      sourceSurface: VoiceSourceSurface.APP,
      transcriptionEngineRef: "test.engine/1",
    });
    const candidateTargets = [
      [],
      [controllerUid, values.targetParticipantUid],
    ];
    for (const [index, targetParticipantUids] of candidateTargets.entries()) {
      const captureIdempotencyKey = `capture-concierge-arity-${index}`;
      const route = create(VoiceRouteSchema, {
        kind: VoiceRouteKind.CONCIERGE,
        spaceUid: values.spaceUid,
        threadUid: values.threadUid,
        targetParticipantUids,
      });
      const commit = create(CommitPttRequestSchema, {
        captureIdempotencyKey,
        finalTranscript: "This route shape is invalid",
        provenance,
        explicitRoute: route,
      });
      const before = fixture.repository.snapshot(values.spaceUid);
      const result = connection.handleRequest(rpc(
        "spaces.v1.VoiceService.CommitPtt",
        transportTestUid("req", 50_614 + index * 2),
        CommitPttRequestSchema,
        commit,
      ));
      expect(result.response.result.case).toBe("error");
      const error = result.response.result.case === "error"
        ? result.response.result.value
        : undefined;
      expect(error?.code).toBe(ErrorCode.INVALID_ARGUMENT);
      expect(error?.details).toHaveLength(1);
      expect(anyUnpack(error!.details[0]!, VoiceFailureSchema)?.reason)
        .toBe(VoiceFailureReason.ROUTE_INVALID);
      expect(fixture.repository.findVoiceCallByCaptureIdentity(
        values.principalUid,
        provenance.originatingClientUid,
        captureIdempotencyKey,
      )).toBeUndefined();
      const after = fixture.repository.snapshot(values.spaceUid);
      expect(after.turns).toEqual(before.turns);
      expect(after.dispatches).toEqual(before.dispatches);
      expect(after.asOfSequence).toBe(before.asOfSequence);

      const recovered = anyUnpack(payload(connection.handleRequest(rpc(
        "spaces.v1.VoiceService.CommitPtt",
        transportTestUid("req", 50_615 + index * 2),
        CommitPttRequestSchema,
        create(CommitPttRequestSchema, {
          ...commit,
          finalTranscript: "The same capture key remains reusable",
          explicitRoute: create(VoiceRouteSchema, {
            kind: VoiceRouteKind.CONCIERGE,
            spaceUid: values.spaceUid,
            threadUid: values.threadUid,
            targetParticipantUids: [controllerUid],
          }),
        }),
      ))), CommitPttResponseSchema)!;
      expect(recovered.call?.state).toBe(VoiceCallState.COMMITTED);
      expect(recovered.call?.route?.targetParticipantUids).toEqual([controllerUid]);
    }
  });

test("rejects a valid hosted target that is not the configured Concierge without retargeting", () => {
    const fixture = createTransportTestFixture({ enableVoiceRuntime: true });
    fixtures.push(fixture);
    const values = foundation(fixture);
    const controllerUid = transportTestUid("prt", 50_620);
    fixture.repository.admitParticipant(values.spaceUid, create(ParticipantSchema, {
      participantUid: controllerUid,
      principalUid: transportTestUid("pri", 50_621),
      agentUid: transportTestUid("agt", 50_622),
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Configured Concierge",
      createdAt: transportTestTimestamp(),
    }));
    const router = new DurableHostRouter({
      ...fixture.configuration,
      voiceRoutingControllerParticipantUid: controllerUid,
    });
    const connection = connect(fixture, router);
    const provenance = create(VoiceCaptureProvenanceSchema, {
      originatingClientUid: transportTestUid("cli", 50_623),
      sourceSurface: VoiceSourceSurface.APP,
      transcriptionEngineRef: "test.engine/1",
    });
    const wrongRoute = create(VoiceRouteSchema, {
      kind: VoiceRouteKind.CONCIERGE,
      spaceUid: values.spaceUid,
      threadUid: values.threadUid,
      targetParticipantUids: [values.targetParticipantUid],
    });
    const commit = create(CommitPttRequestSchema, {
      captureIdempotencyKey: "capture-concierge-wrong-target",
      finalTranscript: "Do not retarget this request",
      provenance,
      explicitRoute: wrongRoute,
    });
    const before = fixture.repository.snapshot(values.spaceUid);
    const result = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_624),
      CommitPttRequestSchema,
      commit,
    ));
    expect(result.response.result.case).toBe("error");
    const error = result.response.result.case === "error"
      ? result.response.result.value
      : undefined;
    expect(error?.code).toBe(ErrorCode.INVALID_ARGUMENT);
    expect(error?.details).toHaveLength(1);
    expect(anyUnpack(error!.details[0]!, VoiceFailureSchema)?.reason)
      .toBe(VoiceFailureReason.ROUTE_INVALID);
    expect(fixture.repository.findVoiceCallByCaptureIdentity(
      values.principalUid,
      provenance.originatingClientUid,
      commit.captureIdempotencyKey,
    )).toBeUndefined();
    const after = fixture.repository.snapshot(values.spaceUid);
    expect(after.turns).toEqual(before.turns);
    expect(after.dispatches).toEqual(before.dispatches);
    expect(after.asOfSequence).toBe(before.asOfSequence);

    const candidateResult = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_626),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        captureIdempotencyKey: "capture-concierge-wrong-candidate-target",
        finalTranscript: "Do not retarget this candidate",
        provenance,
        clientRouteCandidates: [create(VoiceRouteCandidateSchema, {
          optionKey: "wrong-concierge",
          route: wrongRoute,
          label: "Wrong Concierge",
          reason: "Must not be retargeted",
          candidateSha256: voiceRouteCandidateDigest(wrongRoute),
        })],
      }),
    ));
    expect(candidateResult.response.result.case).toBe("error");
    const candidateError = candidateResult.response.result.case === "error"
      ? candidateResult.response.result.value
      : undefined;
    expect(candidateError?.code).toBe(ErrorCode.INVALID_ARGUMENT);
    expect(anyUnpack(candidateError!.details[0]!, VoiceFailureSchema)?.reason)
      .toBe(VoiceFailureReason.ROUTE_INVALID);
    expect(fixture.repository.snapshot(values.spaceUid)).toEqual(after);

    const recovered = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_625),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        ...commit,
        explicitRoute: create(VoiceRouteSchema, {
          kind: VoiceRouteKind.CONCIERGE,
          spaceUid: values.spaceUid,
          threadUid: values.threadUid,
          targetParticipantUids: [controllerUid],
        }),
      }),
    ))), CommitPttResponseSchema)!;
    expect(recovered.call?.state).toBe(VoiceCallState.COMMITTED);
    expect(recovered.call?.route?.targetParticipantUids).toEqual([controllerUid]);
  });

test("keeps missing Concierge configuration unavailable", () => {
    const fixture = createTransportTestFixture({ enableVoiceRuntime: true });
    fixtures.push(fixture);
    const values = foundation(fixture);
    const configuration = { ...fixture.configuration };
    delete configuration.voiceRoutingControllerParticipantUid;
    const connection = connect(
      fixture,
      new DurableHostRouter(configuration),
    );
    const provenance = create(VoiceCaptureProvenanceSchema, {
      originatingClientUid: transportTestUid("cli", 50_630),
      sourceSurface: VoiceSourceSurface.APP,
      transcriptionEngineRef: "test.engine/1",
    });
    const route = create(VoiceRouteSchema, {
      kind: VoiceRouteKind.CONCIERGE,
      spaceUid: values.spaceUid,
      threadUid: values.threadUid,
      targetParticipantUids: [values.targetParticipantUid],
    });
    const explicit = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_631),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        captureIdempotencyKey: "capture-concierge-missing-controller",
        finalTranscript: "Controller is not configured",
        provenance,
        explicitRoute: route,
      }),
    ));
    expect(explicit.response.result.case).toBe("error");
    expect(explicit.response.result.case === "error" && explicit.response.result.value.code)
      .toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
    expect(explicit.response.result.case === "error" && explicit.response.result.value.details)
      .toEqual([]);

    const note = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_633),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        captureIdempotencyKey: "capture-note-without-concierge-controller",
        finalTranscript: "Ordinary note routing remains available",
        provenance,
        explicitRoute: create(VoiceRouteSchema, {
          kind: VoiceRouteKind.NOTE,
          spaceUid: values.spaceUid,
          threadUid: values.threadUid,
        }),
      }),
    ))), CommitPttResponseSchema)!;
    expect(note.call?.state).toBe(VoiceCallState.COMMITTED);
    expect(note.call?.route?.kind).toBe(VoiceRouteKind.NOTE);

    const singleton = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_632),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        captureIdempotencyKey: "capture-concierge-singleton-candidate",
        finalTranscript: "Candidate runtime is not implemented",
        provenance,
        clientRouteCandidates: [create(VoiceRouteCandidateSchema, {
          optionKey: "concierge",
          route,
          label: "Concierge",
          reason: "Private answer",
          candidateSha256: voiceRouteCandidateDigest(route),
        })],
      }),
    ));
    expect(singleton.response.result.case).toBe("error");
    expect(singleton.response.result.case === "error" && singleton.response.result.value.code)
      .toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
    expect(singleton.response.result.case === "error" && singleton.response.result.value.details)
      .toEqual([]);

  });

test("commits a singleton configured Concierge route candidate", () => {
    const fixture = createTransportTestFixture({ enableVoiceRuntime: true });
    fixtures.push(fixture);
    const values = foundation(fixture);
    const controllerUid = fixture.configuration.voiceRoutingControllerParticipantUid!;
    fixture.repository.admitParticipant(values.spaceUid, create(ParticipantSchema, {
      participantUid: controllerUid,
      principalUid: transportTestUid("pri", 50_634),
      agentUid: transportTestUid("agt", 50_635),
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Fixture Concierge",
      createdAt: transportTestTimestamp(),
    }));
    const connection = connect(fixture, fixture.router, true);
    const route = create(VoiceRouteSchema, {
      kind: VoiceRouteKind.CONCIERGE,
      spaceUid: values.spaceUid,
      threadUid: values.threadUid,
      targetParticipantUids: [controllerUid],
    });
    const commit = create(CommitPttRequestSchema, {
      captureIdempotencyKey: "capture-configured-concierge-singleton",
      finalTranscript: "Ask the configured Concierge",
      provenance: create(VoiceCaptureProvenanceSchema, {
        originatingClientUid: transportTestUid("cli", 50_636),
        sourceSurface: VoiceSourceSurface.APP,
        transcriptionEngineRef: "test.engine/1",
      }),
      clientRouteCandidates: [create(VoiceRouteCandidateSchema, {
        optionKey: "configured-concierge",
        route,
        label: "Concierge",
        reason: "Private answer",
        candidateSha256: voiceRouteCandidateDigest(route),
      })],
    });
    const beforeSequence = fixture.repository.lastSequence(values.spaceUid);

    const response = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_637),
      CommitPttRequestSchema,
      commit,
    ))), CommitPttResponseSchema)!;
    expect(response.call?.state).toBe(VoiceCallState.COMMITTED);
    expect(response.call?.route).toEqual(route);
    expect(
      fixture.repository.findDispatch(response.call!.dispatchUid!)?.targets
        .map((target) => target.participantUid),
    ).toEqual([controllerUid]);
    expect(
      fixture.repository.replay(values.spaceUid, beforeSequence + 1n)
        .map((envelope) =>
          envelope.event.case === "ledger"
            ? envelope.event.value.event.case
            : envelope.event.case
        ),
    ).toEqual(["dispatchCreated"]);
    const afterCommit = fixture.repository.snapshot(values.spaceUid);
    const replay = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_644),
      CommitPttRequestSchema,
      commit,
    ))), CommitPttResponseSchema)!;
    expect(replay).toEqual(response);
    expect(fixture.repository.snapshot(values.spaceUid)).toEqual(afterCommit);
  });

test("answers an ambiguous route Ask with the exact configured Concierge candidate", async () => {
    const fixture = createTransportTestFixture({
      enableVoiceRuntime: true,
      enableIncompleteAskRuntime: true,
    });
    fixtures.push(fixture);
    const values = foundation(fixture);
    const controllerUid = transportTestUid("prt", 50_638);
    fixture.repository.admitParticipant(values.spaceUid, create(ParticipantSchema, {
      participantUid: controllerUid,
      principalUid: transportTestUid("pri", 50_639),
      agentUid: transportTestUid("agt", 50_640),
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Routing Concierge",
      createdAt: transportTestTimestamp(),
    }));
    const router = createIncompleteAskRouterForTesting({
      ...fixture.configuration,
      voiceRoutingControllerParticipantUid: controllerUid,
    });
    const connection = connect(fixture, router, true);
    const conciergeRoute = create(VoiceRouteSchema, {
      kind: VoiceRouteKind.CONCIERGE,
      spaceUid: values.spaceUid,
      threadUid: values.threadUid,
      targetParticipantUids: [controllerUid],
    });
    const noteRoute = create(VoiceRouteSchema, {
      kind: VoiceRouteKind.NOTE,
      spaceUid: values.spaceUid,
      threadUid: values.threadUid,
    });
    const commit = create(CommitPttRequestSchema, {
      captureIdempotencyKey: "capture-configured-concierge-ask",
      finalTranscript: "Should this be private or only a note?",
      provenance: create(VoiceCaptureProvenanceSchema, {
        originatingClientUid: transportTestUid("cli", 50_641),
        sourceSurface: VoiceSourceSurface.APP,
        transcriptionEngineRef: "test.engine/1",
      }),
      routingAnchorSpaceUid: values.spaceUid,
      routingAnchorThreadUid: values.threadUid,
      clientRouteCandidates: [
        create(VoiceRouteCandidateSchema, {
          optionKey: "concierge",
          route: conciergeRoute,
          label: "Ask Concierge",
          reason: "Private answer",
          candidateSha256: voiceRouteCandidateDigest(conciergeRoute),
        }),
        create(VoiceRouteCandidateSchema, {
          optionKey: "note",
          route: noteRoute,
          label: "Save note",
          reason: "No answer",
          candidateSha256: voiceRouteCandidateDigest(noteRoute),
        }),
      ],
    });
    const beforeSequence = fixture.repository.lastSequence(values.spaceUid);

    const awaiting = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_642),
      CommitPttRequestSchema,
      commit,
    ))), CommitPttResponseSchema)!;
    expect(awaiting.call?.state).toBe(VoiceCallState.AWAITING_ROUTE);
    expect(awaiting.routingAsk?.state).toBe(AskState.PENDING);
    expect(
      fixture.repository.replay(values.spaceUid, beforeSequence + 1n)
        .map((envelope) =>
          envelope.event.case === "ledger"
            ? envelope.event.value.event.case
            : envelope.event.case
        ),
    ).toEqual(["askRaised"]);
    const beforeAnswerSequence = fixture.repository.lastSequence(values.spaceUid);

    const answerRequest = create(AnswerAskRequestSchema, {
      askUid: awaiting.routingAsk!.askUid,
      selectedOptionKey: "concierge",
      idempotencyKey: "answer-configured-concierge-ask",
    });
    const answered = anyUnpack(payload(await connection.dispatchRequest(rpc(
      "spaces.v1.AskService.AnswerAsk",
      transportTestUid("req", 50_643),
      AnswerAskRequestSchema,
      answerRequest,
    ), new AbortController().signal)), AnswerAskResponseSchema)!;
    expect(answered.ask?.state).toBe(AskState.ANSWERED);
    const committed = fixture.repository.findVoiceCall(awaiting.call!.callUid)!;
    expect(committed.state).toBe(VoiceCallState.COMMITTED);
    expect(committed.route).toEqual(conciergeRoute);
    expect(
      fixture.repository.findDispatch(committed.dispatchUid!)?.targets
        .map((target) => target.participantUid),
    ).toEqual([controllerUid]);
    expect(
      fixture.repository.replay(values.spaceUid, beforeAnswerSequence + 1n)
        .map((envelope) =>
          envelope.event.case === "ledger"
            ? envelope.event.value.event.case
            : envelope.event.case
        ),
    ).toEqual(["askResolved", "dispatchCreated"]);
    const rotatedControllerUid = transportTestUid("prt", 50_646);
    fixture.repository.admitParticipant(values.spaceUid, create(ParticipantSchema, {
      participantUid: rotatedControllerUid,
      principalUid: transportTestUid("pri", 50_647),
      agentUid: transportTestUid("agt", 50_648),
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Rotated routing Concierge",
      createdAt: transportTestTimestamp(),
    }));
    const rotatedConnection = connect(
      fixture,
      createIncompleteAskRouterForTesting({
        ...fixture.configuration,
        voiceRoutingControllerParticipantUid: rotatedControllerUid,
      }),
      true,
    );
    const beforeReplay = fixture.repository.snapshot(values.spaceUid);
    const replayedAnswer = anyUnpack(payload(await rotatedConnection.dispatchRequest(rpc(
      "spaces.v1.AskService.AnswerAsk",
      transportTestUid("req", 50_645),
      AnswerAskRequestSchema,
      answerRequest,
    ), new AbortController().signal)), AnswerAskResponseSchema)!;
    expect(replayedAnswer).toEqual(answered);
    expect(fixture.repository.snapshot(values.spaceUid)).toEqual(beforeReplay);
  });

test("returns Voice grant denial before checking absent or deactivated Concierge controller state", () => {
    const deniedFixture = createTransportTestFixture({ enableVoiceRuntime: true });
    fixtures.push(deniedFixture);
    const deniedValues = foundation(deniedFixture);
    const deniedControllerUid = transportTestUid("prt", 50_640);
    const deniedAuthorization = {
      grantCapability: () => true,
      authorize: (request: Parameters<
        typeof deniedFixture.configuration.authorization.authorize
      >[0]) => request.capability === "profile.voice"
        ? defaultDeniedGrant
        : deniedFixture.configuration.authorization.authorize(request),
    };
    const deniedRouter = new DurableHostRouter({
      ...deniedFixture.configuration,
      voiceRoutingControllerParticipantUid: deniedControllerUid,
      authorization: deniedAuthorization,
    });
    const deniedConnection = connect(deniedFixture, deniedRouter);
    const deniedResult = deniedConnection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_641),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        captureIdempotencyKey: "capture-concierge-grant-denied",
        finalTranscript: "Grant denial wins",
        provenance: create(VoiceCaptureProvenanceSchema, {
          originatingClientUid: transportTestUid("cli", 50_642),
          sourceSurface: VoiceSourceSurface.APP,
          transcriptionEngineRef: "test.engine/1",
        }),
        explicitRoute: create(VoiceRouteSchema, {
          kind: VoiceRouteKind.CONCIERGE,
          spaceUid: deniedValues.spaceUid,
          threadUid: deniedValues.threadUid,
          targetParticipantUids: [deniedControllerUid],
        }),
      }),
    ));
    expect(deniedResult.response.result.case).toBe("error");
    expect(deniedResult.response.result.case === "error" && deniedResult.response.result.value.code)
      .toBe(ErrorCode.PERMISSION_DENIED);

    const missingControllerConfiguration = { ...deniedFixture.configuration };
    delete missingControllerConfiguration.voiceRoutingControllerParticipantUid;
    missingControllerConfiguration.authorization = deniedAuthorization;
    const deniedConfigurations = [
      {
        label: "wrong-target",
        connection: deniedConnection,
        targetParticipantUid: deniedValues.targetParticipantUid,
      },
      {
        label: "missing-controller",
        connection: connect(
          deniedFixture,
          new DurableHostRouter(missingControllerConfiguration),
        ),
        targetParticipantUid: deniedControllerUid,
      },
    ];
    for (const [configurationIndex, deniedConfiguration] of
      deniedConfigurations.entries()) {
      const route = create(VoiceRouteSchema, {
        kind: VoiceRouteKind.CONCIERGE,
        spaceUid: deniedValues.spaceUid,
        threadUid: deniedValues.threadUid,
        targetParticipantUids: [deniedConfiguration.targetParticipantUid],
      });
      const provenance = create(VoiceCaptureProvenanceSchema, {
        originatingClientUid: transportTestUid("cli", 50_643 + configurationIndex),
        sourceSurface: VoiceSourceSurface.APP,
        transcriptionEngineRef: "test.engine/1",
      });
      const requests = [
        {
          method: "spaces.v1.VoiceService.BeginPtt",
          schema: BeginPttRequestSchema,
          input: create(BeginPttRequestSchema, {
            captureIdempotencyKey:
              `capture-concierge-denied-begin-${deniedConfiguration.label}`,
            provenance,
            explicitRoute: route,
          }),
        },
        {
          method: "spaces.v1.VoiceService.CommitPtt",
          schema: CommitPttRequestSchema,
          input: create(CommitPttRequestSchema, {
            captureIdempotencyKey:
              `capture-concierge-denied-commit-${deniedConfiguration.label}`,
            finalTranscript: "Authorization wins before controller configuration",
            provenance,
            explicitRoute: route,
          }),
        },
        {
          method: "spaces.v1.VoiceService.CommitPtt",
          schema: CommitPttRequestSchema,
          input: create(CommitPttRequestSchema, {
            captureIdempotencyKey:
              `capture-concierge-denied-candidate-${deniedConfiguration.label}`,
            finalTranscript: "Candidate authorization wins before controller configuration",
            provenance,
            clientRouteCandidates: [create(VoiceRouteCandidateSchema, {
              optionKey: "concierge",
              route,
              label: "Concierge",
              reason: "Private answer",
              candidateSha256: voiceRouteCandidateDigest(route),
            })],
          }),
        },
      ] as const;
      for (const [requestIndex, deniedRequest] of requests.entries()) {
        const result = deniedConfiguration.connection.handleRequest(rpc(
          deniedRequest.method,
          transportTestUid(
            "req",
            50_700 + configurationIndex * 3 + requestIndex,
          ),
          deniedRequest.schema,
          deniedRequest.input,
        ));
        expect(result.response.result.case).toBe("error");
        expect(
          result.response.result.case === "error" &&
            result.response.result.value.code,
        ).toBe(ErrorCode.PERMISSION_DENIED);
      }
    }

    for (const [index, deactivated] of [false, true].entries()) {
      const fixture = createTransportTestFixture({ enableVoiceRuntime: true });
      fixtures.push(fixture);
      const values = foundation(fixture);
      const controllerUid = transportTestUid("prt", 50_650 + index);
      if (deactivated) {
        fixture.repository.admitParticipant(values.spaceUid, create(ParticipantSchema, {
          participantUid: controllerUid,
          principalUid: transportTestUid("pri", 50_660 + index),
          agentUid: transportTestUid("agt", 50_670 + index),
          kind: ParticipantKind.HOSTED_AGENT,
          displayName: "Deactivated Concierge",
          createdAt: transportTestTimestamp(),
          deactivatedAt: transportTestTimestamp(),
        }));
      }
      const router = new DurableHostRouter({
        ...fixture.configuration,
        voiceRoutingControllerParticipantUid: controllerUid,
      });
      const connection = connect(fixture, router);
      const result = connection.handleRequest(rpc(
        "spaces.v1.VoiceService.CommitPtt",
        transportTestUid("req", 50_680 + index),
        CommitPttRequestSchema,
        create(CommitPttRequestSchema, {
          captureIdempotencyKey: `capture-concierge-${deactivated ? "deactivated" : "absent"}`,
          finalTranscript: "Controller topology is unavailable",
          provenance: create(VoiceCaptureProvenanceSchema, {
            originatingClientUid: transportTestUid("cli", 50_690 + index),
            sourceSurface: VoiceSourceSurface.APP,
            transcriptionEngineRef: "test.engine/1",
          }),
          explicitRoute: create(VoiceRouteSchema, {
            kind: VoiceRouteKind.CONCIERGE,
            spaceUid: values.spaceUid,
            threadUid: values.threadUid,
            targetParticipantUids: [controllerUid],
          }),
        }),
      ));
      expect(result.response.result.case).toBe("error");
      expect(result.response.result.case === "error" && result.response.result.value.code)
        .toBe(ErrorCode.FAILED_PRECONDITION);
    }
  });
});
