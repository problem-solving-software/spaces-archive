import { clone, create } from "@bufbuild/protobuf";
import type { Annotation } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnnotationChangedSchema,
  AnnotationKind,
  AnnotationSchema,
  DispatchCreatedSchema,
  DispatchSchema,
  DispatchStatus,
  ReadCursorSchema,
  SpaceLedgerEventSchema,
  ThreadUpdatedSchema,
  TurnSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateDispatchRequestSchema,
  CreateDispatchResponseSchema,
  ListAnnotationsRequestSchema,
  ListAnnotationsResponseSchema,
  ListReadCursorsRequestSchema,
  ListReadCursorsResponseSchema,
  SetAnnotationRequestSchema,
  SetAnnotationResponseSchema,
  SetReadCursorRequestSchema,
  SetReadCursorResponseSchema,
  UpdateThreadRequestSchema,
  UpdateThreadResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { canonicalCreateDispatchRequestBytes } from "../../shared/ts/create-dispatch-identity.ts";
import {
  deterministicTimestamp,
  FakeHostSession,
  METHODS,
  protocolError,
} from "./fake-host-session.ts";

export class FakeHostConversation extends FakeHostSession {
  protected createDispatch(input: ReturnType<typeof create<typeof CreateDispatchRequestSchema>>) {
    const space = this.spaces.get(input.spaceUid);
    const thread = this.threads.get(input.threadUid);
    if (space === undefined || thread?.spaceUid !== input.spaceUid) {
      return protocolError(ErrorCode.INVALID_ARGUMENT, "Space and Thread must exist and match");
    }
    if (input.idempotencyKey === "" || input.parts.length === 0 ||
      input.targetParticipantUids.length !== 0) {
      return protocolError(ErrorCode.INVALID_ARGUMENT,
        "fake conformance dispatch requires a non-empty zero-target note");
    }
    const requestBytes = canonicalCreateDispatchRequestBytes(input);
    const journalKey = `${this.principal.principalUid}\u0000${METHODS.createDispatch}\u0000${input.idempotencyKey}`;
    const replay = this.dispatchCreateRequests.get(journalKey);
    if (replay !== undefined) {
      if (!Buffer.from(replay[0]).equals(Buffer.from(requestBytes))) {
        return protocolError(ErrorCode.INVALID_ARGUMENT,
          "idempotency_key was already used with a different request");
      }
      return clone(CreateDispatchResponseSchema, replay[1]);
    }
    const dispatchUid = this.nextUid("dsp");
    const turnUid = this.nextUid("trn");
    const at = deterministicTimestamp(this.uidCounter);
    const turn = create(TurnSchema, {
      turnUid,
      spaceUid: input.spaceUid,
      threadUid: input.threadUid,
      participantUid: this.creatorParticipant.participantUid,
      dispatchUid,
      rootTurnUid: turnUid,
      status: TurnStatus.COMPLETED,
      parts: input.parts,
      createdAt: at,
      completedAt: at,
    });
    const dispatch = create(DispatchSchema, {
      dispatchUid,
      spaceUid: input.spaceUid,
      threadUid: input.threadUid,
      inputTurnUid: turnUid,
      status: DispatchStatus.COMPLETED,
      createdAt: at,
      completedAt: at,
    });
    this.turns.set(turnUid, turn);
    this.dispatches.set(dispatchUid, dispatch);
    this.appendSpaceLedgerEvent(input.spaceUid, create(SpaceLedgerEventSchema, {
      event: { case: "dispatchCreated", value: create(DispatchCreatedSchema, {
        dispatch,
        inputTurn: turn,
      }) },
    }));
    const response = create(CreateDispatchResponseSchema, {
      dispatch: clone(DispatchSchema, dispatch),
    });
    this.dispatchCreateRequests.set(journalKey,
      [requestBytes, clone(CreateDispatchResponseSchema, response)]);
    return response;
  }

  protected annotationKey(turnUid: string, kind: AnnotationKind, reaction?: string): string {
    return `${turnUid}\u0000${kind}\u0000${
      kind === AnnotationKind.REACTION ? this.creatorParticipant.participantUid : ""
    }\u0000${reaction ?? ""}`;
  }

  protected annotationsForTurn(turnUid: string): Annotation[] {
    return [...this.annotations.values()]
      .filter((annotation) => annotation.turnUid === turnUid)
      .sort((left, right) => Buffer.compare(
        Buffer.from(this.annotationKey(left.turnUid, left.kind, left.reaction)),
        Buffer.from(this.annotationKey(right.turnUid, right.kind, right.reaction)),
      ))
      .map((annotation) => clone(AnnotationSchema, annotation));
  }

  protected setAnnotation(input: ReturnType<typeof create<typeof SetAnnotationRequestSchema>>) {
    const turn = this.turns.get(input.turnUid);
    if (turn === undefined) return protocolError(ErrorCode.NOT_FOUND, "turn does not exist");
    if ((input.kind === AnnotationKind.PIN && input.reaction !== undefined) ||
      (input.kind === AnnotationKind.REACTION && (!input.reaction || input.reaction.length === 0)) ||
      input.kind === AnnotationKind.UNSPECIFIED) {
      return protocolError(ErrorCode.INVALID_ARGUMENT, "annotation kind/reaction mismatch");
    }
    const key = this.annotationKey(input.turnUid, input.kind, input.reaction);
    const existing = this.annotations.get(key);
    if (input.active && existing === undefined) {
      const annotation = create(AnnotationSchema, {
        turnUid: input.turnUid,
        kind: input.kind,
        participantUid: this.creatorParticipant.participantUid,
        reaction: input.reaction,
        createdAt: deterministicTimestamp(this.uidCounter + 1n),
      });
      this.annotations.set(key, annotation);
      this.appendSpaceLedgerEvent(turn.spaceUid, create(SpaceLedgerEventSchema, {
        event: { case: "annotationChanged", value: create(AnnotationChangedSchema, {
          annotation,
          active: true,
        }) },
      }));
    } else if (!input.active && existing !== undefined) {
      this.annotations.delete(key);
      this.appendSpaceLedgerEvent(turn.spaceUid, create(SpaceLedgerEventSchema, {
        event: { case: "annotationChanged", value: create(AnnotationChangedSchema, {
          annotation: existing,
          active: false,
        }) },
      }));
    }
    return create(SetAnnotationResponseSchema, {
      annotations: this.annotationsForTurn(input.turnUid),
    });
  }

  protected listAnnotations(input: ReturnType<typeof create<typeof ListAnnotationsRequestSchema>>) {
    if (!this.spaces.has(input.spaceUid)) {
      return protocolError(ErrorCode.NOT_FOUND, "space does not exist");
    }
    const annotations = [...this.annotations.values()].filter((annotation) => {
      const turn = this.turns.get(annotation.turnUid);
      return turn?.spaceUid === input.spaceUid &&
        (input.turnUid === undefined || annotation.turnUid === input.turnUid) &&
        (input.kind === undefined || annotation.kind === input.kind) &&
        (input.participantUid === undefined || annotation.participantUid === input.participantUid);
    });
    return create(ListAnnotationsResponseSchema, {
      annotations,
      asOfSeq: BigInt(this.ledgers.get(input.spaceUid)?.length ?? 0),
    });
  }

  protected updateThread(input: ReturnType<typeof create<typeof UpdateThreadRequestSchema>>) {
    const thread = this.threads.get(input.threadUid);
    if (thread === undefined) return protocolError(ErrorCode.NOT_FOUND, "thread does not exist");
    if (input.status === undefined && input.title === undefined) {
      return protocolError(ErrorCode.INVALID_ARGUMENT, "update is empty");
    }
    if (input.status !== undefined) thread.status = input.status;
    if (input.title !== undefined) thread.title = input.title;
    thread.updatedAt = deterministicTimestamp(this.uidCounter + 1n);
    this.appendSpaceLedgerEvent(thread.spaceUid, create(SpaceLedgerEventSchema, {
      event: { case: "threadUpdated", value: create(ThreadUpdatedSchema, { thread }) },
    }));
    return create(UpdateThreadResponseSchema, { thread });
  }

  protected setReadCursor(input: ReturnType<typeof create<typeof SetReadCursorRequestSchema>>) {
    const thread = this.threads.get(input.threadUid);
    const ledger = this.ledgers.get(input.spaceUid);
    if (thread?.spaceUid !== input.spaceUid || ledger === undefined) {
      return protocolError(ErrorCode.INVALID_ARGUMENT, "Space and Thread must exist and match");
    }
    if (input.seenSeq > BigInt(ledger.length)) {
      return protocolError(ErrorCode.INVALID_ARGUMENT, "seen_seq is beyond stream high-water");
    }
    const key = `${this.creatorParticipant.participantUid}\u0000${input.threadUid}`;
    const existing = this.readCursors.get(key);
    if (existing === undefined || input.seenSeq > existing.seenSeq) {
      const cursor = create(ReadCursorSchema, {
        participantUid: this.creatorParticipant.participantUid,
        spaceUid: input.spaceUid,
        threadUid: input.threadUid,
        seenSeq: input.seenSeq,
        updatedAt: deterministicTimestamp(this.uidCounter + BigInt(ledger.length)),
      });
      this.readCursors.set(key, cursor);
    }
    return create(SetReadCursorResponseSchema, {
      cursor: clone(ReadCursorSchema, this.readCursors.get(key)!),
    });
  }

  protected listReadCursors(input: ReturnType<typeof create<typeof ListReadCursorsRequestSchema>>) {
    if (!this.spaces.has(input.spaceUid)) {
      return protocolError(ErrorCode.NOT_FOUND, "space does not exist");
    }
    const cursors = [...this.readCursors.values()]
      .filter((cursor) => cursor.spaceUid === input.spaceUid &&
        (input.threadUid === undefined || cursor.threadUid === input.threadUid))
      .sort((left, right) => `${left.participantUid}\u0000${left.threadUid}`
        .localeCompare(`${right.participantUid}\u0000${right.threadUid}`));
    return create(ListReadCursorsResponseSchema, { cursors });
  }
}
