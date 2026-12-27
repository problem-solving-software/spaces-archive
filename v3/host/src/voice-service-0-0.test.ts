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
  DispatchStatus,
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
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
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
  DurableHostRouter,
} from "./host-router.ts";
import {
  canonicalCommitPttRequestBytes,
  voiceCaptureIdempotencyKey,
  voiceRouteCandidateDigest,
} from "../../shared/ts/voice-identity.ts";
import {
  fixtures,
  foundation,
  open,
  payload,
  rpc,
} from "./voice-service-helpers.ts";

describe("profile.voice/1 Host core", () => {
test("types a structurally valid empty transcript without creating conversation truth", () => {
    const { fixture, connection } = open(true);
    const values = foundation(fixture);
    const originatingClientUid = transportTestUid("cli", 50_211);
    const captureIdempotencyKey = "capture-empty-transcript-detail";
    const before = fixture.repository.snapshot(values.spaceUid);

    const result = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_212),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        captureIdempotencyKey,
        finalTranscript: "\u0085\ufeff",
        provenance: create(VoiceCaptureProvenanceSchema, {
          originatingClientUid,
          sourceSurface: VoiceSourceSurface.APP,
          transcriptionEngineRef: "test.engine/1",
        }),
        explicitRoute: create(VoiceRouteSchema, {
          kind: VoiceRouteKind.NOTE,
          spaceUid: values.spaceUid,
          threadUid: values.threadUid,
        }),
      }),
    ));

    expect(result.response.result.case).toBe("error");
    const error = result.response.result.case === "error"
      ? result.response.result.value
      : undefined;
    expect(error?.code).toBe(ErrorCode.INVALID_ARGUMENT);
    expect(error?.retryable).toBe(false);
    expect(error?.details).toHaveLength(1);
    expect(anyUnpack(error!.details[0]!, VoiceFailureSchema)?.reason)
      .toBe(VoiceFailureReason.EMPTY_TRANSCRIPT);
    expect(fixture.repository.findVoiceCallByCaptureIdentity(
      values.principalUid,
      originatingClientUid,
      captureIdempotencyKey,
    )).toBeUndefined();
    const after = fixture.repository.snapshot(values.spaceUid);
    expect(after.turns).toEqual(before.turns);
    expect(after.dispatches).toEqual(before.dispatches);
    expect(after.asOfSequence).toBe(before.asOfSequence);

    const malformedSibling = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_213),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        captureIdempotencyKey: "capture-empty-malformed-sibling",
        finalTranscript: "   ",
        provenance: create(VoiceCaptureProvenanceSchema, {
          originatingClientUid,
          sourceSurface: VoiceSourceSurface.UNSPECIFIED,
          transcriptionEngineRef: "test.engine/1",
        }),
        explicitRoute: create(VoiceRouteSchema, {
          kind: VoiceRouteKind.NOTE,
          spaceUid: values.spaceUid,
          threadUid: values.threadUid,
        }),
      }),
    ));
    expect(malformedSibling.response.result.case).toBe("error");
    const malformedError = malformedSibling.response.result.case === "error"
      ? malformedSibling.response.result.value
      : undefined;
    expect(malformedError?.code).toBe(ErrorCode.INVALID_ARGUMENT);
    expect(malformedError?.details).toHaveLength(0);

    const oversizedWhitespace = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_215),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        captureIdempotencyKey: "capture-oversized-empty-transcript",
        finalTranscript: "\u3000".repeat(11_000),
        provenance: create(VoiceCaptureProvenanceSchema, {
          originatingClientUid,
          sourceSurface: VoiceSourceSurface.APP,
          transcriptionEngineRef: "test.engine/1",
        }),
        explicitRoute: create(VoiceRouteSchema, {
          kind: VoiceRouteKind.NOTE,
          spaceUid: values.spaceUid,
          threadUid: values.threadUid,
        }),
      }),
    ));
    const oversizedError = oversizedWhitespace.response.result.case === "error"
      ? oversizedWhitespace.response.result.value
      : undefined;
    expect(oversizedError?.details).toHaveLength(1);
    expect(anyUnpack(oversizedError!.details[0]!, VoiceFailureSchema)?.reason)
      .toBe(VoiceFailureReason.EMPTY_TRANSCRIPT);

    const recovered = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_214),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        captureIdempotencyKey,
        finalTranscript: "Corrected transcript",
        provenance: create(VoiceCaptureProvenanceSchema, {
          originatingClientUid,
          sourceSurface: VoiceSourceSurface.APP,
          transcriptionEngineRef: "test.engine/1",
        }),
        explicitRoute: create(VoiceRouteSchema, {
          kind: VoiceRouteKind.NOTE,
          spaceUid: values.spaceUid,
          threadUid: values.threadUid,
        }),
      }),
    ))), CommitPttResponseSchema);
    expect(recovered?.call?.state).toBe(VoiceCallState.COMMITTED);
  });

test("types structurally valid capture-limit overflow without consuming identity", () => {
    const { fixture, connection } = open(true);
    const values = foundation(fixture);
    const originatingClientUid = transportTestUid("cli", 50_216);
    const captureIdempotencyKey = "capture-transcript-limit-detail";
    const before = fixture.repository.snapshot(values.spaceUid);
    const route = create(VoiceRouteSchema, {
      kind: VoiceRouteKind.NOTE,
      spaceUid: values.spaceUid,
      threadUid: values.threadUid,
    });
    const provenance = create(VoiceCaptureProvenanceSchema, {
      originatingClientUid,
      sourceSurface: VoiceSourceSurface.APP,
      transcriptionEngineRef: "test.engine/1",
    });
    const candidates = (count: number) => Array.from({ length: count }, (_, index) =>
      create(VoiceRouteCandidateSchema, {
        optionKey: `option-${index}`,
        route,
        label: `Option ${index}`,
        reason: "Test route",
        candidateSha256: voiceRouteCandidateDigest(route),
      })
    );

    const oversizedCommit = create(CommitPttRequestSchema, {
      captureIdempotencyKey,
      finalTranscript: "é".repeat(16_385),
      provenance,
      explicitRoute: route,
    });
    const result = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_217),
      CommitPttRequestSchema,
      oversizedCommit,
    ));

    expect(result.response.result.case).toBe("error");
    const error = result.response.result.case === "error"
      ? result.response.result.value
      : undefined;
    expect(error?.code).toBe(ErrorCode.INVALID_ARGUMENT);
    expect(error?.retryable).toBe(false);
    expect(error?.details).toHaveLength(1);
    expect(anyUnpack(error!.details[0]!, VoiceFailureSchema)?.reason)
      .toBe(VoiceFailureReason.CAPTURE_LIMIT_EXCEEDED);
    expect(fixture.repository.findVoiceCallByCaptureIdentity(
      values.principalUid,
      originatingClientUid,
      captureIdempotencyKey,
    )).toBeUndefined();
    expect(fixture.repository.commitPttIdempotencyResult({
      principalUid: values.principalUid,
      method: "spaces.v1.VoiceService.CommitPtt",
      key: voiceCaptureIdempotencyKey(originatingClientUid, captureIdempotencyKey),
      requestBytes: canonicalCommitPttRequestBytes(oversizedCommit),
    })).toBeUndefined();
    const after = fixture.repository.snapshot(values.spaceUid);
    expect(after.turns).toEqual(before.turns);
    expect(after.dispatches).toEqual(before.dispatches);
    expect(after.asOfSequence).toBe(before.asOfSequence);

    const malformed = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_218),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        captureIdempotencyKey: "capture-limit-malformed-sibling",
        finalTranscript: "é".repeat(16_385),
        provenance: create(VoiceCaptureProvenanceSchema, {
          originatingClientUid,
          sourceSurface: VoiceSourceSurface.UNSPECIFIED,
          transcriptionEngineRef: "test.engine/1",
        }),
        explicitRoute: route,
      }),
    ));
    const malformedError = malformed.response.result.case === "error"
      ? malformed.response.result.value
      : undefined;
    expect(malformedError?.code).toBe(ErrorCode.INVALID_ARGUMENT);
    expect(malformedError?.details).toHaveLength(0);

    const recovered = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_219),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        captureIdempotencyKey,
        finalTranscript: "Corrected transcript",
        provenance,
        explicitRoute: route,
      }),
    ))), CommitPttResponseSchema);
    expect(recovered?.call?.state).toBe(VoiceCallState.COMMITTED);

    const candidateCaptureKey = "capture-candidate-limit-detail";
    const beforeCandidateOverflow = fixture.repository.snapshot(values.spaceUid);
    const candidateOverflowCommit = create(CommitPttRequestSchema, {
      captureIdempotencyKey: candidateCaptureKey,
      finalTranscript: "Candidate overflow",
      provenance,
      explicitRoute: route,
      clientRouteCandidates: candidates(9),
    });
    const candidateOverflow = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_220),
      CommitPttRequestSchema,
      candidateOverflowCommit,
    ));
    const candidateError = candidateOverflow.response.result.case === "error"
      ? candidateOverflow.response.result.value
      : undefined;
    expect(candidateError?.code).toBe(ErrorCode.INVALID_ARGUMENT);
    expect(candidateError?.retryable).toBe(false);
    expect(candidateError?.details).toHaveLength(1);
    expect(anyUnpack(candidateError!.details[0]!, VoiceFailureSchema)?.reason)
      .toBe(VoiceFailureReason.CAPTURE_LIMIT_EXCEEDED);
    expect(fixture.repository.findVoiceCallByCaptureIdentity(
      values.principalUid,
      originatingClientUid,
      candidateCaptureKey,
    )).toBeUndefined();
    expect(fixture.repository.commitPttIdempotencyResult({
      principalUid: values.principalUid,
      method: "spaces.v1.VoiceService.CommitPtt",
      key: voiceCaptureIdempotencyKey(originatingClientUid, candidateCaptureKey),
      requestBytes: canonicalCommitPttRequestBytes(candidateOverflowCommit),
    })).toBeUndefined();
    const afterCandidateOverflow = fixture.repository.snapshot(values.spaceUid);
    expect(afterCandidateOverflow.turns).toEqual(beforeCandidateOverflow.turns);
    expect(afterCandidateOverflow.dispatches).toEqual(beforeCandidateOverflow.dispatches);
    expect(afterCandidateOverflow.asOfSequence).toBe(beforeCandidateOverflow.asOfSequence);

    const exactLimits = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_221),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        captureIdempotencyKey: candidateCaptureKey,
        finalTranscript: "é".repeat(16_384),
        provenance,
        explicitRoute: route,
        clientRouteCandidates: candidates(8),
      }),
    ))), CommitPttResponseSchema);
    expect(exactLimits?.call?.state).toBe(VoiceCallState.COMMITTED);

    const emptyPrecedence = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_222),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        captureIdempotencyKey: "capture-empty-candidate-overflow",
        finalTranscript: "\u3000".repeat(11_000),
        provenance,
        explicitRoute: route,
        clientRouteCandidates: candidates(9),
      }),
    ));
    const precedenceError = emptyPrecedence.response.result.case === "error"
      ? emptyPrecedence.response.result.value
      : undefined;
    expect(precedenceError?.details).toHaveLength(1);
    expect(anyUnpack(precedenceError!.details[0]!, VoiceFailureSchema)?.reason)
      .toBe(VoiceFailureReason.EMPTY_TRANSCRIPT);
  });

test("carries typed route anchor and route failure details without changing generic codes", () => {
    const { fixture, connection } = open(true);
    const values = foundation(fixture);
    const provenance = create(VoiceCaptureProvenanceSchema, {
      originatingClientUid: transportTestUid("cli", 50_200),
      sourceSurface: VoiceSourceSurface.APP,
      transcriptionEngineRef: "test.engine/1",
    });

    const anchorResult = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_201),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        captureIdempotencyKey: "capture-missing-anchor-detail",
        finalTranscript: "Choose explicitly",
        provenance,
      }),
    ));
    expect(anchorResult.response.result.case).toBe("error");
    const anchorError = anchorResult.response.result.case === "error"
      ? anchorResult.response.result.value
      : undefined;
    expect(anchorError?.code).toBe(ErrorCode.INVALID_ARGUMENT);
    expect(anchorError?.retryable).toBe(false);
    expect(anchorError?.details).toHaveLength(1);
    expect(anyUnpack(anchorError!.details[0]!, VoiceFailureSchema)?.reason)
      .toBe(VoiceFailureReason.ROUTE_ANCHOR_REQUIRED);

    const routeResult = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_202),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        captureIdempotencyKey: "capture-invalid-route-detail",
        finalTranscript: "Route explicitly",
        provenance: create(VoiceCaptureProvenanceSchema, {
          ...provenance,
          originatingClientUid: transportTestUid("cli", 50_203),
        }),
        explicitRoute: create(VoiceRouteSchema, {
          kind: VoiceRouteKind.NOTE,
          spaceUid: values.spaceUid,
          threadUid: transportTestUid("thr", 50_204),
        }),
      }),
    ));
    expect(routeResult.response.result.case).toBe("error");
    const routeError = routeResult.response.result.case === "error"
      ? routeResult.response.result.value
      : undefined;
    expect(routeError?.code).toBe(ErrorCode.NOT_FOUND);
    expect(routeError?.retryable).toBe(false);
    expect(routeError?.details).toHaveLength(1);
    expect(anyUnpack(routeError!.details[0]!, VoiceFailureSchema)?.reason)
      .toBe(VoiceFailureReason.ROUTE_INVALID);

    const invalidAnchorResult = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_205),
      CommitPttRequestSchema,
      create(CommitPttRequestSchema, {
        captureIdempotencyKey: "capture-invalid-anchor-detail",
        finalTranscript: "Use my anchor",
        provenance: create(VoiceCaptureProvenanceSchema, {
          ...provenance,
          originatingClientUid: transportTestUid("cli", 50_206),
        }),
        routingAnchorSpaceUid: values.spaceUid,
        routingAnchorThreadUid: transportTestUid("thr", 50_207),
      }),
    ));
    expect(invalidAnchorResult.response.result.case).toBe("error");
    const invalidAnchorError = invalidAnchorResult.response.result.case === "error"
      ? invalidAnchorResult.response.result.value
      : undefined;
    expect(invalidAnchorError?.code).toBe(ErrorCode.INVALID_ARGUMENT);
    expect(invalidAnchorError?.details).toHaveLength(1);
    expect(anyUnpack(invalidAnchorError!.details[0]!, VoiceFailureSchema)?.reason)
      .toBe(VoiceFailureReason.ROUTE_ANCHOR_REQUIRED);

    const beginRouteResult = connection.handleRequest(rpc(
      "spaces.v1.VoiceService.BeginPtt",
      transportTestUid("req", 50_208),
      BeginPttRequestSchema,
      create(BeginPttRequestSchema, {
        captureIdempotencyKey: "capture-begin-invalid-route-detail",
        provenance: create(VoiceCaptureProvenanceSchema, {
          ...provenance,
          originatingClientUid: transportTestUid("cli", 50_209),
        }),
        explicitRoute: create(VoiceRouteSchema, {
          kind: VoiceRouteKind.NOTE,
          spaceUid: values.spaceUid,
          threadUid: transportTestUid("thr", 50_210),
        }),
      }),
    ));
    expect(beginRouteResult.response.result.case).toBe("error");
    const beginRouteError = beginRouteResult.response.result.case === "error"
      ? beginRouteResult.response.result.value
      : undefined;
    expect(beginRouteError?.code).toBe(ErrorCode.NOT_FOUND);
    expect(beginRouteError?.details).toHaveLength(1);
    expect(anyUnpack(beginRouteError!.details[0]!, VoiceFailureSchema)?.reason)
      .toBe(VoiceFailureReason.ROUTE_INVALID);
  });

test("advertises Voice together with usage and Budget admission", () => {
    const fixture = createTransportTestFixture({
      enableCliParityRuntime: true,
      enableVoiceRuntime: true,
    });
    fixtures.push(fixture);

    expect(fixture.configuration.serverHello.capabilities.some((capability) =>
      capability.name === "profile.voice" && capability.version === 1
    )).toBe(true);
    expect(() => new DurableHostRouter(fixture.configuration)).not.toThrow();
  });

test("admits a Voice Dispatch through usage and Budget policy atomically", () => {
    const { fixture, connection } = open(true, true);
    const values = foundation(fixture);
    fixture.repository.admitParticipant(values.spaceUid, create(ParticipantSchema, {
      participantUid: fixture.configuration.budgetControllerParticipantUid!,
      principalUid: transportTestUid("pri", 50_101),
      agentUid: transportTestUid("agt", 50_102),
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Budget controller",
      createdAt: transportTestTimestamp(),
    }));
    const provenance = create(VoiceCaptureProvenanceSchema, {
      originatingClientUid: transportTestUid("cli", 50_103),
      sourceSurface: VoiceSourceSurface.APP,
      transcriptionEngineRef: "test.engine/1",
    });
    const route = create(VoiceRouteSchema, {
      kind: VoiceRouteKind.DISPATCH,
      spaceUid: values.spaceUid,
      threadUid: values.threadUid,
      targetParticipantUids: [values.targetParticipantUid],
    });
    const commit = create(CommitPttRequestSchema, {
      captureIdempotencyKey: "capture-budget-admitted",
      finalTranscript: "Use the admitted execution path",
      explicitRoute: route,
      provenance,
    });

    const committed = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_104),
      CommitPttRequestSchema,
      commit,
    ))), CommitPttResponseSchema)!;
    const dispatch = fixture.repository.findDispatch(committed.call!.dispatchUid!);
    expect(committed.call?.state).toBe(VoiceCallState.COMMITTED);
    expect(dispatch?.effectiveUsageCaps?.targetCaps[0]?.caps?.maximumTokenCount)
      .toBe(80n);
    expect(fixture.repository.findVoiceCall(committed.call!.callUid)).toEqual(
      committed.call,
    );

    const replay = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_105),
      CommitPttRequestSchema,
      commit,
    ))), CommitPttResponseSchema)!;
    expect(replay).toEqual(committed);
    expect(fixture.repository.findDispatch(committed.call!.dispatchUid!))
      .toEqual(dispatch);
  });

test("commits Voice atomically with a blocked Dispatch and one Budget Ask", () => {
    const { fixture, connection } = open(true, true);
    const values = foundation(fixture);
    fixture.repository.admitParticipant(values.spaceUid, create(ParticipantSchema, {
      participantUid: fixture.configuration.budgetControllerParticipantUid!,
      principalUid: transportTestUid("pri", 50_111),
      agentUid: transportTestUid("agt", 50_112),
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Budget controller",
      createdAt: transportTestTimestamp(),
    }));
    fixture.repository.createBudget(
      transportTestUid("bgt", 50_113),
      create(CreateBudgetRequestSchema, {
        idempotencyKey: "voice-budget",
        budget: create(BudgetDraftSchema, {
          displayName: "Voice target budget",
          scope: create(BudgetScopeSchema, {
            container: { case: "spaceUid", value: values.spaceUid },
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
    const provenance = create(VoiceCaptureProvenanceSchema, {
      originatingClientUid: transportTestUid("cli", 50_114),
      sourceSurface: VoiceSourceSurface.APP,
      transcriptionEngineRef: "test.engine/1",
    });
    const commit = create(CommitPttRequestSchema, {
      captureIdempotencyKey: "capture-budget-blocked",
      finalTranscript: "This must wait for Budget approval",
      explicitRoute: create(VoiceRouteSchema, {
        kind: VoiceRouteKind.DISPATCH,
        spaceUid: values.spaceUid,
        threadUid: values.threadUid,
        targetParticipantUids: [values.targetParticipantUid],
      }),
      provenance,
    });

    const committed = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_115),
      CommitPttRequestSchema,
      commit,
    ))), CommitPttResponseSchema)!;
    const dispatch = fixture.repository.findDispatch(committed.call!.dispatchUid!)!;
    const ask = fixture.repository.findAsk(dispatch.askUid!);
    expect(committed.call?.state).toBe(VoiceCallState.COMMITTED);
    expect(dispatch.status).toBe(DispatchStatus.BLOCKED);
    expect(ask?.kind).toBe(AskKind.BUDGET);
    expect(ask?.state).toBe(AskState.PENDING);

    const replay = anyUnpack(payload(connection.handleRequest(rpc(
      "spaces.v1.VoiceService.CommitPtt",
      transportTestUid("req", 50_116),
      CommitPttRequestSchema,
      commit,
    ))), CommitPttResponseSchema)!;
    expect(replay).toEqual(committed);
    expect(fixture.repository.findDispatch(dispatch.dispatchUid)?.askUid)
      .toBe(dispatch.askUid);
  });
});
