import {
  clone,
  create,
  toBinary,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  anyPack,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import type {
  Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateThreadResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  VoiceRouteSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import {
  DispatchStatus,
  ThreadSchema,
  ThreadStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  Error as ProtocolError,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

import {
  timestamp,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";

import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";

import {
  invalidPayload,
  lifecycleFailure,
  notFound,
  protocolError,
  requireUid,
  routedError,
  routedPayload,
  terminalTurnStatus,
  unpackRequest,
} from "./hrh-misc-group1.ts";
import {
  PROFILE_VOICE,
} from "./hrouter-group1.ts";
import type {
  RoutedRequest,
} from "./hrouter-misc.ts";
import {
  HostExecutionCancellationUnavailableError,
  METHODS,
} from "./hrouter-misc.ts";

import {
  validUid,
} from "./y-hrh-misc-group0-group0.ts";

import {
  GrantLevel as GrantLevelValue,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  CancelDispatchRequestSchema,
  CancelDispatchResponseSchema,
  CancelTurnRequestSchema,
  CancelTurnResponseSchema,
  CreateThreadRequestSchema,
  GetDispatchRequestSchema,
  GetDispatchResponseSchema,
  GetThreadRequestSchema,
  GetThreadResponseSchema,
  GetTurnRequestSchema,
  GetTurnResponseSchema,
  UpdateThreadRequestSchema,
  UpdateThreadResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  GetVoiceCallRequestSchema,
  GetVoiceCallResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/voice_service_pb.ts";
import {
  VoiceFailureReason,
  VoiceFailureSchema,
  VoiceRouteKind,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import type {
  Request,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";

import {
  hcxAuthorize,
  type hcxCtx,
} from "./hrouter-connx-group0.ts";

export async function hcxCancelTurn(
  ctx: hcxCtx,
  request: Request,
  signal: AbortSignal,
): Promise<RoutedRequest> {
    const input = unpackRequest(request, CancelTurnRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.turnUid, "trn")) {
      return invalidPayload(request.requestUid, "turn_uid is invalid");
    }
    let admittedTurn: Turn | undefined;
    try {
      const target = ctx.configuration.repository.findAgentTurnExecution(input.turnUid);
      if (target === undefined) {
        if (ctx.configuration.repository.findTurnView(input.turnUid) === undefined) {
          return notFound(request.requestUid, "Turn");
        }
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.FAILED_PRECONDITION,
            "turn_uid must name an agent target Turn"));
      }
      const turn = target.turn;
      admittedTurn = turn;
      const denied = hcxAuthorize(ctx, GrantLevelValue.WRITE, {
        spaceUid: turn.spaceUid,
      });
      if (denied !== undefined) return routedError(request.requestUid, denied);
      if (terminalTurnStatus(turn.status)) {
        return routedPayload(
          request.requestUid,
          CancelTurnResponseSchema,
          create(CancelTurnResponseSchema, { turn }));
      }
      const controller = ctx.configuration.executionCancellation;
      if (controller === undefined) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.CAPABILITY_UNAVAILABLE,
            "execution cancellation is unavailable"));
      }
      if (signal.aborted) {
        return routedError(
          request.requestUid,
          protocolError(ErrorCode.CANCELLED, "request was cancelled"));
      }
      const actorParticipantUid = ctx.session!.participant.participantUid;
      await controller.cancelTurn(
        turn.turnUid,
        actorParticipantUid,
        signal);
      const cancelled = ctx.configuration.repository.findAgentTurnExecution(
        turn.turnUid)?.turn;
      if (
        cancelled === undefined ||
        cancelled.turnUid !== turn.turnUid ||
        cancelled.spaceUid !== turn.spaceUid ||
        !terminalTurnStatus(cancelled.status)
      ) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.INTERNAL,
            "execution cancellation returned inconsistent durable truth"));
      }
      return routedPayload(
        request.requestUid,
        CancelTurnResponseSchema,
        create(CancelTurnResponseSchema, { turn: cancelled }));
    } catch (error) {
      let terminal: Turn | undefined;
      try {
        terminal = admittedTurn === undefined
          ? undefined
          : ctx.configuration.repository.findAgentTurnExecution(
            admittedTurn.turnUid)?.turn;
      } catch {
        terminal = undefined;
      }
      if (
        terminal !== undefined &&
        terminal.turnUid === admittedTurn?.turnUid &&
        terminal.spaceUid === admittedTurn.spaceUid &&
        terminalTurnStatus(terminal.status)
      ) {
        return routedPayload(
          request.requestUid,
          CancelTurnResponseSchema,
          create(CancelTurnResponseSchema, { turn: terminal }));
      }
      if (signal.aborted || (error instanceof Error && error.name === "AbortError")) {
        return routedError(
          request.requestUid,
          protocolError(ErrorCode.CANCELLED, "request was cancelled"));
      }
      if (!(error instanceof HostExecutionCancellationUnavailableError)) {
        return routedError(
          request.requestUid,
          protocolError(ErrorCode.INTERNAL, "execution cancellation failed"));
      }
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.UNAVAILABLE,
          "execution cancellation did not reach durable terminal truth",
          true));
    }
  }

export async function hcxCancelDispatch(
  ctx: hcxCtx,
  request: Request,
  signal: AbortSignal,
): Promise<RoutedRequest> {
    const input = unpackRequest(request, CancelDispatchRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.dispatchUid, "dsp")) {
      return invalidPayload(request.requestUid, "dispatch_uid is invalid");
    }
    if (
      input.targetParticipantUids.some((uid) => !validUid(uid, "prt")) ||
      new Set(input.targetParticipantUids).size !== input.targetParticipantUids.length
    ) {
      return invalidPayload(
        request.requestUid,
        "target_participant_uids must be valid and duplicate-free");
    }
    let selectedTurnUids: readonly string[] = [];
    let allTargetTurnUids: readonly string[] | undefined;
    try {
      const dispatch = ctx.configuration.repository.findDispatch(input.dispatchUid);
      if (dispatch === undefined) return notFound(request.requestUid, "Dispatch");
      const denied = hcxAuthorize(ctx, GrantLevelValue.WRITE, {
        spaceUid: dispatch.spaceUid,
      });
      if (denied !== undefined) return routedError(request.requestUid, denied);
      const targetsByParticipant = new Map(
        dispatch.targets.map((target) => [target.participantUid, target] as const));
      if (
        input.targetParticipantUids.some((participantUid) =>
          !targetsByParticipant.has(participantUid)
        )
      ) {
        return invalidPayload(
          request.requestUid,
          "every target_participant_uid must name a Dispatch target");
      }
      const allTargetsSelected = dispatch.status === DispatchStatus.BLOCKED ||
        input.targetParticipantUids.length === 0 ||
        input.targetParticipantUids.length === dispatch.targets.length;
      allTargetTurnUids = allTargetsSelected
        ? dispatch.targets.map((target) => target.turnUid)
        : undefined;
      selectedTurnUids = (input.targetParticipantUids.length === 0
        ? dispatch.targets
        : dispatch.status === DispatchStatus.BLOCKED
        ? dispatch.targets
        : input.targetParticipantUids.map((participantUid) =>
          targetsByParticipant.get(participantUid)!
        ))
        .filter((target) => !terminalTurnStatus(target.turnStatus))
        .map((target) => target.turnUid);
      if (
        selectedTurnUids.length === 0 &&
        dispatch.status !== DispatchStatus.BLOCKED
      ) {
        return routedPayload(
          request.requestUid,
          CancelDispatchResponseSchema,
          create(CancelDispatchResponseSchema, { dispatch }));
      }
      const controller = ctx.configuration.executionCancellation;
      if (controller === undefined) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.CAPABILITY_UNAVAILABLE,
            "execution cancellation is unavailable"));
      }
      if (signal.aborted) {
        return routedError(
          request.requestUid,
          protocolError(ErrorCode.CANCELLED, "request was cancelled"));
      }
      const actorParticipantUid = ctx.session!.participant.participantUid;
      await controller.cancelDispatch(
        dispatch.dispatchUid,
        selectedTurnUids,
        allTargetTurnUids,
        actorParticipantUid,
        signal);
      const cancelled = ctx.configuration.repository.findDispatch(input.dispatchUid);
      if (
        cancelled === undefined ||
        selectedTurnUids.some((turnUid) => {
          const target = cancelled.targets.find((candidate) => candidate.turnUid === turnUid);
          return target === undefined || !terminalTurnStatus(target.turnStatus);
        })
      ) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.INTERNAL,
            "Dispatch cancellation returned inconsistent durable truth"));
      }
      return routedPayload(
        request.requestUid,
        CancelDispatchResponseSchema,
        create(CancelDispatchResponseSchema, { dispatch: cancelled }));
    } catch (error) {
      let durable: ReturnType<DurableSpaceLedgerRepository["findDispatch"]>;
      try {
        durable = ctx.configuration.repository.findDispatch(input.dispatchUid);
      } catch {
        durable = undefined;
      }
      if (
        durable !== undefined &&
        selectedTurnUids.length > 0 &&
        selectedTurnUids.every((turnUid) => {
          const target = durable!.targets.find((candidate) => candidate.turnUid === turnUid);
          return target !== undefined && terminalTurnStatus(target.turnStatus);
        })
      ) {
        return routedPayload(
          request.requestUid,
          CancelDispatchResponseSchema,
          create(CancelDispatchResponseSchema, { dispatch: durable }));
      }
      if (signal.aborted || (error instanceof Error && error.name === "AbortError")) {
        return routedError(
          request.requestUid,
          protocolError(ErrorCode.CANCELLED, "request was cancelled"));
      }
      if (error instanceof HostExecutionCancellationUnavailableError) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.UNAVAILABLE,
            "Dispatch cancellation has pending target cleanup",
            true));
      }
      return routedError(
        request.requestUid,
        protocolError(ErrorCode.INTERNAL, "Dispatch cancellation failed"));
    }
  }

export function hcxGetThread(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, GetThreadRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.threadUid, "thr")) {
      return invalidPayload(request.requestUid, "thread_uid is invalid");
    }
    const thread = ctx.configuration.repository.findThread(input.threadUid);
    if (thread === undefined) return notFound(request.requestUid, "Thread");
    const denied = hcxAuthorize(ctx, GrantLevelValue.READ, { spaceUid: thread.spaceUid });
    if (denied !== undefined) return routedError(request.requestUid, denied);
    return routedPayload(
      request.requestUid,
      GetThreadResponseSchema,
      create(GetThreadResponseSchema, { thread }));
  }

export function hcxCreateThread(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, CreateThreadRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (
      !validUid(input.spaceUid, "spc") ||
      input.title.trim().length === 0 ||
      input.idempotencyKey.length === 0 ||
      (input.originTurnUid !== undefined &&
        !validUid(input.originTurnUid, "trn"))
    ) {
      return invalidPayload(
        request.requestUid,
        "space_uid, title, origin_turn_uid, or idempotency_key is invalid");
    }
    const idempotency = {
      principalUid: ctx.session!.principal.principalUid,
      method: METHODS.createThread,
      key: input.idempotencyKey,
      requestBytes: toBinary(CreateThreadRequestSchema, input, {
        writeUnknownFields: false,
      }),
    };
    const space = ctx.configuration.repository.findSpace(input.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    const denied = hcxAuthorize(ctx, GrantLevelValue.WRITE, {
      spaceUid: space.spaceUid,
    });
    if (denied !== undefined) return routedError(request.requestUid, denied);
    const replay = ctx.configuration.repository.createThreadIdempotencyResult(
      idempotency);
    if (replay !== undefined) {
      return routedPayload(
        request.requestUid,
        CreateThreadResponseSchema,
        replay);
    }
    if (space.status !== SpaceStatus.ACTIVE) {
      return routedError(
        request.requestUid,
        protocolError(ErrorCode.FAILED_PRECONDITION, "Space is not active"));
    }
    if (input.originTurnUid !== undefined) {
      const origin = ctx.configuration.repository.findTurnView(
        input.originTurnUid)?.turn;
      if (origin === undefined) return notFound(request.requestUid, "origin Turn");
      if (origin.spaceUid !== space.spaceUid) {
        return invalidPayload(
          request.requestUid,
          "origin Turn belongs to another Space");
      }
    }
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const threadUid = ctx.configuration.uid("thr");
      requireUid(threadUid, "thr");
      const now = ctx.configuration.clock?.() ?? new Date();
      const createdAt = timestamp(now);
      const thread = create(ThreadSchema, {
        threadUid,
        spaceUid: space.spaceUid,
        title: input.title,
        status: ThreadStatus.ACTIVE,
        originTurnUid: input.originTurnUid,
        createdByParticipantUid: ctx.session!.participant.participantUid,
        createdAt,
        updatedAt: clone(TimestampSchema, createdAt),
      });
      const response = create(CreateThreadResponseSchema, { thread });
      try {
        const result = ctx.configuration.repository.createThreadIdempotent(
          thread,
          ctx.session!.participant.participantUid,
          response,
          idempotency,
          now);
        return routedPayload(
          request.requestUid,
          CreateThreadResponseSchema,
          result.response);
      } catch (error) {
        if (
          error instanceof DurableLedgerInvariantError &&
          error.message.includes("UNIQUE constraint failed") && attempt < 3
        ) {
          continue;
        }
        return lifecycleFailure(request.requestUid, error);
      }
    }
    return routedError(
      request.requestUid,
      protocolError(ErrorCode.INTERNAL, "Host uid collision retry was exhausted"));
  }

export function hcxUpdateThread(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, UpdateThreadRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.threadUid, "thr")) {
      return invalidPayload(request.requestUid, "thread_uid is invalid");
    }
    if (input.title === undefined && input.status === undefined) {
      return invalidPayload(request.requestUid, "at least one update field is required");
    }
    if (input.title !== undefined && input.title.trim().length === 0) {
      return invalidPayload(request.requestUid, "title must be non-empty");
    }
    if (
      input.status !== undefined &&
      ![
        ThreadStatus.ACTIVE,
        ThreadStatus.RESOLVED,
        ThreadStatus.ARCHIVED,
      ].includes(input.status)
    ) {
      return invalidPayload(request.requestUid, "Thread status is invalid");
    }
    const thread = ctx.configuration.repository.findThread(input.threadUid);
    if (thread === undefined) return notFound(request.requestUid, "Thread");
    const denied = hcxAuthorize(ctx, GrantLevelValue.WRITE, {
      spaceUid: thread.spaceUid,
    });
    if (denied !== undefined) return routedError(request.requestUid, denied);
    try {
      const result = ctx.configuration.repository.updateThread(
        thread.threadUid,
        {
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.status === undefined ? {} : { status: input.status }),
        },
        ctx.session!.participant.participantUid,
        ctx.configuration.clock?.() ?? new Date());
      return routedPayload(
        request.requestUid,
        UpdateThreadResponseSchema,
        create(UpdateThreadResponseSchema, { thread: result.thread }));
    } catch (error) {
      return lifecycleFailure(request.requestUid, error);
    }
  }

export function hcxGetVoiceCall(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, GetVoiceCallRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.callUid, "call")) {
      return invalidPayload(request.requestUid, "GetVoiceCall request is invalid");
    }
    const call = ctx.configuration.repository.findVoiceCall(input.callUid);
    if (call === undefined) return notFound(request.requestUid, "VoiceCall");
    const denied = hcxAuthorize(ctx, 
      GrantLevelValue.READ,
      call.route === undefined
        ? { hostWide: true }
        : { spaceUid: call.route.spaceUid },
      PROFILE_VOICE);
    if (denied !== undefined) return routedError(request.requestUid, denied);
    return routedPayload(
      request.requestUid,
      GetVoiceCallResponseSchema,
      create(GetVoiceCallResponseSchema, { call }));
  }

export function hcxVoiceAnchorError(
  ctx: hcxCtx,
  spaceUid: string,
  threadUid: string,
): ProtocolError | undefined {
    const space = ctx.configuration.repository.findSpace(spaceUid);
    if (space === undefined) {
      return protocolError(ErrorCode.NOT_FOUND, "routing anchor Space not found");
    }
    if (space.status !== SpaceStatus.ACTIVE) {
      return protocolError(
        ErrorCode.FAILED_PRECONDITION,
        "routing anchor Space is not active");
    }
    const thread = ctx.configuration.repository.findThread(threadUid);
    if (
      thread === undefined ||
      thread.spaceUid !== spaceUid ||
      thread.status !== ThreadStatus.ACTIVE
    ) {
      return protocolError(
        ErrorCode.INVALID_ARGUMENT,
        "routing anchor Thread is invalid");
    }
    if (
      ctx.configuration.repository.participantInSpace(
        spaceUid,
        ctx.session!.participant.participantUid) === undefined
    ) {
      return protocolError(
        ErrorCode.FAILED_PRECONDITION,
        "acting Participant cannot see the routing anchor");
    }
    return undefined;
  }

export function hcxWithVoiceFailure(
  _ctx: hcxCtx,
  error: ProtocolError,
  reason: VoiceFailureReason,
): ProtocolError {
    const detail = anyPack(
      VoiceFailureSchema,
      create(VoiceFailureSchema, { reason }));
    error.details = [
      ...error.details.filter((existing) => existing.typeUrl !== detail.typeUrl),
      detail,
    ];
    return error;
  }

export function hcxVoiceRouteFailure(
  ctx: hcxCtx,
  error: ProtocolError,
): ProtocolError {
    return error.code === ErrorCode.CAPABILITY_UNAVAILABLE
      ? error
      : hcxWithVoiceFailure(ctx, error, VoiceFailureReason.ROUTE_INVALID);
  }

export function hcxVoiceRouteShapeError(
  _ctx: hcxCtx,
  route: MessageShape<typeof VoiceRouteSchema>,
): ProtocolError | undefined {
    if (
      (route.kind !== VoiceRouteKind.NOTE &&
        route.kind !== VoiceRouteKind.DISPATCH &&
        route.kind !== VoiceRouteKind.CONCIERGE) ||
      !validUid(route.spaceUid, "spc") ||
      !validUid(route.threadUid, "thr") ||
      route.targetParticipantUids.some((uid) => !validUid(uid, "prt")) ||
      new Set(route.targetParticipantUids).size !==
        route.targetParticipantUids.length ||
      (route.kind === VoiceRouteKind.NOTE &&
        route.targetParticipantUids.length !== 0) ||
      (route.kind === VoiceRouteKind.DISPATCH &&
        route.targetParticipantUids.length === 0) ||
      (route.kind === VoiceRouteKind.CONCIERGE &&
        route.targetParticipantUids.length !== 1)
    ) {
      return protocolError(ErrorCode.INVALID_ARGUMENT, "voice route is invalid");
    }
    if (
      route.replyToTurnUid !== undefined &&
      !validUid(route.replyToTurnUid, "trn")
    ) {
      return protocolError(ErrorCode.INVALID_ARGUMENT, "voice route is invalid");
    }
    return undefined;
  }

export function hcxGetTurn(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, GetTurnRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.turnUid, "trn")) {
      return invalidPayload(request.requestUid, "turn_uid is invalid");
    }
    const turn = ctx.configuration.repository.findTurnView(input.turnUid);
    if (turn?.turn === undefined) return notFound(request.requestUid, "Turn");
    const denied = hcxAuthorize(ctx, GrantLevelValue.READ, {
      spaceUid: turn.turn.spaceUid,
    });
    if (denied !== undefined) return routedError(request.requestUid, denied);
    return routedPayload(
      request.requestUid,
      GetTurnResponseSchema,
      create(GetTurnResponseSchema, { turn }));
  }

export function hcxGetDispatch(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, GetDispatchRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.dispatchUid, "dsp")) {
      return invalidPayload(request.requestUid, "dispatch_uid is invalid");
    }
    const dispatch = ctx.configuration.repository.findDispatch(input.dispatchUid);
    if (dispatch === undefined) return notFound(request.requestUid, "Dispatch");
    const denied = hcxAuthorize(ctx, GrantLevelValue.READ, {
      spaceUid: dispatch.spaceUid,
    });
    if (denied !== undefined) return routedError(request.requestUid, denied);
    return routedPayload(
      request.requestUid,
      GetDispatchResponseSchema,
      create(GetDispatchResponseSchema, { dispatch }));
  }
