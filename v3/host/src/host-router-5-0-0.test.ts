import { describe, expect, test } from "bun:test";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  ContentPartSchema,
  DispatchUsageCapsSchema,
  DispatchStatusChangedSchema,
  DispatchStatus,
  DispatchTargetSchema,
  SpaceLedgerEventSchema,
  ToolUsePartSchema,
  ImagePartSchema,
  TurnSchema,
  TurnCompletedSchema,
  TurnStartedSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateDispatchResponseSchema,
  RegenerateTurnRequestSchema,
  RegenerateTurnResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import type {
  HostRouterConfiguration,
} from "./host-router.ts";
import {
  admitHostedAgent,
  authenticate,
  createDispatchRequest,
  createSpaceRequest,
  databasePath,
  deleteSpaceRequest,
  fixture,
  regenerateTurnRequest,
  request,
  successPayload,
  timestamp,
  uid,
  updateSpaceRequest,
} from "./host-router-helpers.ts";

describe("DurableHostRouter", () => {
test("creates attributed Dispatches atomically and replays idempotency across restart", () => {
    const path = databasePath();
    const values = fixture(path);
    let spaceUid = "";
    let threadUid = "";
    let targetUid = "";
    let dispatchUid = "";
    try {
      const connection = authenticate(values.configuration, values.pair.privateKey).connection;
      const space = anyUnpack(
        successPayload(connection.handleRequest(createSpaceRequest(uid("req", 140)))),
        CreateSpaceResponseSchema,
      )!.space!;
      spaceUid = space.spaceUid;
      threadUid = space.defaultThreadUid;
      targetUid = admitHostedAgent(values.repository, spaceUid, 141).participantUid;
      const before = values.repository.lastSequence(spaceUid);
      const created = anyUnpack(successPayload(connection.handleRequest(
        createDispatchRequest(
          uid("req", 141),
          spaceUid,
          threadUid,
          [targetUid],
        ),
      )), CreateDispatchResponseSchema)!;
      dispatchUid = created.dispatch!.dispatchUid;
      expect(created.dispatch?.status).toBe(DispatchStatus.RUNNING);
      expect(created.dispatch?.targets).toHaveLength(1);
      expect(values.repository.lastSequence(spaceUid)).toBe(before + 1n);
      const snapshot = values.repository.snapshot(spaceUid);
      expect(snapshot.dispatches).toHaveLength(1);
      expect(snapshot.turns.map((turn) => [turn.participantUid, turn.status])).toEqual([
        [values.participant.participantUid, TurnStatus.COMPLETED],
        [targetUid, TurnStatus.QUEUED],
      ]);
      const replay = anyUnpack(successPayload(connection.handleRequest(
        createDispatchRequest(
          uid("req", 142),
          spaceUid,
          threadUid,
          [targetUid],
        ),
      )), CreateDispatchResponseSchema)!;
      expect(replay.dispatch?.dispatchUid).toBe(dispatchUid);
      expect(values.repository.lastSequence(spaceUid)).toBe(before + 1n);
      const conflictRequest = createDispatchRequest(
        uid("req", 143),
        spaceUid,
        threadUid,
        [],
      );
      const conflict = connection.handleRequest(conflictRequest);
      expect(conflict.response.result.case === "error" && conflict.response.result.value.code)
        .toBe(ErrorCode.INVALID_ARGUMENT);
      expect(values.repository.lastSequence(spaceUid)).toBe(before + 1n);
    } finally {
      values.repository.close();
    }

    const reopened = fixture(path);
    try {
      const connection = authenticate(
        reopened.configuration,
        reopened.pair.privateKey,
      ).connection;
      const replay = anyUnpack(successPayload(connection.handleRequest(
        createDispatchRequest(
          uid("req", 144),
          spaceUid,
          threadUid,
          [targetUid],
        ),
      )), CreateDispatchResponseSchema)!;
      expect(replay.dispatch?.dispatchUid).toBe(dispatchUid);
      expect(reopened.repository.snapshot(spaceUid).dispatches).toHaveLength(1);
    } finally {
      reopened.repository.close();
    }
  });

test("treats reordered Struct keys as the same Dispatch request across restart", () => {
    const path = databasePath();
    let spaceUid = "";
    let threadUid = "";
    let dispatchUid = "";
    const first = fixture(path);
    try {
      const connection = authenticate(first.configuration, first.pair.privateKey).connection;
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 158), "canonical-space", "Canonical"),
      )), CreateSpaceResponseSchema)!.space!;
      spaceUid = space.spaceUid;
      threadUid = space.defaultThreadUid;
      const part = create(ContentPartSchema, {
        part: {
          case: "toolUse",
          value: create(ToolUsePartSchema, {
            toolCallRef: "tool-call",
            toolName: "debug.tool",
            input: { alpha: 1, beta: 2 },
          }),
        },
      });
      dispatchUid = anyUnpack(successPayload(connection.handleRequest(
        createDispatchRequest(
          uid("req", 159),
          spaceUid,
          threadUid,
          [],
          "canonical-map",
          [part],
        ),
      )), CreateDispatchResponseSchema)!.dispatch!.dispatchUid;
    } finally {
      first.repository.close();
    }

    const reopened = fixture(path);
    try {
      const connection = authenticate(
        reopened.configuration,
        reopened.pair.privateKey,
      ).connection;
      const reordered = create(ContentPartSchema, {
        part: {
          case: "toolUse",
          value: create(ToolUsePartSchema, {
            toolCallRef: "tool-call",
            toolName: "debug.tool",
            input: { beta: 2, alpha: 1 },
          }),
        },
      });
      const replay = anyUnpack(successPayload(connection.handleRequest(
        createDispatchRequest(
          uid("req", 160),
          spaceUid,
          threadUid,
          [],
          "canonical-map",
          [reordered],
        ),
      )), CreateDispatchResponseSchema)!;
      expect(replay.dispatch?.dispatchUid).toBe(dispatchUid);
      expect(reopened.repository.snapshot(spaceUid).dispatches).toHaveLength(1);
    } finally {
      reopened.repository.close();
    }
  });

test("rejects invalid Dispatch topology and preserves legal zero-target notes", () => {
    const values = fixture();
    try {
      const connection = authenticate(values.configuration, values.pair.privateKey).connection;
      const first = anyUnpack(
        successPayload(connection.handleRequest(createSpaceRequest(
          uid("req", 145),
          "first-space",
          "First",
        ))),
        CreateSpaceResponseSchema,
      )!.space!;
      const second = anyUnpack(
        successPayload(connection.handleRequest(createSpaceRequest(
          uid("req", 146),
          "second-space",
          "Second",
        ))),
        CreateSpaceResponseSchema,
      )!.space!;
      const agent = admitHostedAgent(values.repository, first.spaceUid, 147);
      const initialHead = values.repository.lastSequence(first.spaceUid);
      const malformedBinary = connection.handleRequest(createDispatchRequest(
        uid("req", 155),
        first.spaceUid,
        first.defaultThreadUid,
        [],
        "malformed-binary",
        [create(ContentPartSchema, {
          part: { case: "image", value: create(ImagePartSchema) },
        })],
      ));
      expect(
        malformedBinary.response.result.case === "error" &&
          malformedBinary.response.result.value.code,
      ).toBe(ErrorCode.INVALID_ARGUMENT);
      const unresolvedBinary = connection.handleRequest(createDispatchRequest(
        uid("req", 156),
        first.spaceUid,
        first.defaultThreadUid,
        [],
        "unresolved-binary",
        [create(ContentPartSchema, {
          part: {
            case: "image",
            value: create(ImagePartSchema, {
              artifactUid: uid("art", 1),
              artifactVersion: 1,
              mediaType: "image/png",
              contentSha256: new Uint8Array(32).fill(1),
              sizeBytes: 1n,
            }),
          },
        })],
      ));
      expect(
        unresolvedBinary.response.result.case === "error" &&
          unresolvedBinary.response.result.value.code,
      ).toBe(ErrorCode.CAPABILITY_UNAVAILABLE);
      const invalidNested = connection.handleRequest(createDispatchRequest(
        uid("req", 157),
        first.spaceUid,
        first.defaultThreadUid,
        [],
        "invalid-nested",
        [create(ContentPartSchema, {
          part: {
            case: "toolUse",
            value: create(ToolUsePartSchema, {
              toolCallRef: "tool-call",
              toolName: "debug.tool",
              resultParts: [create(ContentPartSchema)],
            }),
          },
        })],
      ));
      expect(
        invalidNested.response.result.case === "error" &&
          invalidNested.response.result.value.code,
      ).toBe(ErrorCode.INVALID_ARGUMENT);
      expect(values.repository.lastSequence(first.spaceUid)).toBe(initialHead);
      const duplicate = connection.handleRequest(createDispatchRequest(
        uid("req", 147),
        first.spaceUid,
        first.defaultThreadUid,
        [agent.participantUid, agent.participantUid],
        "duplicate-target",
      ));
      expect(duplicate.response.result.case === "error" && duplicate.response.result.value.code)
        .toBe(ErrorCode.INVALID_ARGUMENT);
      const wrongThread = connection.handleRequest(createDispatchRequest(
        uid("req", 148),
        first.spaceUid,
        second.defaultThreadUid,
        [],
        "wrong-thread",
      ));
      expect(wrongThread.response.result.case === "error" && wrongThread.response.result.value.code)
        .toBe(ErrorCode.INVALID_ARGUMENT);
      const humanTarget = connection.handleRequest(createDispatchRequest(
        uid("req", 149),
        first.spaceUid,
        first.defaultThreadUid,
        [values.participant.participantUid],
        "human-target",
      ));
      expect(humanTarget.response.result.case === "error" && humanTarget.response.result.value.code)
        .toBe(ErrorCode.FAILED_PRECONDITION);
      expect(values.repository.lastSequence(first.spaceUid)).toBe(initialHead);

      const note = anyUnpack(successPayload(connection.handleRequest(createDispatchRequest(
        uid("req", 160),
        first.spaceUid,
        first.defaultThreadUid,
        [],
        "zero-target-note",
      ))), CreateDispatchResponseSchema)!.dispatch!;
      expect(note.status).toBe(DispatchStatus.COMPLETED);
      expect(note.targets).toEqual([]);
      const noteProjection = values.repository.snapshot(first.spaceUid);
      expect(noteProjection.turns.at(-1)?.participantUid).toBe(
        values.participant.participantUid,
      );
      expect(noteProjection.turns.at(-1)?.status).toBe(TurnStatus.COMPLETED);
    } finally {
      values.repository.close();
    }
  });

test("regenerates terminal input Turns without rewriting history and replays exactly", () => {
    const path = databasePath();
    const values = fixture(path);
    let inputTurnUid = "";
    let agentUid = "";
    let regeneratedUid = "";
    const forcedDispatchUids: string[] = [];
    const forcedTurnUids: string[] = [];
    const baseUid = values.configuration.uid;
    const configuration = {
      ...values.configuration,
      uid: (prefix: Parameters<HostRouterConfiguration["uid"]>[0]) => {
        if (prefix === "dsp" && forcedDispatchUids.length > 0) {
          return forcedDispatchUids.shift()!;
        }
        if (prefix === "trn" && forcedTurnUids.length > 0) {
          return forcedTurnUids.shift()!;
        }
        return baseUid(prefix);
      },
    };
    try {
      const connection = authenticate(configuration, values.pair.privateKey).connection;
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 400), "regeneration-space", "Regeneration"),
      )), CreateSpaceResponseSchema)!.space!;
      const firstAgent = admitHostedAgent(values.repository, space.spaceUid, 401);
      const secondAgent = admitHostedAgent(values.repository, space.spaceUid, 402);
      agentUid = firstAgent.participantUid;
      const original = anyUnpack(successPayload(connection.handleRequest(
        createDispatchRequest(
          uid("req", 401),
          space.spaceUid,
          space.defaultThreadUid,
          [firstAgent.participantUid],
          "regeneration-original",
        ),
      )), CreateDispatchResponseSchema)!.dispatch!;
      inputTurnUid = original.inputTurnUid;
      const target = original.targets[0]!;
      const runningHead = values.repository.lastSequence(space.spaceUid);
      const runningRegeneration = connection.handleRequest(regenerateTurnRequest(
        uid("req", 412),
        original.inputTurnUid,
        [],
        "regeneration-running",
      ));
      expect(
        runningRegeneration.response.result.case === "error" &&
          runningRegeneration.response.result.value.code,
      ).toBe(ErrorCode.FAILED_PRECONDITION);
      expect(values.repository.lastSequence(space.spaceUid)).toBe(runningHead);
      const completedAt = timestamp(10n);
      const queuedTarget = values.repository.findTurnView(target.turnUid)?.turn;
      if (queuedTarget === undefined) throw new Error("target Turn missing");
      const runningTarget = clone(
        TurnSchema,
        queuedTarget,
      );
      runningTarget.status = TurnStatus.RUNNING;
      runningTarget.startedAt = timestamp(9n);
      values.repository.appendBatch(space.spaceUid, [
        {
          event: create(SpaceLedgerEventSchema, {
            event: {
              case: "turnStarted",
              value: create(TurnStartedSchema, { turn: runningTarget }),
            },
          }),
          participantUid: firstAgent.participantUid,
        },
        {
          event: create(SpaceLedgerEventSchema, {
            event: {
              case: "turnCompleted",
              value: create(TurnCompletedSchema, {
                turnUid: target.turnUid,
                completedAt,
                dispatchStatusChanged: create(DispatchStatusChangedSchema, {
                  dispatchUid: original.dispatchUid,
                  status: DispatchStatus.COMPLETED,
                  targets: [create(DispatchTargetSchema, {
                    participantUid: firstAgent.participantUid,
                    turnUid: target.turnUid,
                    turnStatus: TurnStatus.COMPLETED,
                  })],
                  completedAt,
                }),
              }),
            },
          }),
          participantUid: firstAgent.participantUid,
        },
      ]);
      const before = values.repository.lastSequence(space.spaceUid);
      const regenerated = anyUnpack(successPayload(connection.handleRequest(
        regenerateTurnRequest(
          uid("req", 402),
          original.inputTurnUid,
          [],
          "regeneration-key",
        ),
      )), RegenerateTurnResponseSchema)!.dispatch!;
      regeneratedUid = regenerated.dispatchUid;
      expect(regenerated.dispatchUid).not.toBe(original.dispatchUid);
      expect(regenerated.inputTurnUid).toBe(original.inputTurnUid);
      expect(regenerated.targets.map((value) => value.participantUid))
        .toEqual([firstAgent.participantUid]);
      expect(values.repository.lastSequence(space.spaceUid)).toBe(before + 1n);
      const snapshot = values.repository.snapshot(space.spaceUid);
      expect(snapshot.turns.filter((turn) => turn.turnUid === original.inputTurnUid))
        .toHaveLength(1);
      expect(snapshot.turns.find((turn) => turn.turnUid === original.inputTurnUid))
        .toEqual(values.repository.findTurnView(original.inputTurnUid)?.turn);
      expect(snapshot.dispatches.map((dispatch) => dispatch.dispatchUid))
        .toContain(regenerated.dispatchUid);

      const replay = anyUnpack(successPayload(connection.handleRequest(
        regenerateTurnRequest(
          uid("req", 403),
          original.inputTurnUid,
          [],
          "regeneration-key",
        ),
      )), RegenerateTurnResponseSchema)!;
      expect(replay.dispatch).toEqual(regenerated);
      expect(values.repository.lastSequence(space.spaceUid)).toBe(before + 1n);
      const conflict = connection.handleRequest(regenerateTurnRequest(
        uid("req", 404),
        original.inputTurnUid,
        [secondAgent.participantUid],
        "regeneration-key",
      ));
      expect(conflict.response.result.case === "error" && conflict.response.result.value.code)
        .toBe(ErrorCode.INVALID_ARGUMENT);
      const missingConflict = connection.handleRequest(regenerateTurnRequest(
        uid("req", 413),
        uid("trn", 999),
        [],
        "regeneration-key",
      ));
      expect(
        missingConflict.response.result.case === "error" &&
          missingConflict.response.result.value.code,
      ).toBe(ErrorCode.INVALID_ARGUMENT);
      const optionalConflict = connection.handleRequest(request(
        uid("req", 420),
        "spaces.v1.ConversationService.RegenerateTurn",
        RegenerateTurnRequestSchema,
        create(RegenerateTurnRequestSchema, {
          replyToTurnUid: original.inputTurnUid,
          idempotencyKey: "regeneration-key",
          usageCaps: create(DispatchUsageCapsSchema),
        }),
      ));
      expect(
        optionalConflict.response.result.case === "error" &&
          optionalConflict.response.result.value.code,
      ).toBe(ErrorCode.INVALID_ARGUMENT);

      forcedDispatchUids.push(original.dispatchUid, uid("dsp", 990));
      forcedTurnUids.push(uid("trn", 990), uid("trn", 991));
      const retried = anyUnpack(successPayload(connection.handleRequest(
        regenerateTurnRequest(
          uid("req", 421),
          original.inputTurnUid,
          [firstAgent.participantUid],
          "regeneration-collision-retry",
        ),
      )), RegenerateTurnResponseSchema)!.dispatch!;
      expect(retried.dispatchUid).toBe(uid("dsp", 990));
      expect(retried.targets[0]?.turnUid).toBe(uid("trn", 991));

      const beforeExhaustion = values.repository.lastSequence(space.spaceUid);
      forcedDispatchUids.push(
        original.dispatchUid,
        original.dispatchUid,
        original.dispatchUid,
        original.dispatchUid,
      );
      forcedTurnUids.push(uid("trn", 992), uid("trn", 993), uid("trn", 994), uid("trn", 995));
      const exhausted = connection.handleRequest(regenerateTurnRequest(
        uid("req", 422),
        original.inputTurnUid,
        [firstAgent.participantUid],
        "regeneration-collision-exhausted",
      ));
      expect(exhausted.response.result.case === "error" && exhausted.response.result.value.code)
        .toBe(ErrorCode.INTERNAL);
      expect(values.repository.lastSequence(space.spaceUid)).toBe(beforeExhaustion);

      const explicit = anyUnpack(successPayload(connection.handleRequest(
        regenerateTurnRequest(
          uid("req", 405),
          original.inputTurnUid,
          [secondAgent.participantUid],
          "regeneration-explicit",
        ),
      )), RegenerateTurnResponseSchema)!.dispatch!;
      expect(explicit.targets.map((value) => value.participantUid))
        .toEqual([secondAgent.participantUid]);
      const originalAgain = anyUnpack(successPayload(connection.handleRequest(
        regenerateTurnRequest(
          uid("req", 406),
          original.inputTurnUid,
          [],
          "regeneration-original-again",
        ),
      )), RegenerateTurnResponseSchema)!.dispatch!;
      expect(originalAgain.targets.map((value) => value.participantUid))
        .toEqual([firstAgent.participantUid]);

      const agentTurnRejected = connection.handleRequest(regenerateTurnRequest(
        uid("req", 407),
        target.turnUid,
        [],
        "regeneration-agent-turn",
      ));
      expect(
        agentTurnRejected.response.result.case === "error" &&
          agentTurnRejected.response.result.value.code,
      ).toBe(ErrorCode.INVALID_ARGUMENT);

      const note = anyUnpack(successPayload(connection.handleRequest(
        createDispatchRequest(
          uid("req", 408),
          space.spaceUid,
          space.defaultThreadUid,
          [],
          "regeneration-note",
        ),
      )), CreateDispatchResponseSchema)!.dispatch!;
      const regeneratedNote = anyUnpack(successPayload(connection.handleRequest(
        regenerateTurnRequest(
          uid("req", 409),
          note.inputTurnUid,
          [],
          "regeneration-note-key",
        ),
      )), RegenerateTurnResponseSchema)!.dispatch!;
      expect(regeneratedNote.status).toBe(DispatchStatus.COMPLETED);
      expect(regeneratedNote.targets).toEqual([]);

      const otherWriter = fixture(path, 500);
      try {
        otherWriter.repository.admitParticipant(space.spaceUid, otherWriter.participant);
        let foreignUid = 800;
        const otherConnection = authenticate(
          {
            ...otherWriter.configuration,
            uid: (prefix) => uid(prefix, foreignUid++),
          },
          otherWriter.pair.privateKey,
        ).connection;
        const crossActor = anyUnpack(successPayload(otherConnection.handleRequest(
          regenerateTurnRequest(
            uid("req", 499),
            original.inputTurnUid,
            [secondAgent.participantUid],
            "regeneration-cross-actor",
          ),
        )), RegenerateTurnResponseSchema)!.dispatch!;
        expect(crossActor.inputTurnUid).toBe(original.inputTurnUid);
        expect(values.repository.findTurnView(original.inputTurnUid)?.turn?.participantUid)
          .toBe(values.participant.participantUid);
        expect(values.repository.replay(space.spaceUid).at(-1)?.participantUid)
          .toBe(otherWriter.participant.participantUid);
      } finally {
        otherWriter.repository.close();
      }

      const deletedSpace = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 414), "deleted-regeneration", "Deleted replay"),
      )), CreateSpaceResponseSchema)!.space!;
      const deletedNote = anyUnpack(successPayload(connection.handleRequest(
        createDispatchRequest(
          uid("req", 415),
          deletedSpace.spaceUid,
          deletedSpace.defaultThreadUid,
          [],
          "deleted-regeneration-note",
        ),
      )), CreateDispatchResponseSchema)!.dispatch!;
      const beforeDelete = anyUnpack(successPayload(connection.handleRequest(
        regenerateTurnRequest(
          uid("req", 416),
          deletedNote.inputTurnUid,
          [],
          "deleted-regeneration-key",
        ),
      )), RegenerateTurnResponseSchema)!;
      expect(connection.handleRequest(updateSpaceRequest(
        uid("req", 417),
        deletedSpace.spaceUid,
        { status: SpaceStatus.ARCHIVED },
      )).response.result.case).toBe("payload");
      const archivedHead = values.repository.lastSequence(deletedSpace.spaceUid);
      const archivedFresh = connection.handleRequest(regenerateTurnRequest(
        uid("req", 423),
        deletedNote.inputTurnUid,
        [],
        "archived-fresh-regeneration",
      ));
      expect(
        archivedFresh.response.result.case === "error" &&
          archivedFresh.response.result.value.code,
      ).toBe(ErrorCode.FAILED_PRECONDITION);
      expect(values.repository.lastSequence(deletedSpace.spaceUid)).toBe(archivedHead);
      expect(connection.handleRequest(deleteSpaceRequest(
        uid("req", 418),
        deletedSpace.spaceUid,
        "deleted-regeneration-delete",
      )).response.result.case).toBe("payload");
      const afterDelete = anyUnpack(successPayload(connection.handleRequest(
        regenerateTurnRequest(
          uid("req", 419),
          deletedNote.inputTurnUid,
          [],
          "deleted-regeneration-key",
        ),
      )), RegenerateTurnResponseSchema)!;
      expect(afterDelete).toEqual(beforeDelete);

      values.authorization.deniedSpaceUids.add(space.spaceUid);
      const deniedReplay = connection.handleRequest(regenerateTurnRequest(
        uid("req", 410),
        original.inputTurnUid,
        [],
        "regeneration-key",
      ));
      expect(
        deniedReplay.response.result.case === "error" &&
          deniedReplay.response.result.value.code,
      ).toBe(ErrorCode.PERMISSION_DENIED);
    } finally {
      values.repository.close();
    }

    const reopened = fixture(path);
    try {
      const connection = authenticate(
        reopened.configuration,
        reopened.pair.privateKey,
      ).connection;
      const replay = anyUnpack(successPayload(connection.handleRequest(
        regenerateTurnRequest(
          uid("req", 411),
          inputTurnUid,
          [],
          "regeneration-key",
        ),
      )), RegenerateTurnResponseSchema)!;
      expect(replay.dispatch?.dispatchUid).toBe(regeneratedUid);
      expect(reopened.repository.findDispatch(regeneratedUid)?.inputTurnUid)
        .toBe(inputTurnUid);
      expect(reopened.repository.findParticipant(agentUid)).toBeDefined();
    } finally {
      reopened.repository.close();
    }
  });
});
