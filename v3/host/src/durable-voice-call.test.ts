import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { create, toBinary } from "@bufbuild/protobuf";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AskState,
  ContentPartSchema,
  DispatchCreatedSchema,
  DispatchSchema,
  DispatchStatus,
  DispatchTargetSchema,
  SpaceLedgerEventSchema,
  TextPartSchema,
  ThreadSchema,
  ThreadStatus,
  TurnSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateDispatchResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  BeginPttRequestSchema,
  BeginPttResponseSchema,
  CancelPttResponseSchema,
  CommitPttRequestSchema,
  CommitPttResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import {
  VoiceCallSchema,
  VoiceCallState,
  VoiceCaptureProvenanceSchema,
  VoiceLimitsSchema,
  VoiceRouteKind,
  VoiceRouteCandidateSchema,
  VoiceRouteSchema,
  VoiceSourceSurface,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import {
  DurableLedgerInvariantError,
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  transportTestTimestamp,
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  canonicalBeginPttRequestBytes,
  canonicalCommitPttRequestBytes,
  canonicalVoiceRouteConfirmation,
  voiceRouteCandidateDigest,
  voiceCaptureIdempotencyKey,
} from "../../shared/ts/voice-identity.ts";

const FIXED_DATE = new Date("2026-08-18T12:00:00.000Z");
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-voice-"));
  temporaryDirectories.push(directory);
  return join(directory, "host.sqlite3");
}

function foundation(repository: DurableSpaceLedgerRepository) {
  const principalUid = transportTestUid("pri", 40_000);
  const participantUid = transportTestUid("prt", 40_001);
  const targetParticipantUid = transportTestUid("prt", 40_002);
  const spaceUid = transportTestUid("spc", 40_003);
  const threadUid = transportTestUid("thr", 40_004);
  const creator = create(ParticipantSchema, {
    participantUid,
    principalUid,
    kind: ParticipantKind.HUMAN,
    displayName: "Owner",
    createdAt: transportTestTimestamp(),
  });
  const thread = create(ThreadSchema, {
    threadUid,
    spaceUid,
    title: "Voice",
    status: ThreadStatus.ACTIVE,
    createdByParticipantUid: participantUid,
    createdAt: transportTestTimestamp(),
    updatedAt: transportTestTimestamp(),
  });
  const space = create(SpaceSchema, {
    spaceUid,
    name: "Voice",
    status: SpaceStatus.ACTIVE,
    defaultThreadUid: threadUid,
    createdByParticipantUid: participantUid,
    createdAt: transportTestTimestamp(),
    updatedAt: transportTestTimestamp(),
  });
  repository.createSpace({ space, defaultThread: thread, creator });
  repository.admitParticipant(spaceUid, create(ParticipantSchema, {
    participantUid: targetParticipantUid,
    principalUid: transportTestUid("pri", 40_005),
    agentUid: transportTestUid("agt", 40_006),
    kind: ParticipantKind.HOSTED_AGENT,
    displayName: "Agent",
    createdAt: transportTestTimestamp(),
  }));
  return { principalUid, participantUid, targetParticipantUid, spaceUid, threadUid };
}

function voiceFixture(values: ReturnType<typeof foundation>) {
  const clientUid = transportTestUid("cli", 40_010);
  const captureKey = "capture-voice-1";
  const callUid = transportTestUid("call", 40_011);
  const route = create(VoiceRouteSchema, {
    kind: VoiceRouteKind.DISPATCH,
    spaceUid: values.spaceUid,
    threadUid: values.threadUid,
    targetParticipantUids: [values.targetParticipantUid],
  });
  const provenance = create(VoiceCaptureProvenanceSchema, {
    originatingClientUid: clientUid,
    sourceSurface: VoiceSourceSurface.APP,
    transcriptionEngineRef: "test.engine/1",
  });
  const beginRequest = create(BeginPttRequestSchema, {
    provenance,
    explicitRoute: route,
    captureIdempotencyKey: captureKey,
  });
  const capturing = create(VoiceCallSchema, {
    callUid,
    principalUid: values.principalUid,
    participantUid: values.participantUid,
    state: VoiceCallState.CAPTURING,
    provenance,
    route,
    captureIdempotencyKey: captureKey,
    createdAt: transportTestTimestamp(),
    updatedAt: transportTestTimestamp(),
  });
  const limits = create(VoiceLimitsSchema, {
    maxCaptureDurationMs: 120_000n,
    maxRawAudioBytes: 8_388_608n,
    maxOfflineAudioRetentionMs: 900_000n,
    maxFinalTranscriptBytes: 32_768n,
    maxRouteCandidateCount: 8,
    maxSpokenTextScalarCount: 400,
    maxStreamedAudioBytes: 2_097_152n,
    maxStreamedAudioDurationMs: 30_000n,
  });
  const beginResponse = create(BeginPttResponseSchema, { call: capturing, limits });
  return { clientUid, captureKey, callUid, route, provenance, beginRequest, capturing, limits, beginResponse };
}

function committedFixture(
  values: ReturnType<typeof foundation>,
  voice: ReturnType<typeof voiceFixture>,
) {
  const dispatchUid = transportTestUid("dsp", 40_020);
  const inputTurnUid = transportTestUid("trn", 40_021);
  const targetTurnUid = transportTestUid("trn", 40_022);
  const inputTurn = create(TurnSchema, {
    turnUid: inputTurnUid,
    spaceUid: values.spaceUid,
    threadUid: values.threadUid,
    participantUid: values.participantUid,
    dispatchUid,
    rootTurnUid: inputTurnUid,
    status: TurnStatus.COMPLETED,
    parts: [create(ContentPartSchema, {
      part: { case: "text", value: create(TextPartSchema, { text: "Ship it" }) },
    })],
    createdAt: transportTestTimestamp(1n),
    completedAt: transportTestTimestamp(1n),
  });
  const targetTurn = create(TurnSchema, {
    turnUid: targetTurnUid,
    spaceUid: values.spaceUid,
    threadUid: values.threadUid,
    participantUid: values.targetParticipantUid,
    dispatchUid,
    rootTurnUid: inputTurnUid,
    replyToTurnUid: inputTurnUid,
    status: TurnStatus.QUEUED,
    createdAt: transportTestTimestamp(1n),
  });
  const dispatch = create(DispatchSchema, {
    dispatchUid,
    spaceUid: values.spaceUid,
    threadUid: values.threadUid,
    inputTurnUid,
    status: DispatchStatus.RUNNING,
    targets: [create(DispatchTargetSchema, {
      participantUid: values.targetParticipantUid,
      turnUid: targetTurnUid,
      turnStatus: TurnStatus.QUEUED,
    })],
    createdAt: transportTestTimestamp(1n),
  });
  const request = create(CommitPttRequestSchema, {
    callUid: voice.callUid,
    captureIdempotencyKey: voice.captureKey,
    finalTranscript: "Ship it",
    explicitRoute: voice.route,
    provenance: voice.provenance,
  });
  const call = create(VoiceCallSchema, {
    ...voice.capturing,
    state: VoiceCallState.COMMITTED,
    dispatchUid,
    inputTurnUid,
    updatedAt: transportTestTimestamp(1n),
  });
  const response = create(CommitPttResponseSchema, { call });
  const dispatchResponse = create(CreateDispatchResponseSchema, { dispatch });
  const append = {
    event: create(SpaceLedgerEventSchema, {
      event: {
        case: "dispatchCreated" as const,
        value: create(DispatchCreatedSchema, { dispatch, inputTurn, targetTurns: [targetTurn] }),
      },
    }),
    participantUid: values.participantUid,
    emittedAt: FIXED_DATE,
  };
  return { request, call, response, dispatch, inputTurn, append, dispatchResponse };
}

describe("durable VoiceCall core", () => {
  test("retains an ambiguous routing Ask and exact Commit replay across restart", () => {
    const path = databasePath();
    const repository = new DurableSpaceLedgerRepository(path, () => FIXED_DATE);
    const values = foundation(repository);
    const conciergeParticipantUid = transportTestUid("prt", 40_030);
    repository.admitParticipant(values.spaceUid, create(ParticipantSchema, {
      participantUid: conciergeParticipantUid,
      principalUid: transportTestUid("pri", 40_031),
      agentUid: transportTestUid("agt", 40_032),
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Concierge",
      createdAt: transportTestTimestamp(),
    }));
    const provenance = create(VoiceCaptureProvenanceSchema, {
      originatingClientUid: transportTestUid("cli", 40_033),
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
      spaceUid: values.spaceUid,
      threadUid: values.threadUid,
      targetParticipantUids: [values.targetParticipantUid],
    });
    const request = create(CommitPttRequestSchema, {
      captureIdempotencyKey: "ambiguous-restart",
      finalTranscript: "Choose after restart",
      provenance,
      routingAnchorSpaceUid: values.spaceUid,
      routingAnchorThreadUid: values.threadUid,
      clientRouteCandidates: [
        create(VoiceRouteCandidateSchema, {
          optionKey: "dispatch",
          route: dispatchRoute,
          label: "Dispatch",
          candidateSha256: voiceRouteCandidateDigest(dispatchRoute),
        }),
        create(VoiceRouteCandidateSchema, {
          optionKey: "note",
          route: noteRoute,
          label: "Note",
          candidateSha256: voiceRouteCandidateDigest(noteRoute),
        }),
      ],
    });
    const call = create(VoiceCallSchema, {
      callUid: transportTestUid("call", 40_034),
      principalUid: values.principalUid,
      participantUid: values.participantUid,
      state: VoiceCallState.AWAITING_ROUTE,
      provenance,
      routingAskUid: transportTestUid("ask", 40_035),
      captureIdempotencyKey: request.captureIdempotencyKey,
      createdAt: transportTestTimestamp(),
      updatedAt: transportTestTimestamp(),
      routingAnchorSpaceUid: values.spaceUid,
      routingAnchorThreadUid: values.threadUid,
    });
    const confirmation = canonicalVoiceRouteConfirmation(
      call.callUid,
      request.clientRouteCandidates,
    );
    const idempotency = {
      principalUid: values.principalUid,
      method: CommitPttRequestSchema.typeName,
      key: request.captureIdempotencyKey,
      requestBytes: canonicalCommitPttRequestBytes(request),
    };
    const first = repository.commitPttAwaitingRouteIdempotent(
      call,
      confirmation,
      conciergeParticipantUid,
      idempotency,
    );
    repository.close();

    const restarted = new DurableSpaceLedgerRepository(path, () => FIXED_DATE);
    expect(restarted.findVoiceCall(call.callUid)).toEqual(call);
    expect(restarted.findAsk(call.routingAskUid!)?.state).toBe(AskState.PENDING);
    expect(restarted.listPendingVoiceRouteAskDeadlines()).toHaveLength(1);
    expect(restarted.commitPttAwaitingRouteIdempotent(
      call,
      confirmation,
      conciergeParticipantUid,
      idempotency,
    ).response).toEqual(first.response);
    restarted.close();

    const tampered = new Database(path);
    tampered.exec("DROP TRIGGER voice_route_candidates_update");
    tampered.query(
      "UPDATE voice_route_candidates SET label = ? WHERE call_uid = ? AND ordinal = 0",
    ).run("Tampered", call.callUid);
    tampered.close();
    expect(() => new DurableSpaceLedgerRepository(path, () => FIXED_DATE))
      .toThrow("stored Voice route candidate projection is inconsistent");
  });

  test("migrates schema v77 through v79 Voice route ownership", () => {
    const path = databasePath();
    const repository = new DurableSpaceLedgerRepository(path, () => FIXED_DATE);
    repository.close();
    const database = new Database(path, { strict: true });
    database.exec(`
      DROP TRIGGER voice_route_candidates_delete;
      DROP TRIGGER voice_route_candidates_update;
      DROP TABLE voice_route_candidates;
      DROP TRIGGER voice_route_asks_delete;
      DROP TRIGGER voice_route_asks_update;
      DROP TABLE voice_route_asks;
      DROP TRIGGER voice_calls_routing_ask_immutable;
      DROP TRIGGER voice_calls_delete;
      DROP TRIGGER voice_calls_identity_immutable;
      DROP TABLE voice_calls;
      PRAGMA user_version = 77;
    `);
    database.close(false);

    const migrated = new DurableSpaceLedgerRepository(path, () => FIXED_DATE);
    migrated.close();
    const verification = new Database(path, { readonly: true, strict: true });
    expect((verification.query("PRAGMA user_version").get() as {
      user_version: number;
    }).user_version).toBe(87);
    expect((verification.query(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'voice_calls'",
    ).get() as { name: string } | null)?.name).toBe("voice_calls");
    expect((verification.query(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'voice_route_asks'",
    ).get() as { name: string } | null)?.name).toBe("voice_route_asks");
    expect((verification.query(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'voice_route_candidates'",
    ).get() as { name: string } | null)?.name).toBe("voice_route_candidates");
    verification.close(false);
  });

  test("Begin replays the original CAPTURING response and rejects mutation", () => {
    const repository = new DurableSpaceLedgerRepository(databasePath(), () => FIXED_DATE);
    const values = foundation(repository);
    const voice = voiceFixture(values);
    const idempotency = {
      principalUid: values.principalUid,
      method: "spaces.v1.VoiceService.BeginPtt",
      key: voiceCaptureIdempotencyKey(voice.clientUid, voice.captureKey),
      requestBytes: canonicalBeginPttRequestBytes(voice.beginRequest),
    };

    expect(repository.beginPttIdempotent(voice.capturing, voice.beginResponse, idempotency))
      .toMatchObject({ replayed: false, response: voice.beginResponse });
    expect(repository.beginPttIdempotent(voice.capturing, voice.beginResponse, idempotency))
      .toMatchObject({ replayed: true, response: voice.beginResponse });

    const changedRequest = create(BeginPttRequestSchema, {
      ...voice.beginRequest,
      routingAnchorSpaceUid: values.spaceUid,
    });
    expect(() => repository.beginPttIdempotent(
      voice.capturing,
      voice.beginResponse,
      { ...idempotency, requestBytes: canonicalBeginPttRequestBytes(changedRequest) },
    )).toThrow(DurableLedgerInvariantError);
  });

  test("Commit atomically persists one Dispatch and survives restart", () => {
    const path = databasePath();
    let repository = new DurableSpaceLedgerRepository(path, () => FIXED_DATE);
    const values = foundation(repository);
    const voice = voiceFixture(values);
    repository.beginPttIdempotent(voice.capturing, voice.beginResponse, {
      principalUid: values.principalUid,
      method: "spaces.v1.VoiceService.BeginPtt",
      key: voiceCaptureIdempotencyKey(voice.clientUid, voice.captureKey),
      requestBytes: canonicalBeginPttRequestBytes(voice.beginRequest),
    });
    const committed = committedFixture(values, voice);
    const idempotency = {
      principalUid: values.principalUid,
      method: "spaces.v1.VoiceService.CommitPtt",
      key: voiceCaptureIdempotencyKey(voice.clientUid, voice.captureKey),
      requestBytes: canonicalCommitPttRequestBytes(committed.request),
    };

    expect(repository.commitPttIdempotent(
      values.spaceUid,
      committed.append,
      committed.dispatchResponse,
      committed.call,
      committed.response,
      idempotency,
    )).toMatchObject({ replayed: false, response: committed.response });
    expect(repository.findDispatch(committed.dispatch.dispatchUid)).toEqual(committed.dispatch);
    expect(repository.findTurnView(committed.inputTurn.turnUid)?.turn).toEqual(committed.inputTurn);
    repository.close();

    repository = new DurableSpaceLedgerRepository(path, () => FIXED_DATE);
    expect(repository.commitPttIdempotent(
      values.spaceUid,
      committed.append,
      committed.dispatchResponse,
      committed.call,
      committed.response,
      idempotency,
    )).toMatchObject({ replayed: true, response: committed.response });
    expect(repository.findVoiceCall(voice.callUid)).toEqual(committed.call);
    expect(repository.beginPttIdempotencyResult({
      principalUid: values.principalUid,
      method: "spaces.v1.VoiceService.BeginPtt",
      key: voiceCaptureIdempotencyKey(voice.clientUid, voice.captureKey),
      requestBytes: canonicalBeginPttRequestBytes(voice.beginRequest),
    })).toEqual(voice.beginResponse);
  });

  test("Cancel is state-idempotent before commit and a no-op after commit", () => {
    const repository = new DurableSpaceLedgerRepository(databasePath(), () => FIXED_DATE);
    const values = foundation(repository);
    const voice = voiceFixture(values);
    repository.beginPttIdempotent(voice.capturing, voice.beginResponse, {
      principalUid: values.principalUid,
      method: "spaces.v1.VoiceService.BeginPtt",
      key: voiceCaptureIdempotencyKey(voice.clientUid, voice.captureKey),
      requestBytes: canonicalBeginPttRequestBytes(voice.beginRequest),
    });

    const cancelled = repository.cancelVoiceCall(
      voice.callUid,
      values.principalUid,
      "call_cancelled",
      transportTestTimestamp(2n),
    );
    expect(cancelled.state).toBe(VoiceCallState.CANCELLED);
    expect(repository.cancelVoiceCall(
      voice.callUid,
      values.principalUid,
      "call_cancelled",
      transportTestTimestamp(3n),
    )).toEqual(cancelled);
    expect(repository.cancelVoiceCall(
      voice.callUid,
      values.principalUid,
      "client_suspended",
      transportTestTimestamp(4n),
    )).toEqual(cancelled);
    expect(toBinary(CancelPttResponseSchema, create(CancelPttResponseSchema, { call: cancelled })))
      .not.toHaveLength(0);
  });

  test("a cancelled capture cannot create a late Dispatch", () => {
    const repository = new DurableSpaceLedgerRepository(databasePath(), () => FIXED_DATE);
    const values = foundation(repository);
    const voice = voiceFixture(values);
    repository.beginPttIdempotent(voice.capturing, voice.beginResponse, {
      principalUid: values.principalUid,
      method: "spaces.v1.VoiceService.BeginPtt",
      key: voiceCaptureIdempotencyKey(voice.clientUid, voice.captureKey),
      requestBytes: canonicalBeginPttRequestBytes(voice.beginRequest),
    });
    const committed = committedFixture(values, voice);
    repository.cancelVoiceCall(
      voice.callUid,
      values.principalUid,
      "user_cancelled",
      transportTestTimestamp(2n),
    );

    expect(() => repository.commitPttIdempotent(
      values.spaceUid,
      committed.append,
      committed.dispatchResponse,
      committed.call,
      committed.response,
      {
        principalUid: values.principalUid,
        method: "spaces.v1.VoiceService.CommitPtt",
        key: voiceCaptureIdempotencyKey(voice.clientUid, voice.captureKey),
        requestBytes: canonicalCommitPttRequestBytes(committed.request),
      },
    )).toThrow(DurableLedgerInvariantError);
    expect(repository.findDispatch(committed.dispatch.dispatchUid)).toBeUndefined();
    expect(repository.findTurnView(committed.inputTurn.turnUid)).toBeUndefined();
    expect(repository.findVoiceCall(voice.callUid)?.state).toBe(
      VoiceCallState.CANCELLED,
    );
  });
});
