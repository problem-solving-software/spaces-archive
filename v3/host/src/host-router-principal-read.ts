import { anyPack } from "@bufbuild/protobuf/wkt";
import { create } from "@bufbuild/protobuf";
import type { Request } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { PrincipalKind } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  GetPrincipalRequestSchema,
  GetPrincipalResponseSchema,
  ListPrincipalsRequestSchema,
  ListPrincipalsResponseSchema,
  PrincipalLifecycleState,
} from "../../sdk/ts/src/gen/spaces/v1/principal_service_pb.ts";
import { GrantDenialSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type { RoutedRequest } from "./hrouter-misc.ts";
import type { hcxCtx } from "./hrouter-connx-group0.ts";
import { grantAuthorityCoordinator } from "./host-router-grant-authority.ts";
import { HostSecurityInvariantError } from "./durable-host-security.ts";
import { protoJsonResponseFrameByteLength } from "./proto-json-frame-codec.ts";
import {
  capabilityKey,
  decodePrincipalCursor,
  encodePrincipalCursor,
  invalidPayload,
  notFound,
  principalFilterBinding,
  principalReadFailure,
  protocolError,
  routedError,
  routedPayload,
  unpackRequest,
} from "./host-router-support.ts";
import { validUid } from "./host-router-support.ts";
import { CORE_GRANTS, CORE_GRANTS_VERSION } from "./hrouter-group1.ts";


export function hcxListPrincipals(ctx: hcxCtx, request: Request): RoutedRequest {
    const input = unpackRequest(request, ListPrincipalsRequestSchema);
    if (input instanceof Error) {
      return invalidPayload(request.requestUid, input.message);
    }
    const kinds = [...input.kinds].sort((left, right) => left - right);
    const states = [...input.states].sort((left, right) => left - right);
    const concreteKinds = [
      PrincipalKind.HUMAN,
      PrincipalKind.HOSTED_AGENT,
      PrincipalKind.EXTERNAL_AGENT,
      PrincipalKind.PAIRED_HOST,
    ] as const;
    const concreteStates = [
      PrincipalLifecycleState.ACTIVE,
      PrincipalLifecycleState.DISABLED,
    ] as const;
    const concreteKindSet = new Set<number>(concreteKinds);
    const concreteStateSet = new Set<number>(concreteStates);
    if (
      kinds.some((kind) => !concreteKindSet.has(kind)) ||
      states.some((state) => !concreteStateSet.has(state)) ||
      new Set(kinds).size !== kinds.length ||
      new Set(states).size !== states.length
    ) {
      return invalidPayload(request.requestUid, "Principal filters are invalid");
    }
    const effectiveKinds = kinds.length === 0 ? [...concreteKinds] : kinds;
    const effectiveStates = states.length === 0 ? [...concreteStates] : states;
    const maximum = ctx.session!.capabilities.get(
      capabilityKey(CORE_GRANTS, CORE_GRANTS_VERSION),
    )!.limits.max_grant_page_size;
    if (maximum === undefined || maximum <= 0n) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.INTERNAL,
          "Host Grant page limit is unavailable",
        ),
      );
    }
    const requestedLimit = input.limit ?? 0;
    if (BigInt(requestedLimit) > maximum) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.RESOURCE_EXHAUSTED,
          "limit exceeds max_grant_page_size",
        ),
      );
    }
    const pageSize = requestedLimit === 0
      ? Number(maximum < 50n ? maximum : 50n)
      : requestedLimit;
    const filterBinding = principalFilterBinding(
      ctx.configuration.cursorKey,
      JSON.stringify([effectiveKinds, effectiveStates]),
    );
    let afterPrincipalUid: string | undefined;
    if ((input.cursor ?? "") !== "") {
      const cursor = decodePrincipalCursor(
        ctx.configuration.cursorKey,
        input.cursor!,
      );
      if (
        cursor instanceof Error ||
        cursor.p !== ctx.session!.principal.principalUid ||
        cursor.r !== ctx.session!.revision ||
        cursor.f !== filterBinding
      ) {
        return invalidPayload(
          request.requestUid,
          "cursor is invalid for this request",
        );
      }
      afterPrincipalUid = cursor.l;
    }
    const controller = grantAuthorityCoordinator(ctx);
    const expiryController = ctx.configuration.grantExpiryController;
    if (controller === undefined || expiryController === undefined) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.CAPABILITY_UNAVAILABLE,
          "Principal read runtime is unavailable",
        ),
      );
    }
    let committedAfterResponse: (() => void) | undefined;
    try {
      const result = controller.listPrincipalsEnforced({
        kinds: effectiveKinds,
        states: effectiveStates,
        limit: pageSize,
        ...(afterPrincipalUid === undefined ? {} : { afterPrincipalUid }),
      }, {
        principalUid: ctx.session!.principal.principalUid,
        participantUid: ctx.session!.participant.participantUid,
      });
      expiryController.adoptGrantExpiry(result.grantExpiry);
      const afterResponse = () => {
        void expiryController.deliverGrantExpiry(result.grantExpiry).catch(() => {});
      };
      committedAfterResponse = afterResponse;
      if (result.case === "readFailed") {
        return {
          ...principalReadFailure(request.requestUid, result.error),
          afterResponse,
        };
      }
      if (result.case === "denied") {
        return { ...routedError(request.requestUid, create(ErrorSchema, {
          code: ErrorCode.PERMISSION_DENIED, message: "grant denied", retryable: false,
          details: [anyPack(GrantDenialSchema, result.denial)],
        })), afterResponse };
      }
      const page = result.page;
      const maximumFrameBytes =
        ctx.configuration.serverHello.limits!.maxFrameBytes;
      const candidateFor = (count: number): RoutedRequest => {
        const hasMore =
          count < page.principals.length ||
          page.nextPrincipalUid !== undefined;
        const last = page.principals[count - 1];
        if (hasMore && last === undefined) {
          throw new HostSecurityInvariantError(
            "Principal page continuation is unavailable",
          );
        }
        const nextCursor = !hasMore
          ? undefined
          : encodePrincipalCursor(ctx.configuration.cursorKey, {
            v: 1,
            k: "principals",
            p: ctx.session!.principal.principalUid,
            r: ctx.session!.revision,
            f: filterBinding,
            l: last!.principalUid,
          });
        return routedPayload(
          request.requestUid,
          ListPrincipalsResponseSchema,
          create(ListPrincipalsResponseSchema, {
            principals: [...page.principals.slice(0, count)],
            ...(nextCursor === undefined ? {} : { nextCursor }),
          }),
        );
      };
      const full = candidateFor(page.principals.length);
      if (
        protoJsonResponseFrameByteLength(full.response) <= maximumFrameBytes
      ) {
        return { ...full, afterResponse };
      }
      let low = 1;
      let high = page.principals.length - 1;
      let best: RoutedRequest | undefined;
      while (low <= high) {
        const count = Math.floor((low + high) / 2);
        const candidate = candidateFor(count);
        if (
          protoJsonResponseFrameByteLength(candidate.response) <=
            maximumFrameBytes
        ) {
          best = candidate;
          low = count + 1;
        } else {
          high = count - 1;
        }
      }
      return best === undefined ? { ...routedError(
        request.requestUid,
        protocolError(
          ErrorCode.INTERNAL,
          "Principal page response admission is inconsistent",
        ),
      ), afterResponse } : { ...best, afterResponse };
    } catch (error) {
      const failure = principalReadFailure(request.requestUid, error);
      return committedAfterResponse === undefined
        ? failure
        : { ...failure, afterResponse: committedAfterResponse };
    }
  }
export function hcxGetPrincipal(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, GetPrincipalRequestSchema);
    if (input instanceof Error) {
      return invalidPayload(request.requestUid, input.message);
    }
    if (!validUid(input.principalUid, "pri")) {
      return invalidPayload(request.requestUid, "principal_uid is invalid");
    }
    const controller = grantAuthorityCoordinator(ctx);
    const expiryController = ctx.configuration.grantExpiryController;
    if (controller === undefined || expiryController === undefined) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.CAPABILITY_UNAVAILABLE,
          "Principal read runtime is unavailable"));
    }
    let committedAfterResponse: (() => void) | undefined;
    try {
      const result = controller.getPrincipalEnforced(input.principalUid, {
        principalUid: ctx.session!.principal.principalUid,
        participantUid: ctx.session!.participant.participantUid,
        ...(ctx.session!.clientUid === undefined ? {} : { clientUid: ctx.session!.clientUid }),
      });
      expiryController.adoptGrantExpiry(result.grantExpiry);
      const afterResponse = () => {
        void expiryController.deliverGrantExpiry(result.grantExpiry).catch(() => {});
      };
      committedAfterResponse = afterResponse;
      if (result.case === "readFailed") {
        return {
          ...principalReadFailure(request.requestUid, result.error),
          afterResponse,
        };
      }
      if (result.case === "denied") return { ...routedError(
        request.requestUid, create(ErrorSchema, {
        code: ErrorCode.PERMISSION_DENIED, message: "grant denied", retryable: false,
        details: [anyPack(GrantDenialSchema, result.denial)],
      })), afterResponse };
      const principal = result.principal;
      if (principal === undefined) {
        return { ...notFound(request.requestUid, "Principal"), afterResponse };
      }
      const routed = routedPayload(
        request.requestUid,
        GetPrincipalResponseSchema,
        create(GetPrincipalResponseSchema, { principal }));
      if (
        protoJsonResponseFrameByteLength(routed.response) >
          ctx.configuration.serverHello.limits!.maxFrameBytes
      ) {
        return { ...routedError(
          request.requestUid,
          protocolError(
            ErrorCode.INTERNAL,
            "Principal response admission is inconsistent")), afterResponse };
      }
      return { ...routed, afterResponse };
    } catch (error) {
      const failure = principalReadFailure(request.requestUid, error);
      return committedAfterResponse === undefined
        ? failure
        : { ...failure, afterResponse: committedAfterResponse };
    }
  }
