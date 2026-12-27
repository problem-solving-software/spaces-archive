import {
  clone,
  create,
  toBinary,
} from "@bufbuild/protobuf";

import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import {
  AskState,
  GrantLevel as GrantLevelValue,
  ThreadSchema,
  ThreadStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CancelAskRequestSchema,
  CancelAskResponseSchema,
  RaiseAskRequestSchema,
  RaiseAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";

import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";

import {
  timestamp,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";

import {
  askMutationFailure,
} from "./host-router-helpers-ask.ts";

import {
  invalidPayload,
  lifecycleFailure,
  notFound,
  protocolError,
  requireUid,
  routedError,
  routedPayload,
  unpackRequest,
} from "./hrh-misc-group1.ts";
import {
  CORE_ASKS,
} from "./hrouter-group1.ts";
import type {
  HostAskMutationActor,
} from "./hrouter-group1.ts";
import type {
  RoutedRequest,
} from "./hrouter-misc.ts";
import {
  METHODS,
} from "./hrouter-misc.ts";

import {
  validUid,
} from "./y-hrh-misc-group0-group0.ts";

import {
  GetAskRequestSchema,
  GetAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";

import {
  CreateSpaceRequestSchema,
  DeleteSpaceRequestSchema,
  DeleteSpaceResponseSchema,
  GetSpaceRequestSchema,
  GetSpaceResponseSchema,
  UpdateSpaceRequestSchema,
  UpdateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import type {
  Request,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";

import {
  hcxAuthorize,
  hcxHasCapability,
  type hcxCtx,
} from "./hrouter-connx-group0.ts";

export function hcxCapabilityGranted(
  ctx: hcxCtx,
  name: string,
  version: number,
): boolean {
    return ctx.session !== undefined && hcxHasCapability(ctx, name, version);
  }

export function hcxCreateSpace(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, CreateSpaceRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (input.name.trim().length === 0 || input.idempotencyKey.length === 0) {
      return invalidPayload(
        request.requestUid,
        "name and idempotency_key must be non-empty");
    }
    const denied = hcxAuthorize(ctx, GrantLevelValue.WRITE, { hostWide: true });
    if (denied !== undefined) return routedError(request.requestUid, denied);

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const spaceUid = ctx.configuration.uid("spc");
      const threadUid = ctx.configuration.uid("thr");
      requireUid(spaceUid, "spc");
      requireUid(threadUid, "thr");
      const createdAt = timestamp(ctx.configuration.clock?.() ?? new Date());
      const space = create(SpaceSchema, {
        spaceUid,
        name: input.name,
        status: SpaceStatus.ACTIVE,
        defaultThreadUid: threadUid,
        createdByParticipantUid: ctx.session!.participant.participantUid,
        createdAt,
        updatedAt: clone(TimestampSchema, createdAt),
      });
      const thread = create(ThreadSchema, {
        threadUid,
        spaceUid,
        title: "Main",
        status: ThreadStatus.ACTIVE,
        createdByParticipantUid: ctx.session!.participant.participantUid,
        createdAt: clone(TimestampSchema, createdAt),
        updatedAt: clone(TimestampSchema, createdAt),
      });
      try {
        const result = ctx.configuration.repository.createSpaceIdempotent(
          {
            space,
            defaultThread: thread,
            creator: ctx.session!.participant,
            emittedAt: ctx.configuration.clock?.() ?? new Date(),
          },
          {
            principalUid: ctx.session!.principal.principalUid,
            method: METHODS.createSpace,
            key: input.idempotencyKey,
            requestBytes: toBinary(CreateSpaceRequestSchema, input, {
              writeUnknownFields: false,
            }),
          });
        return routedPayload(
          request.requestUid,
          CreateSpaceResponseSchema,
          create(CreateSpaceResponseSchema, { space: result.space }));
      } catch (error) {
        if (
          error instanceof DurableLedgerInvariantError &&
          error.message.includes("UNIQUE constraint failed") &&
          attempt < 3
        ) {
          continue;
        }
        throw error;
      }
    }
    throw new DurableLedgerInvariantError("Host uid collision retry was exhausted");
  }

export function hcxRaiseAsk(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, RaiseAskRequestSchema);
    if (input instanceof Error) {
      return invalidPayload(request.requestUid, input.message);
    }
    if (
      !validUid(input.spaceUid, "spc") ||
      !validUid(input.threadUid, "thr") ||
      (input.turnUid !== undefined && !validUid(input.turnUid, "trn")) ||
      (input.dispatchUid !== undefined &&
        !validUid(input.dispatchUid, "dsp")) ||
      input.idempotencyKey.length === 0
    ) {
      return invalidPayload(
        request.requestUid,
        "RaiseAsk identity or idempotency key is invalid");
    }
    const denied = hcxAuthorize(ctx, 
      GrantLevelValue.WRITE,
      { spaceUid: input.spaceUid },
      CORE_ASKS);
    if (denied !== undefined) return routedError(request.requestUid, denied);
    const controller = ctx.configuration.askMutationController;
    if (controller === undefined) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.CAPABILITY_UNAVAILABLE,
          "RaiseAsk runtime is unavailable"));
    }
    try {
      const response = controller.raiseAsk(
        input,
        hcxAskMutationActor(ctx),
        () => ctx.configuration.uid("ask"));
      const raisedAsk = response.ask;
      if (
        raisedAsk === undefined ||
        !validUid(raisedAsk.askUid, "ask") ||
        raisedAsk.spaceUid !== input.spaceUid ||
        raisedAsk.threadUid !== input.threadUid ||
        raisedAsk.askingParticipantUid !==
          ctx.session!.participant.participantUid ||
        raisedAsk.state !== AskState.PENDING ||
        raisedAsk.resolution !== undefined
      ) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.INTERNAL,
            "RaiseAsk runtime returned inconsistent pending truth"));
      }
      return routedPayload(
        request.requestUid,
        RaiseAskResponseSchema,
        response);
    } catch (error) {
      return askMutationFailure(request.requestUid, error);
    }
  }

export function hcxCancelAsk(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, CancelAskRequestSchema);
    if (input instanceof Error) {
      return invalidPayload(request.requestUid, input.message);
    }
    if (
      !validUid(input.askUid, "ask") ||
      input.reason.length === 0 ||
      (input.supersededByAskUid !== undefined &&
        !validUid(input.supersededByAskUid, "ask")) ||
      input.idempotencyKey.length === 0
    ) {
      return invalidPayload(
        request.requestUid,
        "CancelAsk identity, reason, or idempotency key is invalid");
    }
    const spaceUid =
      ctx.configuration.repository.findAskAuthorizationSpaceUid(
        input.askUid);
    if (spaceUid === undefined) return notFound(request.requestUid, "Ask");
    const denied = hcxAuthorize(ctx, 
      GrantLevelValue.WRITE,
      { spaceUid },
      CORE_ASKS);
    if (denied !== undefined) return routedError(request.requestUid, denied);
    const controller = ctx.configuration.askMutationController;
    if (controller === undefined) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.CAPABILITY_UNAVAILABLE,
          "CancelAsk runtime is unavailable"));
    }
    try {
      const response = controller.cancelAsk(
        input,
        hcxAskMutationActor(ctx));
      const cancelledAsk = response.ask;
      if (
        cancelledAsk === undefined ||
        cancelledAsk.askUid !== input.askUid ||
        cancelledAsk.spaceUid !== spaceUid ||
        cancelledAsk.state !== AskState.CANCELLED ||
        cancelledAsk.resolution?.outcome.case !== "cancellation"
      ) {
        return routedError(
          request.requestUid,
          protocolError(
            ErrorCode.INTERNAL,
            "CancelAsk runtime returned inconsistent final truth"));
      }
      return routedPayload(
        request.requestUid,
        CancelAskResponseSchema,
        response);
    } catch (error) {
      return askMutationFailure(request.requestUid, error);
    }
  }

export function hcxAskMutationActor(
  ctx: hcxCtx,

): HostAskMutationActor {
    const session = ctx.session!;
    return {
      sessionUid: session.sessionUid,
      principalUid: session.principal.principalUid,
      participantUid: session.participant.participantUid,
      ...(session.clientUid === undefined ? {} : { clientUid: session.clientUid }),
    };
  }

export function hcxGetAsk(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, GetAskRequestSchema);
    if (input instanceof Error) {
      return invalidPayload(request.requestUid, input.message);
    }
    if (!validUid(input.askUid, "ask")) {
      return invalidPayload(request.requestUid, "ask_uid is invalid");
    }
    const spaceUid =
      ctx.configuration.repository.findAskAuthorizationSpaceUid(
        input.askUid);
    if (
      spaceUid === undefined ||
      ctx.configuration.repository.findSpace(spaceUid) === undefined ||
      hcxAuthorize(ctx, 
          GrantLevelValue.READ,
          { spaceUid },
          CORE_ASKS) !== undefined
    ) {
      return notFound(request.requestUid, "Ask");
    }
    const ask = ctx.configuration.repository.findAsk(input.askUid);
    if (ask === undefined) return notFound(request.requestUid, "Ask");
    return routedPayload(
      request.requestUid,
      GetAskResponseSchema,
      create(GetAskResponseSchema, { ask }));
  }

export function hcxGetSpace(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, GetSpaceRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.spaceUid, "spc")) {
      return invalidPayload(request.requestUid, "space_uid is invalid");
    }
    const space = ctx.configuration.repository.findSpace(input.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    const denied = hcxAuthorize(ctx, GrantLevelValue.READ, { spaceUid: space.spaceUid });
    if (denied !== undefined) return routedError(request.requestUid, denied);
    return routedPayload(
      request.requestUid,
      GetSpaceResponseSchema,
      create(GetSpaceResponseSchema, { space }));
  }

export function hcxUpdateSpace(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, UpdateSpaceRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.spaceUid, "spc")) {
      return invalidPayload(request.requestUid, "space_uid is invalid");
    }
    if (input.name === undefined && input.status === undefined) {
      return invalidPayload(request.requestUid, "at least one update field is required");
    }
    if (input.name !== undefined && input.name.trim().length === 0) {
      return invalidPayload(request.requestUid, "name must be non-empty");
    }
    if (
      input.status !== undefined &&
      ![SpaceStatus.ACTIVE, SpaceStatus.ARCHIVED].includes(input.status)
    ) {
      return invalidPayload(
        request.requestUid,
        "status is invalid");
    }
    const space = ctx.configuration.repository.findSpace(input.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    const denied = hcxAuthorize(ctx, GrantLevelValue.WRITE, {
      spaceUid: space.spaceUid,
    });
    if (denied !== undefined) return routedError(request.requestUid, denied);
    if (space.status !== SpaceStatus.ACTIVE) {
      return routedError(
        request.requestUid,
        protocolError(ErrorCode.FAILED_PRECONDITION, "Space is not active"));
    }
    if (input.status === SpaceStatus.ACTIVE) {
      return invalidPayload(
        request.requestUid,
        "ACTIVE is not a valid Space transition");
    }
    try {
      const result = ctx.configuration.repository.updateSpace(
        space.spaceUid,
        {
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.status === SpaceStatus.ARCHIVED ? { archive: true as const } : {}),
        },
        ctx.session!.participant.participantUid,
        ctx.configuration.clock?.() ?? new Date());
      return routedPayload(
        request.requestUid,
        UpdateSpaceResponseSchema,
        create(UpdateSpaceResponseSchema, { space: result.space }));
    } catch (error) {
      return lifecycleFailure(request.requestUid, error);
    }
  }

export function hcxDeleteSpace(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, DeleteSpaceRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.spaceUid, "spc") || input.idempotencyKey.length === 0) {
      return invalidPayload(
        request.requestUid,
        "space_uid and idempotency_key must be valid");
    }
    const idempotency = {
      principalUid: ctx.session!.principal.principalUid,
      method: METHODS.deleteSpace,
      key: input.idempotencyKey,
      requestBytes: toBinary(DeleteSpaceRequestSchema, input, {
        writeUnknownFields: false,
      }),
    };
    const denied = hcxAuthorize(ctx, GrantLevelValue.WRITE, {
      spaceUid: input.spaceUid,
    });
    if (denied !== undefined) return routedError(request.requestUid, denied);
    const replay = ctx.configuration.repository.deleteSpaceIdempotencyResult(idempotency);
    if (replay !== undefined) {
      return routedPayload(
        request.requestUid,
        DeleteSpaceResponseSchema,
        replay);
    }
    const space = ctx.configuration.repository.findSpace(input.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    if (space.status !== SpaceStatus.ARCHIVED) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.FAILED_PRECONDITION,
          "DeleteSpace requires an archived Space"));
    }
    try {
      const result = ctx.configuration.repository.deleteSpaceIdempotent(
        space.spaceUid,
        ctx.configuration.clock?.() ?? new Date(),
        idempotency);
      return routedPayload(
        request.requestUid,
        DeleteSpaceResponseSchema,
        result.response);
    } catch (error) {
      return lifecycleFailure(request.requestUid, error);
    }
  }
