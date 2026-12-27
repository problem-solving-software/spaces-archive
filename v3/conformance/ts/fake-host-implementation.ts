import { create } from "@bufbuild/protobuf";
import { anyPack, anyUnpack } from "@bufbuild/protobuf/wkt";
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
import {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
  CancelAskRequestSchema,
  CancelAskResponseSchema,
  GetAskRequestSchema,
  GetAskResponseSchema,
  ListAsksRequestSchema,
  ListAsksResponseSchema,
  RaiseAskRequestSchema,
  RaiseAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  CreateBudgetRequestSchema,
  CreateBudgetResponseSchema,
  ListBudgetsRequestSchema,
  ListBudgetsResponseSchema,
  PreflightBudgetRequestSchema,
  PreflightBudgetResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  ListWorkItemsRequestSchema,
  ListWorkItemsResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  ListParticipantsRequestSchema,
  ListParticipantsResponseSchema,
  CreateSpaceRequestSchema,
  CreateSpaceResponseSchema,
  type CreateSpaceRequest,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import type { Error as ProtocolError } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type {
  Request,
  Response,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { ResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { FakeHostStreams } from "./fake-host-streams.ts";
import {
  CREATE_SPACE_METHOD,
  CREATE_SPACE_REQUEST_TYPE_URL,
  METHODS,
  protocolError,
} from "./fake-host-session.ts";

/**
 * Deterministic, in-memory proof of the first generated Host contract slice.
 * It deliberately models no transport, persistence, authentication, or live queues.
 */
export class FakeHost extends FakeHostStreams {
  handleRequest(request: Request): Response {
    if (request.method !== CREATE_SPACE_METHOD) {
      const routed = this.handleConversationRequest(request);
      if (routed !== undefined) return routed;
      return this.errorResponse(
        request.requestUid,
        protocolError(
          ErrorCode.CAPABILITY_UNAVAILABLE,
          `method is unavailable: ${request.method}`,
        ),
      );
    }

    if (request.payload?.typeUrl !== CREATE_SPACE_REQUEST_TYPE_URL) {
      return this.errorResponse(
        request.requestUid,
        protocolError(
          ErrorCode.INVALID_ARGUMENT,
          `payload type must be ${CREATE_SPACE_REQUEST_TYPE_URL}`,
        ),
      );
    }

    let createRequest: CreateSpaceRequest | undefined;
    try {
      createRequest = anyUnpack(request.payload, CreateSpaceRequestSchema);
    } catch {
      return this.errorResponse(
        request.requestUid,
        protocolError(
          ErrorCode.INVALID_ARGUMENT,
          "payload is not a valid spaces.v1.CreateSpaceRequest",
        ),
      );
    }
    if (createRequest === undefined) {
      return this.errorResponse(
        request.requestUid,
        protocolError(
          ErrorCode.INVALID_ARGUMENT,
          "payload is not a valid spaces.v1.CreateSpaceRequest",
        ),
      );
    }

    const result = this.createSpace(createRequest);
    if (result.$typeName === "spaces.v1.Error") {
      return this.errorResponse(request.requestUid, result);
    }
    return create(ResponseSchema, {
      requestUid: request.requestUid,
      result: {
        case: "payload",
        value: anyPack(CreateSpaceResponseSchema, result),
      },
    });
  }

  private handleConversationRequest(request: Request): Response | undefined {
    const route = <I, O>(
      inputSchema: Parameters<typeof anyUnpack>[1],
      outputSchema: Parameters<typeof anyPack>[0],
      operation: (input: I) => O | ProtocolError,
    ): Response => {
      if (request.payload === undefined) {
        return this.errorResponse(request.requestUid,
          protocolError(ErrorCode.INVALID_ARGUMENT, "request payload is required"));
      }
      let input: I | undefined;
      try {
        input = anyUnpack(request.payload, inputSchema as never) as I | undefined;
      } catch {
        input = undefined;
      }
      if (input === undefined) {
        return this.errorResponse(request.requestUid,
          protocolError(ErrorCode.INVALID_ARGUMENT, "request payload type is invalid"));
      }
      const output = operation(input);
      if ((output as { $typeName?: string }).$typeName === "spaces.v1.Error") {
        return this.errorResponse(request.requestUid, output as ProtocolError);
      }
      return create(ResponseSchema, {
        requestUid: request.requestUid,
        result: { case: "payload", value: anyPack(outputSchema as never, output as never) },
      });
    };

    switch (request.method) {
      case METHODS.listParticipants:
        return route(ListParticipantsRequestSchema, ListParticipantsResponseSchema,
          (input: ReturnType<typeof create<typeof ListParticipantsRequestSchema>>) => {
            const participants = this.rosters.get(input.spaceUid);
            return participants === undefined
              ? protocolError(ErrorCode.NOT_FOUND, "Space does not exist")
              : create(ListParticipantsResponseSchema, { participants });
          });
      case METHODS.createDispatch:
        return route(CreateDispatchRequestSchema, CreateDispatchResponseSchema,
          (input: ReturnType<typeof create<typeof CreateDispatchRequestSchema>>) =>
            this.createDispatch(input));
      case METHODS.setAnnotation:
        return route(SetAnnotationRequestSchema, SetAnnotationResponseSchema,
          (input: ReturnType<typeof create<typeof SetAnnotationRequestSchema>>) =>
            this.setAnnotation(input));
      case METHODS.listAnnotations:
        return route(ListAnnotationsRequestSchema, ListAnnotationsResponseSchema,
          (input: ReturnType<typeof create<typeof ListAnnotationsRequestSchema>>) =>
            this.listAnnotations(input));
      case METHODS.updateThread:
        return route(UpdateThreadRequestSchema, UpdateThreadResponseSchema,
          (input: ReturnType<typeof create<typeof UpdateThreadRequestSchema>>) =>
            this.updateThread(input));
      case METHODS.setReadCursor:
        return route(SetReadCursorRequestSchema, SetReadCursorResponseSchema,
          (input: ReturnType<typeof create<typeof SetReadCursorRequestSchema>>) =>
            this.setReadCursor(input));
      case METHODS.listReadCursors:
        return route(ListReadCursorsRequestSchema, ListReadCursorsResponseSchema,
          (input: ReturnType<typeof create<typeof ListReadCursorsRequestSchema>>) =>
            this.listReadCursors(input));
      case METHODS.listAsks:
        return route(ListAsksRequestSchema, ListAsksResponseSchema,
          (input: ReturnType<typeof create<typeof ListAsksRequestSchema>>) =>
            this.listAsks(input));
      case METHODS.raiseAsk:
        return route(RaiseAskRequestSchema, RaiseAskResponseSchema,
          (input: ReturnType<typeof create<typeof RaiseAskRequestSchema>>) =>
            this.raiseAsk(input));
      case METHODS.answerAsk:
        return route(AnswerAskRequestSchema, AnswerAskResponseSchema,
          (input: ReturnType<typeof create<typeof AnswerAskRequestSchema>>) =>
            this.answerAsk(input));
      case METHODS.cancelAsk:
        return route(CancelAskRequestSchema, CancelAskResponseSchema,
          (input: ReturnType<typeof create<typeof CancelAskRequestSchema>>) =>
            this.cancelAsk(input));
      case METHODS.getAsk:
        return route(GetAskRequestSchema, GetAskResponseSchema,
          (input: ReturnType<typeof create<typeof GetAskRequestSchema>>) =>
            this.getAsk(input));
      case METHODS.listBudgets:
        return route(ListBudgetsRequestSchema, ListBudgetsResponseSchema,
          (input: ReturnType<typeof create<typeof ListBudgetsRequestSchema>>) =>
            this.listBudgets(input));
      case METHODS.createBudget:
        return route(CreateBudgetRequestSchema, CreateBudgetResponseSchema,
          (input: ReturnType<typeof create<typeof CreateBudgetRequestSchema>>) =>
            this.createBudget(input));
      case METHODS.preflightBudget:
        return route(PreflightBudgetRequestSchema, PreflightBudgetResponseSchema,
          (input: ReturnType<typeof create<typeof PreflightBudgetRequestSchema>>) =>
            this.preflightBudget(input));
      case METHODS.listWorkItems:
        return route(ListWorkItemsRequestSchema, ListWorkItemsResponseSchema,
          () => create(ListWorkItemsResponseSchema));
      default:
        return undefined;
    }
  }
}
