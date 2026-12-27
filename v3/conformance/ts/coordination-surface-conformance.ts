import {
  create,
  equals,
  fromBinary,
  toBinary,
  type DescMessage,
  type MessageShape,
} from "@bufbuild/protobuf";
import { anyPack, anyUnpack } from "@bufbuild/protobuf/wkt";
import {
  AnnotationKind,
  ContentPartSchema,
  TextPartSchema,
  ToolUsePartSchema,
  ThreadStatus,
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
import {
  CreateSpaceRequestSchema,
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  RequestSchema,
  type Request,
  type Response,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";

export interface ConformanceRpcEndpoint {
  request(request: Request): Response | Promise<Response>;
}

export class ConformanceRpcError extends Error {
  constructor(readonly code: ErrorCode, message: string) {
    super(message);
    this.name = "ConformanceRpcError";
  }
}

let requestNumber = 0;

export async function rpc<I extends DescMessage, O extends DescMessage>(
  endpoint: ConformanceRpcEndpoint,
  method: string,
  inputSchema: I,
  outputSchema: O,
  input: MessageShape<I>,
): Promise<MessageShape<O>> {
  requestNumber += 1;
  const response = await endpoint.request(create(RequestSchema, {
    requestUid: `req_018f0000000070008000${requestNumber.toString(16).padStart(12, "0")}`,
    method,
    payload: anyPack(inputSchema, input),
  }));
  if (response.result.case === "error") {
    throw new ConformanceRpcError(
      response.result.value.code,
      response.result.value.message,
    );
  }
  if (response.result.case !== "payload") {
    throw new Error(`${method} returned no payload`);
  }
  const output = anyUnpack(response.result.value, outputSchema);
  if (output === undefined) throw new Error(`${method} returned the wrong Any type`);
  return output;
}

function invariant(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function createNote(endpoint: ConformanceRpcEndpoint, suffix: string) {
  const created = await rpc(
    endpoint,
    "spaces.v1.SpaceService.CreateSpace",
    CreateSpaceRequestSchema,
    CreateSpaceResponseSchema,
    create(CreateSpaceRequestSchema, {
      name: `Conformance ${suffix}`,
      idempotencyKey: `conformance/${suffix}/space`,
    }),
  );
  invariant(created.space !== undefined, "CreateSpace omitted its Space");
  const dispatch = await rpc(
    endpoint,
    "spaces.v1.ConversationService.CreateDispatch",
    CreateDispatchRequestSchema,
    CreateDispatchResponseSchema,
    create(CreateDispatchRequestSchema, {
      spaceUid: created.space.spaceUid,
      threadUid: created.space.defaultThreadUid,
      parts: [create(ContentPartSchema, {
        part: { case: "text", value: create(TextPartSchema, { text: "note" }) },
      })],
      idempotencyKey: `conformance/${suffix}/dispatch`,
    }),
  );
  invariant(dispatch.dispatch !== undefined, "CreateDispatch omitted its Dispatch");
  return { space: created.space, dispatch: dispatch.dispatch };
}

/** Spec 04 D3/N5: CreateDispatch retries replay exact truth and bind the canonical request. */
export async function caseSpec04D3DispatchReplay(
  endpoint: ConformanceRpcEndpoint,
): Promise<void> {
  const created = await rpc(
    endpoint,
    "spaces.v1.SpaceService.CreateSpace",
    CreateSpaceRequestSchema,
    CreateSpaceResponseSchema,
    create(CreateSpaceRequestSchema, {
      name: `Conformance d3-${requestNumber}`,
      idempotencyKey: `conformance/d3-${requestNumber}/space`,
    }),
  );
  invariant(created.space !== undefined, "CreateSpace omitted its Space");
  const key = `conformance/d3-${requestNumber}/dispatch`;
  const input = create(CreateDispatchRequestSchema, {
    spaceUid: created.space.spaceUid,
    threadUid: created.space.defaultThreadUid,
    parts: [create(ContentPartSchema, {
      part: { case: "toolUse", value: create(ToolUsePartSchema, {
        toolCallRef: "conformance-call",
        toolName: "conformance-tool",
        input: {
          z: { nested: 2, first: 1 },
          a: true,
        },
      }) },
    })],
    idempotencyKey: key,
  });
  const first = await rpc(endpoint,
    "spaces.v1.ConversationService.CreateDispatch",
    CreateDispatchRequestSchema, CreateDispatchResponseSchema, input);
  const replay = await rpc(endpoint,
    "spaces.v1.ConversationService.CreateDispatch",
    CreateDispatchRequestSchema, CreateDispatchResponseSchema, input);
  invariant(equals(CreateDispatchResponseSchema, replay, first),
    "same-key CreateDispatch retry did not replay the original response");
  invariant(Buffer.compare(
    Buffer.from(toBinary(CreateDispatchResponseSchema, replay)),
    Buffer.from(toBinary(CreateDispatchResponseSchema, first)),
  ) === 0, "same-key CreateDispatch retry changed response bytes");

  const reorderedInput = create(CreateDispatchRequestSchema, {
    ...input,
    parts: [create(ContentPartSchema, {
      part: { case: "toolUse", value: create(ToolUsePartSchema, {
        toolCallRef: "conformance-call",
        toolName: "conformance-tool",
        input: {
          a: true,
          z: { first: 1, nested: 2 },
        },
      }) },
    })],
  });
  const reorderedReplay = await rpc(endpoint,
    "spaces.v1.ConversationService.CreateDispatch",
    CreateDispatchRequestSchema, CreateDispatchResponseSchema, reorderedInput);
  invariant(equals(CreateDispatchResponseSchema, reorderedReplay, first),
    "semantically equal ToolUse Struct key order did not replay the original response");

  const retainedUnknown = fromBinary(
    CreateDispatchRequestSchema,
    Uint8Array.from([
      ...toBinary(CreateDispatchRequestSchema, reorderedInput),
      0xf0, 0x03, 0x01,
    ]),
  );
  const unknownReplay = await rpc(endpoint,
    "spaces.v1.ConversationService.CreateDispatch",
    CreateDispatchRequestSchema, CreateDispatchResponseSchema, retainedUnknown);
  invariant(equals(CreateDispatchResponseSchema, unknownReplay, first),
    "retained unknown CreateDispatch field did not replay the original response");

  let conflict: unknown;
  try {
    await rpc(endpoint,
      "spaces.v1.ConversationService.CreateDispatch",
      CreateDispatchRequestSchema, CreateDispatchResponseSchema,
      create(CreateDispatchRequestSchema, {
        spaceUid: created.space.spaceUid,
        threadUid: created.space.defaultThreadUid,
        parts: [create(ContentPartSchema, {
          part: { case: "text", value: create(TextPartSchema, { text: "changed note" }) },
        })],
        idempotencyKey: key,
      }));
  } catch (error) {
    conflict = error;
  }
  invariant(conflict instanceof ConformanceRpcError &&
    conflict.code === ErrorCode.INVALID_ARGUMENT,
  "changed-payload CreateDispatch key reuse did not fail with INVALID_ARGUMENT");
}

/** Spec 04 D10: annotation idempotency/state and Thread resolution are distinct truths. */
export async function caseSpec04D10(
  endpoint: ConformanceRpcEndpoint,
): Promise<void> {
  const { space, dispatch } = await createNote(endpoint, `d10-${requestNumber}`);
  const turnUid = dispatch.inputTurnUid;
  const pin = create(SetAnnotationRequestSchema, {
    turnUid,
    kind: AnnotationKind.PIN,
    active: true,
  });
  const first = await rpc(endpoint,
    "spaces.v1.ConversationService.SetAnnotation",
    SetAnnotationRequestSchema, SetAnnotationResponseSchema, pin);
  const replay = await rpc(endpoint,
    "spaces.v1.ConversationService.SetAnnotation",
    SetAnnotationRequestSchema, SetAnnotationResponseSchema, pin);
  invariant(first.annotations.length === 1, "setting PIN did not create one annotation");
  invariant(replay.annotations.length === 1, "re-setting PIN changed the active set");
  invariant(
    first.annotations[0]?.createdAt?.seconds === replay.annotations[0]?.createdAt?.seconds &&
      first.annotations[0]?.createdAt?.nanos === replay.annotations[0]?.createdAt?.nanos,
    "idempotent PIN replay changed created_at",
  );

  const listed = await rpc(endpoint,
    "spaces.v1.ConversationService.ListAnnotations",
    ListAnnotationsRequestSchema, ListAnnotationsResponseSchema,
    create(ListAnnotationsRequestSchema, { spaceUid: space.spaceUid, turnUid }));
  invariant(listed.annotations.length === 1, "ListAnnotations omitted the active PIN");

  const reaction = await rpc(endpoint,
    "spaces.v1.ConversationService.SetAnnotation",
    SetAnnotationRequestSchema, SetAnnotationResponseSchema,
    create(SetAnnotationRequestSchema, {
      turnUid,
      kind: AnnotationKind.REACTION,
      active: true,
      reaction: "👍",
    }));
  invariant(reaction.annotations.length === 2, "REACTION did not join the active set");
  invariant(
    reaction.annotations.some((annotation) =>
      annotation.kind === AnnotationKind.REACTION && annotation.reaction === "👍"),
    "REACTION did not preserve its exact Unicode key",
  );

  const resolved = await rpc(endpoint,
    "spaces.v1.ConversationService.UpdateThread",
    UpdateThreadRequestSchema, UpdateThreadResponseSchema,
    create(UpdateThreadRequestSchema, {
      threadUid: space.defaultThreadUid,
      status: ThreadStatus.RESOLVED,
    }));
  invariant(resolved.thread?.status === ThreadStatus.RESOLVED, "Thread did not resolve");

  await rpc(endpoint,
    "spaces.v1.ConversationService.SetAnnotation",
    SetAnnotationRequestSchema, SetAnnotationResponseSchema,
    create(SetAnnotationRequestSchema, {
      turnUid,
      kind: AnnotationKind.PIN,
      active: false,
    }));
  await rpc(endpoint,
    "spaces.v1.ConversationService.SetAnnotation",
    SetAnnotationRequestSchema, SetAnnotationResponseSchema,
    create(SetAnnotationRequestSchema, {
      turnUid,
      kind: AnnotationKind.REACTION,
      active: false,
      reaction: "👍",
    }));
  const empty = await rpc(endpoint,
    "spaces.v1.ConversationService.ListAnnotations",
    ListAnnotationsRequestSchema, ListAnnotationsResponseSchema,
    create(ListAnnotationsRequestSchema, { spaceUid: space.spaceUid, turnUid }));
  invariant(empty.annotations.length === 0, "cleared PIN remained active");
}

/** Spec 04 D11: read cursors are durable rows, monotonic, and cannot see the future. */
export async function caseSpec04D11(
  endpoint: ConformanceRpcEndpoint,
): Promise<void> {
  const { space } = await createNote(endpoint, `d11-${requestNumber}`);
  const first = await rpc(endpoint,
    "spaces.v1.ConversationService.SetReadCursor",
    SetReadCursorRequestSchema, SetReadCursorResponseSchema,
    create(SetReadCursorRequestSchema, {
      spaceUid: space.spaceUid,
      threadUid: space.defaultThreadUid,
      seenSeq: 1n,
    }));
  invariant(first.cursor?.seenSeq === 1n, "initial cursor was not stored");
  const regressed = await rpc(endpoint,
    "spaces.v1.ConversationService.SetReadCursor",
    SetReadCursorRequestSchema, SetReadCursorResponseSchema,
    create(SetReadCursorRequestSchema, {
      spaceUid: space.spaceUid,
      threadUid: space.defaultThreadUid,
      seenSeq: 0n,
    }));
  invariant(regressed.cursor?.seenSeq === 1n, "cursor regression was not clamped");
  invariant(
    first.cursor?.updatedAt?.seconds === regressed.cursor?.updatedAt?.seconds &&
      first.cursor?.updatedAt?.nanos === regressed.cursor?.updatedAt?.nanos,
    "clamped cursor regression changed updated_at",
  );
  let futureError: unknown;
  try {
    await rpc(endpoint,
      "spaces.v1.ConversationService.SetReadCursor",
      SetReadCursorRequestSchema, SetReadCursorResponseSchema,
      create(SetReadCursorRequestSchema, {
        spaceUid: space.spaceUid,
        threadUid: space.defaultThreadUid,
        seenSeq: 1_000_000n,
      }));
  } catch (error) {
    futureError = error;
  }
  invariant(
    futureError instanceof ConformanceRpcError &&
      futureError.code === ErrorCode.INVALID_ARGUMENT,
    "future read cursor did not fail INVALID_ARGUMENT",
  );
  const listed = await rpc(endpoint,
    "spaces.v1.ConversationService.ListReadCursors",
    ListReadCursorsRequestSchema, ListReadCursorsResponseSchema,
    create(ListReadCursorsRequestSchema, {
      spaceUid: space.spaceUid,
      threadUid: space.defaultThreadUid,
    }));
  invariant(listed.cursors.length === 1, "ListReadCursors did not return the durable row");
  invariant(listed.cursors[0]?.seenSeq === 1n, "listed cursor lost the effective maximum");
}
