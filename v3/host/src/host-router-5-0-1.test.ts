import { describe, expect, test } from "bun:test";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  AnnotationKind,
  AnnotationSchema,
  DispatchStatusChangedSchema,
  DispatchStatus,
  DispatchTargetSchema,
  GrantLevel as GrantLevelValue,
  UsageCapsSchema,
  SpaceLedgerEventSchema,
  TurnSchema,
  TurnCompletedSchema,
  TurnStartedSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateDispatchResponseSchema,
  ListAnnotationsRequestSchema,
  ListAnnotationsResponseSchema,
  RegenerateTurnResponseSchema,
  SetAnnotationResponseSchema,
  SetReadCursorResponseSchema,
  ListReadCursorsResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  HumanAttention,
} from "../../sdk/ts/src/gen/spaces/v1/attention_types_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  BudgetDraftSchema,
  CreateBudgetRequestSchema,
  CreateBudgetResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BudgetScopeSchema,
  BudgetWindowKind,
  BudgetWindowSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  FIXED_DATE,
  admitHostedAgent,
  authenticate,
  createDispatchRequest,
  createSpaceRequest,
  databasePath,
  enableAskCapability,
  enableBudgetCapability,
  fixture,
  listReadCursorsRequest,
  regenerateTurnRequest,
  reportPresenceRequest,
  request,
  setAnnotationRequest,
  setReadCursorRequest,
  successPayload,
  timestamp,
  uid,
  updateSpaceRequest,
} from "./host-router-helpers.ts";

describe("DurableHostRouter", () => {
test("routes Budget-blocked RegenerateTurn with immutable input and exact response replay", () => {
    const values = fixture(undefined, 1, () => FIXED_DATE, true);
    enableBudgetCapability(values);
    enableAskCapability(values);
    try {
      const connection = authenticate(
        values.configuration,
        values.pair.privateKey,
      ).connection;
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 430), "budget-regeneration"),
      )), CreateSpaceResponseSchema)!.space!;
      const target = admitHostedAgent(values.repository, space.spaceUid, 430);
      admitHostedAgent(values.repository, space.spaceUid, 900);
      const original = anyUnpack(successPayload(connection.handleRequest(
        createDispatchRequest(
          uid("req", 431),
          space.spaceUid,
          space.defaultThreadUid,
          [target.participantUid],
          "budget-regeneration-original",
        ),
      )), CreateDispatchResponseSchema)!.dispatch!;
      const originalTarget = values.repository.findTurnView(
        original.targets[0]!.turnUid,
      )!.turn!;
      const runningTarget = clone(TurnSchema, originalTarget);
      runningTarget.status = TurnStatus.RUNNING;
      runningTarget.startedAt = timestamp(1n);
      values.repository.appendBatch(space.spaceUid, [
        {
          participantUid: target.participantUid,
          event: create(SpaceLedgerEventSchema, {
            event: {
              case: "turnStarted",
              value: create(TurnStartedSchema, { turn: runningTarget }),
            },
          }),
        },
        {
          participantUid: target.participantUid,
          event: create(SpaceLedgerEventSchema, {
            event: {
              case: "turnCompleted",
              value: create(TurnCompletedSchema, {
                turnUid: originalTarget.turnUid,
                completedAt: timestamp(2n),
                dispatchStatusChanged: create(DispatchStatusChangedSchema, {
                  dispatchUid: original.dispatchUid,
                  status: DispatchStatus.COMPLETED,
                  targets: [create(DispatchTargetSchema, {
                    participantUid: target.participantUid,
                    turnUid: originalTarget.turnUid,
                    turnStatus: TurnStatus.COMPLETED,
                  })],
                  completedAt: timestamp(2n),
                }),
              }),
            },
          }),
        },
      ]);
      anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 432),
        "spaces.v1.BudgetService.CreateBudget",
        CreateBudgetRequestSchema,
        create(CreateBudgetRequestSchema, {
          budget: create(BudgetDraftSchema, {
            displayName: "Regeneration budget",
            scope: create(BudgetScopeSchema, {
              container: { case: "spaceUid", value: space.spaceUid },
              participantUid: target.participantUid,
              providerRef: "provider.test",
              modelRef: "model.test",
            }),
            window: create(BudgetWindowSchema, {
              kind: BudgetWindowKind.LIFETIME,
            }),
            caps: create(UsageCapsSchema, { maximumTokenCount: 50n }),
          }),
          idempotencyKey: "budget-regeneration-limit",
        }),
      ))), CreateBudgetResponseSchema);

      const before = values.repository.lastSequence(space.spaceUid);
      const blocked = anyUnpack(successPayload(connection.handleRequest(
        regenerateTurnRequest(
          uid("req", 433),
          original.inputTurnUid,
          [],
          "budget-regeneration-key",
        ),
      )), RegenerateTurnResponseSchema)!.dispatch!;
      expect(blocked.status).toBe(DispatchStatus.BLOCKED);
      expect(blocked.inputTurnUid).toBe(original.inputTurnUid);
      expect(blocked.targets.map((entry) => entry.participantUid))
        .toEqual([target.participantUid]);
      expect(
        values.repository.snapshot(space.spaceUid).turns
          .filter((turn) => turn.turnUid === original.inputTurnUid),
      ).toHaveLength(1);
      expect(
        values.repository.replay(space.spaceUid, before + 1n)
          .map((envelope) =>
            envelope.event.case === "ledger"
              ? envelope.event.value.event.case
              : envelope.event.case
          ),
      ).toEqual(["dispatchCreated", "askRaised", "dispatchStatusChanged"]);

      const head = values.repository.lastSequence(space.spaceUid);
      const replay = anyUnpack(successPayload(connection.handleRequest(
        regenerateTurnRequest(
          uid("req", 434),
          original.inputTurnUid,
          [],
          "budget-regeneration-key",
        ),
      )), RegenerateTurnResponseSchema)!.dispatch!;
      expect(replay).toEqual(blocked);
      expect(values.repository.lastSequence(space.spaceUid)).toBe(head);
    } finally {
      values.repository.close();
    }
  });

test("mutates shared PINs and actor-owned reactions as one lossless transaction", () => {
    const values = fixture();
    try {
      const connection = authenticate(values.configuration, values.pair.privateKey).connection;
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 420), "annotation-space", "Annotations"),
      )), CreateSpaceResponseSchema)!.space!;
      const note = anyUnpack(successPayload(connection.handleRequest(
        createDispatchRequest(
          uid("req", 421),
          space.spaceUid,
          space.defaultThreadUid,
          [],
          "annotation-note",
        ),
      )), CreateDispatchResponseSchema)!.dispatch!;
      const before = values.repository.lastSequence(space.spaceUid);
      const pinned = anyUnpack(successPayload(connection.handleRequest(
        setAnnotationRequest(
          uid("req", 422),
          note.inputTurnUid,
          AnnotationKind.PIN,
          true,
        ),
      )), SetAnnotationResponseSchema)!;
      expect(pinned.annotations).toHaveLength(1);
      expect(pinned.annotations[0]?.participantUid)
        .toBe(values.participant.participantUid);
      expect(values.repository.lastSequence(space.spaceUid)).toBe(before + 1n);
      const pin = clone(AnnotationSchema, pinned.annotations[0]!);

      const noOp = anyUnpack(successPayload(connection.handleRequest(
        setAnnotationRequest(
          uid("req", 423),
          note.inputTurnUid,
          AnnotationKind.PIN,
          true,
        ),
      )), SetAnnotationResponseSchema)!;
      expect(noOp.annotations).toEqual([pin]);
      expect(values.repository.lastSequence(space.spaceUid)).toBe(before + 1n);

      const reaction = anyUnpack(successPayload(connection.handleRequest(
        setAnnotationRequest(
          uid("req", 424),
          note.inputTurnUid,
          AnnotationKind.REACTION,
          true,
          "reviewed ✅",
        ),
      )), SetAnnotationResponseSchema)!;
      expect(reaction.annotations.map((annotation) => annotation.kind))
        .toEqual([AnnotationKind.PIN, AnnotationKind.REACTION]);
      expect(reaction.annotations[1]?.reaction).toBe("reviewed ✅");
      const reactionRow = clone(AnnotationSchema, reaction.annotations[1]!);
      expect(values.repository.findTurnView(note.inputTurnUid)?.annotations)
        .toEqual(reaction.annotations);

      const clearedReaction = anyUnpack(successPayload(connection.handleRequest(
        setAnnotationRequest(
          uid("req", 425),
          note.inputTurnUid,
          AnnotationKind.REACTION,
          false,
          "reviewed ✅",
        ),
      )), SetAnnotationResponseSchema)!;
      expect(clearedReaction.annotations).toEqual([pin]);
      const clearEnvelope = values.repository.replay(space.spaceUid).at(-1)!;
      expect(clearEnvelope.participantUid).toBe(values.participant.participantUid);
      expect(clearEnvelope.event.case).toBe("ledger");
      const clearEvent = clearEnvelope.event.case === "ledger"
        ? clearEnvelope.event.value.event
        : undefined;
      expect(clearEvent?.case).toBe("annotationChanged");
      expect(clearEvent?.case === "annotationChanged"
        ? clearEvent.value.annotation
        : undefined).toEqual(reactionRow);
      expect(clearEvent?.case === "annotationChanged"
        ? clearEvent.value.active
        : undefined).toBe(false);
      const afterClear = values.repository.lastSequence(space.spaceUid);
      expect(anyUnpack(successPayload(connection.handleRequest(
        setAnnotationRequest(
          uid("req", 426),
          note.inputTurnUid,
          AnnotationKind.REACTION,
          false,
          "reviewed ✅",
        ),
      )), SetAnnotationResponseSchema)!.annotations).toEqual([pin]);
      expect(values.repository.lastSequence(space.spaceUid)).toBe(afterClear);

      for (const invalid of [
        setAnnotationRequest(
          uid("req", 427),
          note.inputTurnUid,
          AnnotationKind.PIN,
          true,
          "x",
        ),
        setAnnotationRequest(
          uid("req", 428),
          note.inputTurnUid,
          AnnotationKind.REACTION,
          true,
        ),
        setAnnotationRequest(
          uid("req", 429),
          note.inputTurnUid,
          AnnotationKind.UNSPECIFIED,
          true,
        ),
      ]) {
        const result = connection.handleRequest(invalid);
        expect(result.response.result.case === "error" && result.response.result.value.code)
          .toBe(ErrorCode.INVALID_ARGUMENT);
      }
      expect(values.repository.lastSequence(space.spaceUid)).toBe(afterClear);

      anyUnpack(successPayload(connection.handleRequest(setAnnotationRequest(
        uid("req", 433),
        note.inputTurnUid,
        AnnotationKind.REACTION,
        true,
        "\u{10000}",
      ))), SetAnnotationResponseSchema);
      const unicodeOrdered = anyUnpack(successPayload(connection.handleRequest(
        setAnnotationRequest(
          uid("req", 434),
          note.inputTurnUid,
          AnnotationKind.REACTION,
          true,
          "\ue000",
        ),
      )), SetAnnotationResponseSchema)!;
      expect(unicodeOrdered.annotations.map((annotation) => annotation.reaction ?? "PIN"))
        .toEqual(["PIN", "\ue000", "\u{10000}"]);
      const listedUnicode = anyUnpack(successPayload(connection.handleRequest(request(
        uid("req", 435),
        "spaces.v1.ConversationService.ListAnnotations",
        ListAnnotationsRequestSchema,
        create(ListAnnotationsRequestSchema, {
          spaceUid: space.spaceUid,
          turnUid: note.inputTurnUid,
        }),
      ))), ListAnnotationsResponseSchema)!;
      expect(listedUnicode.annotations).toEqual(unicodeOrdered.annotations);
      expect(values.repository.conversationAt(
        space.spaceUid,
        values.repository.lastSequence(space.spaceUid),
      ).annotations).toEqual(unicodeOrdered.annotations);
      for (const [requestNumber, value] of [
        [436, "\u{10000}"],
        [437, "\ue000"],
      ] as const) {
        connection.handleRequest(setAnnotationRequest(
          uid("req", requestNumber),
          note.inputTurnUid,
          AnnotationKind.REACTION,
          false,
          value,
        ));
      }

      values.authorization.deniedSpaceUids.add(space.spaceUid);
      const denied = connection.handleRequest(setAnnotationRequest(
        uid("req", 430),
        note.inputTurnUid,
        AnnotationKind.PIN,
        false,
      ));
      expect(denied.response.result.case === "error" && denied.response.result.value.code)
        .toBe(ErrorCode.PERMISSION_DENIED);
      values.authorization.deniedSpaceUids.delete(space.spaceUid);
      const afterUnicodeClear = values.repository.lastSequence(space.spaceUid);
      expect(afterUnicodeClear).toBe(afterClear + 4n);

      const otherWriter = create(ParticipantSchema, {
        participantUid: uid("prt", 431),
        kind: ParticipantKind.HUMAN,
        displayName: "Other writer",
        principalUid: uid("pri", 431),
        createdAt: timestamp(20n),
      });
      values.repository.admitParticipant(space.spaceUid, otherWriter);
      const clearedPin = values.repository.setAnnotation(
        note.inputTurnUid,
        AnnotationKind.PIN,
        false,
        undefined,
        otherWriter.participantUid,
        new Date(FIXED_DATE.getTime() + 20_000),
      );
      expect(clearedPin.response.annotations).toEqual([]);
      expect(clearedPin.envelope?.participantUid).toBe(otherWriter.participantUid);
      expect(
        clearedPin.envelope?.event.case === "ledger" &&
          clearedPin.envelope.event.value.event.case === "annotationChanged"
          ? clearedPin.envelope.event.value.event.value.annotation
          : undefined,
      ).toEqual(pin);

      const archived = connection.handleRequest(updateSpaceRequest(
        uid("req", 431),
        space.spaceUid,
        { status: SpaceStatus.ARCHIVED },
      ));
      expect(archived.response.result.case).toBe("payload");
      const archivedMutation = connection.handleRequest(setAnnotationRequest(
        uid("req", 432),
        note.inputTurnUid,
        AnnotationKind.PIN,
        true,
      ));
      expect(
        archivedMutation.response.result.case === "error" &&
          archivedMutation.response.result.value.code,
      ).toBe(ErrorCode.FAILED_PRECONDITION);
    } finally {
      values.repository.close();
    }
  });

test("persists participant-derived ReadCursors with monotonic stable pagination", () => {
    const path = databasePath();
    let values = fixture(path);
    let spaceUid = "";
    let threadUid = "";
    let effectiveTimestampSeconds = 0n;
    let effectiveTimestampNanos = 0;
    try {
      const connection = authenticate(values.configuration, values.pair.privateKey).connection;
      const space = anyUnpack(successPayload(connection.handleRequest(
        createSpaceRequest(uid("req", 450), "cursor-space", "Read cursors"),
      )), CreateSpaceResponseSchema)!.space!;
      spaceUid = space.spaceUid;
      threadUid = space.defaultThreadUid;
      values.authorization.deniedLevels.add(GrantLevelValue.WRITE);
      const deniedWrite = connection.handleRequest(setReadCursorRequest(
        uid("req", 449),
        space.spaceUid,
        threadUid,
        0n,
      ));
      expect(
        deniedWrite.response.result.case === "error" &&
          deniedWrite.response.result.value.code,
      ).toBe(ErrorCode.PERMISSION_DENIED);
      expect(values.repository.listReadCursors(space.spaceUid)).toEqual([]);
      values.authorization.deniedLevels.clear();
      const before = values.repository.attentionSequence();
      const zero = anyUnpack(successPayload(connection.handleRequest(
        setReadCursorRequest(uid("req", 451), space.spaceUid, threadUid, 0n),
      )), SetReadCursorResponseSchema)!.cursor!;
      expect(zero.participantUid).toBe(values.participant.participantUid);
      expect(zero.seenSeq).toBe(0n);
      expect(values.repository.attentionSequence()).toBe(before + 1n);
      effectiveTimestampSeconds = zero.updatedAt?.seconds ?? 0n;
      effectiveTimestampNanos = zero.updatedAt?.nanos ?? 0;

      const lower = anyUnpack(successPayload(connection.handleRequest(
        setReadCursorRequest(uid("req", 452), space.spaceUid, threadUid, 0n),
      )), SetReadCursorResponseSchema)!.cursor!;
      expect(lower).toEqual(zero);
      expect(values.repository.attentionSequence()).toBe(before + 1n);
      const advanced = anyUnpack(successPayload(connection.handleRequest(
        setReadCursorRequest(uid("req", 453), space.spaceUid, threadUid, 1n),
      )), SetReadCursorResponseSchema)!.cursor!;
      expect(advanced.seenSeq).toBe(1n);
      expect(advanced.updatedAt?.seconds).toBe(effectiveTimestampSeconds);
      expect(advanced.updatedAt?.nanos).toBe(effectiveTimestampNanos);
      expect(values.repository.attentionSequence()).toBe(before + 2n);

      const future = connection.handleRequest(setReadCursorRequest(
        uid("req", 454),
        space.spaceUid,
        threadUid,
        2n,
      ));
      expect(future.response.result.case === "error" && future.response.result.value.code)
        .toBe(ErrorCode.INVALID_ARGUMENT);
      const clientless = connection.handleRequest(reportPresenceRequest(
        uid("req", 455),
        HumanAttention.ACTIVE,
      ));
      expect(
        clientless.response.result.case === "error" &&
          clientless.response.result.value.code,
      ).toBe(ErrorCode.FAILED_PRECONDITION);

      const other = create(ParticipantSchema, {
        participantUid: uid("prt", 900),
        kind: ParticipantKind.HUMAN,
        displayName: "Other human",
        principalUid: uid("pri", 900),
        createdAt: timestamp(30n),
      });
      values.repository.admitParticipant(space.spaceUid, other);
      values.repository.setReadCursor(
        space.spaceUid,
        threadUid,
        other.participantUid,
        0n,
      );
      const firstPage = anyUnpack(successPayload(connection.handleRequest(
        listReadCursorsRequest(uid("req", 456), space.spaceUid, undefined, 1),
      )), ListReadCursorsResponseSchema)!;
      expect(firstPage.cursors).toHaveLength(1);
      expect(firstPage.nextCursor).toBeDefined();
      values.repository.setReadCursor(
        space.spaceUid,
        threadUid,
        other.participantUid,
        1n,
      );
      const secondPage = anyUnpack(successPayload(connection.handleRequest(
        listReadCursorsRequest(
          uid("req", 457),
          space.spaceUid,
          undefined,
          1,
          firstPage.nextCursor,
        ),
      )), ListReadCursorsResponseSchema)!;
      expect(secondPage.cursors).toHaveLength(1);
      expect(secondPage.cursors[0]?.participantUid)
        .not.toBe(firstPage.cursors[0]?.participantUid);
      expect(secondPage.nextCursor).toBeUndefined();

      values.authorization.deniedLevels.add(GrantLevelValue.READ);
      const deniedRead = connection.handleRequest(
        listReadCursorsRequest(uid("req", 448), space.spaceUid),
      );
      expect(
        deniedRead.response.result.case === "error" &&
          deniedRead.response.result.value.code,
      ).toBe(ErrorCode.PERMISSION_DENIED);
      values.authorization.deniedLevels.clear();

      const wrongFilter = connection.handleRequest(listReadCursorsRequest(
        uid("req", 458),
        space.spaceUid,
        threadUid,
        1,
        firstPage.nextCursor,
      ));
      expect(
        wrongFilter.response.result.case === "error" &&
          wrongFilter.response.result.value.code,
      ).toBe(ErrorCode.INVALID_ARGUMENT);
      expect(connection.handleRequest(updateSpaceRequest(
        uid("req", 459),
        space.spaceUid,
        { status: SpaceStatus.ARCHIVED },
      )).response.result.case).toBe("payload");
      const archivedWrite = connection.handleRequest(setReadCursorRequest(
        uid("req", 460),
        space.spaceUid,
        threadUid,
        1n,
      ));
      expect(
        archivedWrite.response.result.case === "error" &&
          archivedWrite.response.result.value.code,
      ).toBe(ErrorCode.FAILED_PRECONDITION);
      expect(anyUnpack(successPayload(connection.handleRequest(
        listReadCursorsRequest(uid("req", 461), space.spaceUid),
      )), ListReadCursorsResponseSchema)!.cursors).toHaveLength(2);
    } finally {
      values.repository.close();
    }

    values = fixture(path);
    try {
      const connection = authenticate(values.configuration, values.pair.privateKey).connection;
      const listed = anyUnpack(successPayload(connection.handleRequest(
        listReadCursorsRequest(uid("req", 462), spaceUid, threadUid),
      )), ListReadCursorsResponseSchema)!;
      expect(listed.cursors.map((cursor) => cursor.seenSeq)).toEqual([1n, 1n]);
      expect(listed.cursors[0]?.updatedAt?.seconds).toBe(effectiveTimestampSeconds);
      expect(listed.cursors[0]?.updatedAt?.nanos).toBe(effectiveTimestampNanos);
    } finally {
      values.repository.close();
    }
  });
});
