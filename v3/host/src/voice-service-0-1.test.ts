import { describe, expect, test } from "bun:test";
import {
  create,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  AskKind,
  AskState,
  ContentPartSchema,
  DispatchStatus,
  TextPartSchema,
  ThreadSchema,
  ThreadStatus,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  BudgetDraftSchema,
  CreateBudgetRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BudgetScopeSchema,
  BudgetWindowKind,
  BudgetWindowSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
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
  BeginPttResponseSchema,
  CancelPttRequestSchema,
  CancelPttResponseSchema,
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
  signedTransportClientHello,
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
  open,
  payload,
  rpc,
} from "./voice-service-helpers.ts";

describe("profile.voice/1 Host core", () => {
test("creates one routing Ask and commits its selected route only on answer", async () => {
    const fixture = createTransportTestFixture({
      enableVoiceRuntime: true,
      enableIncompleteAskRuntime: true,
      enableCliParityRuntime: true,
    });
    fixtures.push(fixture);
    const values = foundation(fixture);
    const conciergeParticipantUid = transportTestUid("prt", 50_120);
    fixture.repository.admitParticipant(values.spaceUid, create(ParticipantSchema, {
      participantUid: conciergeParticipantUid,
      principalUid: transportTestUid("pri", 50_121),
      agentUid: transportTestUid("agt", 50_122),
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Concierge",
      createdAt: transportTestTimestamp(),
    }));
    fixture.repository.admitParticipant(values.spaceUid, create(ParticipantSchema, {
      participantUid: fixture.configuration.budgetControllerParticipantUid!,
      principalUid: transportTestUid("pri", 50_126),
      agentUid: transportTestUid("agt", 50_127),
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Budget controller",
      createdAt: transportTestTimestamp(),
    }));
    const targetSpaceUid = transportTestUid("spc", 50_140);
    const targetThreadUid = transportTestUid("thr", 50_141);
    const targetCreator = create(ParticipantSchema, {
      participantUid: transportTestUid("prt", 50_142),
      principalUid: transportTestUid("pri", 50_143),
      kind: ParticipantKind.HUMAN,
      displayName: "Target owner",
      createdAt: transportTestTimestamp(),
    });
    const targetThread = create(ThreadSchema, {
      threadUid: targetThreadUid,
      spaceUid: targetSpaceUid,
      title: "Cross-space voice",
      status: ThreadStatus.ACTIVE,
      createdByParticipantUid: targetCreator.participantUid,
      createdAt: transportTestTimestamp(),
      updatedAt: transportTestTimestamp(),
    });
    fixture.repository.createSpace({
      creator: targetCreator,
      defaultThread: targetThread,
      space: create(SpaceSchema, {
        spaceUid: targetSpaceUid,
        name: "Voice target",
        status: SpaceStatus.ACTIVE,
        defaultThreadUid: targetThreadUid,
        createdByParticipantUid: targetCreator.participantUid,
        createdAt: transportTestTimestamp(),
        updatedAt: transportTestTimestamp(),
      }),
    });
    for (const participantUid of [
      values.participantUid,
      values.targetParticipantUid,
      fixture.configuration.budgetControllerParticipantUid!,
    ]) {
      fixture.repository.admitParticipant(
        targetSpaceUid,
        fixture.repository.participantInSpace(values.spaceUid, participantUid)!,
      );
    }
    fixture.repository.createBudget(
      transportTestUid("bgt", 50_128),
      create(CreateBudgetRequestSchema, {
        idempotencyKey: "voice-route-budget",
        budget: create(BudgetDraftSchema, {
          displayName: "Selected Voice route budget",
          scope: create(BudgetScopeSchema, {
            container: { case: "spaceUid", value: targetSpaceUid },
            participantUid: values.targetParticipantUid,
            providerRef: "provider.cli-parity",
            modelRef: "model.cli-parity",
          }),
          window: create(BudgetWindowSchema, {
            kind: BudgetWindowKind.UTC_MONTH,
          }),
          caps: create(UsageCapsSchema, { maximumTokenCount: 10n }),
        }),
      }),
      values.principalUid,
    );
    const router = createIncompleteAskRouterForTesting({
      ...fixture.configuration,
      voiceRoutingControllerParticipantUid: conciergeParticipantUid,
    });
    const connection = router.openConnection("loopback");
    const accepted = connection.acceptClientHello(signedTransportClientHello(
      connection.serverHello(),
      fixture.privateKey,
      {
        clientUid: fixture.clientUid,
        privateKey: fixture.clientPrivateKey,
        publicKey: fixture.clientPublicKey,
      },
      { includeAsks: true, includeVoice: true },
    ));
    if (!("welcome" in accepted)) throw new Error("Voice Ask authentication failed");
    const provenance = create(VoiceCaptureProvenanceSchema, {
      originatingClientUid: transportTestUid("cli", 50_123),
      sourceSurface: VoiceSourceSurface.APP,
      transcriptionEngineRef: "test.engine/1",
    });
    const noteRoute = create(VoiceRouteSchema, {
      kind: VoiceRouteKind.NOTE,
      spaceUid: values.spaceUid,
      threadUid: values.threadUid,
    });
    const dispatchRoute = create(VoiceRouteSchema, {
      kind: VoiceRouteKind.DISPATCH,
      spaceUid: targetSpaceUid,
      threadUid: targetThreadUid,
      targetParticipantUids: [values.targetParticipantUid],
    });
    const commit = create(CommitPttRequestSchema, {
      captureIdempotencyKey: "capture-ambiguous-1",
      finalTranscript: "Put this in the right place",
      provenance,
      routingAnchorSpaceUid: values.spaceUid,
      routingAnchorThreadUid: values.threadUid,
      clientRouteCandidates: [
        create(VoiceRouteCandidateSchema, {
          optionKey: "dispatch",
          route: dispatchRoute,
          label: "Ask the agent",
          reason: "Needs a response",
          candidateSha256: voiceRouteCandidateDigest(dispatchRoute),
        }),
        create(VoiceRouteCandidateSchema, {
          optionKey: "note",
          route: noteRoute,
          label: "Save as a note",
          reason: "No response needed",
          candidateSha256: voiceRouteCandidateDigest(noteRoute),
        }),
      ],
    });

    const response = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_124),
      CommitPttRequestSchema,
      commit,
    ))), CommitPttResponseSchema)!;
    expect(response.call?.state).toBe(VoiceCallState.AWAITING_ROUTE);
    expect(response.routingAsk?.kind).toBe(AskKind.CONFIRMATION);
    expect(response.routingAsk?.state).toBe(AskState.PENDING);
    expect(response.call?.routingAskUid).toBe(response.routingAsk?.askUid);
    expect(fixture.repository.findVoiceCall(response.call!.callUid)).toEqual(
      response.call,
    );
    expect(fixture.repository.findDispatch(response.call!.dispatchUid ?? "dsp_missing"))
      .toBeUndefined();
    expect(fixture.repository.findTurnView(response.call!.inputTurnUid ?? "trn_missing"))
      .toBeUndefined();

    const changedCommit = create(CommitPttRequestSchema, {
      ...commit,
      clientRouteCandidates: commit.clientRouteCandidates.map((candidate, index) =>
        create(VoiceRouteCandidateSchema, {
          ...candidate,
          label: index === 0 ? "Changed label" : candidate.label,
        })
      ),
    });
    const beforeChangedCommit = fixture.repository.snapshot(values.spaceUid);
    const changedCommitResult = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_144),
      CommitPttRequestSchema,
      changedCommit,
    ));
    expect(changedCommitResult.response.result.case).toBe("error");
    const changedCommitError = changedCommitResult.response.result.case === "error"
      ? changedCommitResult.response.result.value
      : undefined;
    expect(changedCommitError?.code).toBe(ErrorCode.INVALID_ARGUMENT);
    expect(changedCommitError?.message).toBe("idempotency key conflicts");
    expect(changedCommitError?.retryable).toBe(false);
    expect(changedCommitError?.details).toHaveLength(1);
    expect(anyUnpack(changedCommitError!.details[0]!, VoiceFailureSchema)?.reason)
      .toBe(VoiceFailureReason.ROUTE_CONFIRMATION_REQUIRED);
    expect(fixture.repository.findVoiceCall(response.call!.callUid)).toEqual(response.call);
    expect(fixture.repository.snapshot(values.spaceUid)).toEqual(beforeChangedCommit);

    const askDeniedRouter = createIncompleteAskRouterForTesting({
      ...fixture.configuration,
      authorization: {
        grantCapability: () => true,
        authorize: (request) => request.capability === "core.asks"
          ? defaultDeniedGrant
          : fixture.configuration.authorization.authorize(request),
      },
    });
    const askDeniedResult = connect(fixture, askDeniedRouter, true).handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_148),
      CommitPttRequestSchema,
      changedCommit,
    ));
    const askDeniedError = askDeniedResult.response.result.case === "error"
      ? askDeniedResult.response.result.value
      : undefined;
    expect(askDeniedError?.code).toBe(ErrorCode.PERMISSION_DENIED);
    expect(askDeniedError?.details).toHaveLength(1);
    expect(askDeniedError?.details[0]?.typeUrl)
      .toBe("type.googleapis.com/spaces.v1.GrantDenial");
    expect(fixture.repository.snapshot(values.spaceUid)).toEqual(beforeChangedCommit);

    const answerRequest = create(AnswerAskRequestSchema, {
      askUid: response.routingAsk!.askUid,
      selectedOptionKey: "dispatch",
      idempotencyKey: "answer-ambiguous-1",
    });
    const answeredFrame = await connection.dispatchRequest(rpc(
      "spaces.v1.AskService.AnswerAsk",
      transportTestUid("req", 50_125),
      AnswerAskRequestSchema,
      answerRequest,
    ), new AbortController().signal);
    const answered = anyUnpack(payload(answeredFrame), AnswerAskResponseSchema)!;
    expect(answered.ask?.state).toBe(AskState.ANSWERED);
    const committed = fixture.repository.findVoiceCall(response.call!.callUid)!;
    expect(committed.state).toBe(VoiceCallState.COMMITTED);
    expect(committed.route).toEqual(dispatchRoute);
    const selectedDispatch = fixture.repository.findDispatch(committed.dispatchUid!);
    expect(selectedDispatch?.status).toBe(DispatchStatus.BLOCKED);
    expect(fixture.repository.findAsk(selectedDispatch!.askUid!)?.kind)
      .toBe(AskKind.BUDGET);
    expect(
      fixture.repository.findTurnView(committed.inputTurnUid!)?.turn?.parts,
    ).toEqual([create(ContentPartSchema, {
      part: {
        case: "text",
        value: create(TextPartSchema, { text: commit.finalTranscript }),
      },
    })]);
    const replayedAnswer = anyUnpack(payload(await connection.dispatchRequest(rpc(
      "spaces.v1.AskService.AnswerAsk",
      transportTestUid("req", 50_145),
      AnswerAskRequestSchema,
      answerRequest,
    ), new AbortController().signal)), AnswerAskResponseSchema)!;
    expect(replayedAnswer).toEqual(answered);
    expect(fixture.repository.findVoiceCall(committed.callUid)).toEqual(committed);

    const cancelledCommit = create(CommitPttRequestSchema, {
      ...commit,
      captureIdempotencyKey: "capture-ambiguous-cancelled",
      provenance: create(VoiceCaptureProvenanceSchema, {
        ...provenance,
        originatingClientUid: transportTestUid("cli", 50_129),
      }),
    });
    const awaitingCancellation = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_130),
      CommitPttRequestSchema,
      cancelledCommit,
    ))), CommitPttResponseSchema)!;
    const cancelled = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CancelPtt",
      transportTestUid("req", 50_131),
      CancelPttRequestSchema,
      create(CancelPttRequestSchema, {
        callUid: awaitingCancellation.call!.callUid,
        reasonRef: "user_cancelled",
      }),
    ))), CancelPttResponseSchema)!;
    expect(cancelled.call?.state).toBe(VoiceCallState.CANCELLED);
    expect(
      fixture.repository.findAsk(awaitingCancellation.routingAsk!.askUid)?.state,
    ).toBe(AskState.CANCELLED);
    expect(cancelled.call?.dispatchUid).toBeUndefined();
    const changedCancelled = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_149),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        ...cancelledCommit,
        finalTranscript: "Changed after cancellation",
      }),
    ));
    const changedCancelledError = changedCancelled.response.result.case === "error"
      ? changedCancelled.response.result.value
      : undefined;
    expect(changedCancelledError?.code).toBe(ErrorCode.INVALID_ARGUMENT);
    expect(changedCancelledError?.details).toHaveLength(0);
    const cancelledAnswer = await connection.dispatchRequest(rpc(
      "spaces.v1.AskService.AnswerAsk",
      transportTestUid("req", 50_146),
      AnswerAskRequestSchema,
      create(AnswerAskRequestSchema, {
        askUid: awaitingCancellation.routingAsk!.askUid,
        selectedOptionKey: "dispatch",
        idempotencyKey: "answer-cancelled-route",
      }),
    ), new AbortController().signal);
    expect(cancelledAnswer.response.result.case).toBe("error");

    const expiringCommit = create(CommitPttRequestSchema, {
      ...commit,
      captureIdempotencyKey: "capture-ambiguous-expiring",
      provenance: create(VoiceCaptureProvenanceSchema, {
        ...provenance,
        originatingClientUid: transportTestUid("cli", 50_132),
      }),
    });
    const awaitingExpiry = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_133),
      CommitPttRequestSchema,
      expiringCommit,
    ))), CommitPttResponseSchema)!;
    const expiry = awaitingExpiry.routingAsk!.expiresAt!;
    const expiredAsk = fixture.repository.expireVoiceRouteAskIfDue(
      awaitingExpiry.routingAsk!.askUid,
      new Date(Number(expiry.seconds) * 1_000 + expiry.nanos / 1_000_000),
    );
    expect(expiredAsk?.state).toBe(AskState.EXPIRED);
    expect(
      fixture.repository.findVoiceCall(awaitingExpiry.call!.callUid)?.state,
    ).toBe(VoiceCallState.CANCELLED);
    expect(awaitingExpiry.call?.dispatchUid).toBeUndefined();
    const changedExpired = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_150),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        ...expiringCommit,
        finalTranscript: "Changed after route expiry",
      }),
    ));
    const changedExpiredError = changedExpired.response.result.case === "error"
      ? changedExpired.response.result.value
      : undefined;
    expect(changedExpiredError?.code).toBe(ErrorCode.INVALID_ARGUMENT);
    expect(changedExpiredError?.details).toHaveLength(0);
    const expiredAnswer = await connection.dispatchRequest(rpc(
      "spaces.v1.AskService.AnswerAsk",
      transportTestUid("req", 50_147),
      AnswerAskRequestSchema,
      create(AnswerAskRequestSchema, {
        askUid: awaitingExpiry.routingAsk!.askUid,
        selectedOptionKey: "dispatch",
        idempotencyKey: "answer-expired-route",
      }),
    ), new AbortController().signal);
    expect(expiredAnswer.response.result.case).toBe("error");
  });

test("is capability-gated independently from core.conversation", () => {
    const { connection } = open(false);
    const result = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.BeginPtt",
      transportTestUid("req", 50_010),
      BeginPttRequestSchema,
      create(BeginPttRequestSchema, {
        captureIdempotencyKey: "capture-gated",
        provenance: create(VoiceCaptureProvenanceSchema, {
          originatingClientUid: transportTestUid("cli", 50_011),
          sourceSurface: VoiceSourceSurface.APP,
          transcriptionEngineRef: "test.engine/1",
        }),
      }),
    ));
    expect(result.response.result.case).toBe("error");
    expect(result.response.result.case === "error" && result.response.result.value.code)
      .toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
  });

test("persists Begin, explicit-route Commit, replay, and post-commit Cancel", () => {
    const { fixture, connection } = open(true);
    const values = foundation(fixture);
    const provenance = create(VoiceCaptureProvenanceSchema, {
      originatingClientUid: transportTestUid("cli", 50_020),
      sourceSurface: VoiceSourceSurface.APP,
      transcriptionEngineRef: "test.engine/1",
    });
    const route = create(VoiceRouteSchema, {
      kind: VoiceRouteKind.DISPATCH,
      spaceUid: values.spaceUid,
      threadUid: values.threadUid,
      targetParticipantUids: [values.targetParticipantUid],
    });
    const begin = create(BeginPttRequestSchema, {
      provenance,
      explicitRoute: route,
      captureIdempotencyKey: "capture-host-1",
    });
    const begun = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.BeginPtt",
      transportTestUid("req", 50_021),
      BeginPttRequestSchema,
      begin,
    ))), BeginPttResponseSchema)!;
    expect(begun.call?.state).toBe(VoiceCallState.CAPTURING);
    expect(begun.limits?.maxFinalTranscriptBytes).toBe(32_768n);

    const commit = create(CommitPttRequestSchema, {
      callUid: begun.call!.callUid,
      captureIdempotencyKey: begin.captureIdempotencyKey,
      finalTranscript: "Ship the durable voice core",
      explicitRoute: route,
      provenance,
    });
    const committed = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_022),
      CommitPttRequestSchema,
      commit,
    ))), CommitPttResponseSchema)!;
    expect(committed.call?.state).toBe(VoiceCallState.COMMITTED);
    expect(committed.call?.dispatchUid).toBeDefined();
    const turn = fixture.repository.findTurnView(committed.call!.inputTurnUid!)?.turn;
    expect(turn?.parts).toEqual([create(ContentPartSchema, {
      part: {
        case: "text",
        value: create(TextPartSchema, { text: commit.finalTranscript }),
      },
    })]);
    fixture.repository.updateThread(
      values.threadUid,
      { status: ThreadStatus.RESOLVED },
      values.participantUid,
    );

    const replay = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_023),
      CommitPttRequestSchema,
      commit,
    ))), CommitPttResponseSchema)!;
    expect(replay).toEqual(committed);

    const beforeChangedCommit = fixture.repository.snapshot(values.spaceUid);
    const changed = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_025),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        ...commit,
        finalTranscript: "Changed replay",
      }),
    ));
    expect(changed.response.result.case).toBe("error");
    expect(
      changed.response.result.case === "error" &&
        changed.response.result.value.code,
    ).toBe(ErrorCode.INVALID_ARGUMENT);
    const changedError = changed.response.result.case === "error"
      ? changed.response.result.value
      : undefined;
    expect(changedError?.message).toBe("idempotency key conflicts");
    expect(changedError?.retryable).toBe(false);
    expect(changedError?.details).toHaveLength(1);
    expect(anyUnpack(changedError!.details[0]!, VoiceFailureSchema)?.reason)
      .toBe(VoiceFailureReason.CALL_ALREADY_COMMITTED);
    expect(fixture.repository.findVoiceCall(committed.call!.callUid)).toEqual(committed.call);
    expect(fixture.repository.snapshot(values.spaceUid)).toEqual(beforeChangedCommit);

    const conversationDeniedRouter = createIncompleteAskRouterForTesting({
      ...fixture.configuration,
      authorization: {
        grantCapability: () => true,
        authorize: (request) => request.capability === "core.conversation"
          ? defaultDeniedGrant
          : fixture.configuration.authorization.authorize(request),
      },
    });
    const conversationDeniedResult = connect(
      fixture,
      conversationDeniedRouter,
      true,
    ).handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_026),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        ...commit,
        finalTranscript: "Changed replay while denied",
      }),
    ));
    const conversationDeniedError =
      conversationDeniedResult.response.result.case === "error"
        ? conversationDeniedResult.response.result.value
        : undefined;
    expect(conversationDeniedError?.code).toBe(ErrorCode.PERMISSION_DENIED);
    expect(conversationDeniedError?.details).toHaveLength(1);
    expect(conversationDeniedError?.details[0]?.typeUrl)
      .toBe("type.googleapis.com/spaces.v1.GrantDenial");
    expect(fixture.repository.snapshot(values.spaceUid)).toEqual(beforeChangedCommit);

    const cancelled = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CancelPtt",
      transportTestUid("req", 50_024),
      CancelPttRequestSchema,
      create(CancelPttRequestSchema, {
        callUid: committed.call!.callUid,
        reasonRef: "user_cancelled",
      }),
    ))), CancelPttResponseSchema)!;
    expect(cancelled.call).toEqual(committed.call);
  });

test("commits an offline capture without Begin and adopts it on late Begin", () => {
    const { fixture, connection } = open(true);
    const values = foundation(fixture);
    const provenance = create(VoiceCaptureProvenanceSchema, {
      originatingClientUid: transportTestUid("cli", 50_030),
      sourceSurface: VoiceSourceSurface.APP,
      transcriptionEngineRef: "test.engine/1",
    });
    const route = create(VoiceRouteSchema, {
      kind: VoiceRouteKind.NOTE,
      spaceUid: values.spaceUid,
      threadUid: values.threadUid,
    });
    const commit = create(CommitPttRequestSchema, {
      captureIdempotencyKey: "capture-offline-1",
      finalTranscript: "Offline note",
      explicitRoute: route,
      provenance,
    });
    const committed = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_031),
      CommitPttRequestSchema,
      commit,
    ))), CommitPttResponseSchema)!;
    expect(committed.call?.state).toBe(VoiceCallState.COMMITTED);

    const divergentBegin = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.BeginPtt",
      transportTestUid("req", 50_033),
      BeginPttRequestSchema,
      create(BeginPttRequestSchema, {
        provenance,
        explicitRoute: create(VoiceRouteSchema, {
          kind: VoiceRouteKind.DISPATCH,
          spaceUid: values.spaceUid,
          threadUid: values.threadUid,
          targetParticipantUids: [values.targetParticipantUid],
        }),
        captureIdempotencyKey: commit.captureIdempotencyKey,
      }),
    ));
    expect(divergentBegin.response.result.case).toBe("error");
    expect(
      divergentBegin.response.result.case === "error" &&
        divergentBegin.response.result.value.code,
    ).toBe(ErrorCode.INVALID_ARGUMENT);

    const lateBegin = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.BeginPtt",
      transportTestUid("req", 50_032),
      BeginPttRequestSchema,
      create(BeginPttRequestSchema, {
        provenance,
        explicitRoute: route,
        captureIdempotencyKey: commit.captureIdempotencyKey,
      }),
    ))), BeginPttResponseSchema)!;
    expect(lateBegin.call?.state).toBe(VoiceCallState.CAPTURING);
    expect(lateBegin.call?.callUid).toBe(committed.call?.callUid);
    expect(fixture.repository.findVoiceCall(committed.call!.callUid)?.state).toBe(
      VoiceCallState.COMMITTED,
    );
  });

test("commits an explicit Concierge route to the exact configured controller and replays", () => {
    const fixture = createTransportTestFixture({ enableVoiceRuntime: true });
    fixtures.push(fixture);
    const values = foundation(fixture);
    const controllerUid = transportTestUid("prt", 50_600);
    fixture.repository.admitParticipant(values.spaceUid, create(ParticipantSchema, {
      participantUid: controllerUid,
      principalUid: transportTestUid("pri", 50_601),
      agentUid: transportTestUid("agt", 50_602),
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
      originatingClientUid: transportTestUid("cli", 50_603),
      sourceSurface: VoiceSourceSurface.APP,
      transcriptionEngineRef: "test.engine/1",
    });
    const commit = create(CommitPttRequestSchema, {
      captureIdempotencyKey: "capture-concierge-explicit",
      finalTranscript: "What is happening in this Space?",
      provenance,
      explicitRoute: create(VoiceRouteSchema, {
        kind: VoiceRouteKind.CONCIERGE,
        spaceUid: values.spaceUid,
        threadUid: values.threadUid,
        targetParticipantUids: [controllerUid],
      }),
    });

    const committed = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_604),
      CommitPttRequestSchema,
      commit,
    ))), CommitPttResponseSchema)!;
    expect(committed.call?.state).toBe(VoiceCallState.COMMITTED);
    const dispatch = fixture.repository.findDispatch(committed.call!.dispatchUid!);
    expect(dispatch?.targets.map((target) => target.participantUid))
      .toEqual([controllerUid]);
    expect(committed.call?.route?.targetParticipantUids).toEqual([controllerUid]);

    const replay = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_605),
      CommitPttRequestSchema,
      commit,
    ))), CommitPttResponseSchema)!;
    expect(replay).toEqual(committed);
  });
});
