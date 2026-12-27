import {
  equals,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  CreateGrantRequestSchema,
  CreateGrantResponseSchema,
  GetGrantRequestSchema,
  GetGrantResponseSchema,
  RevokeGrantRequestSchema,
  RevokeGrantResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  GrantDecision as GrantDecisionValue,
  GrantLevel as GrantLevelValue,
  GrantScopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  createGrantFailure,
  grantRevocationFailure,
} from "./host-router-helpers-grant.ts";
import {
  CORE_GRANTS,
} from "./hrouter-group1.ts";
import type {
  HostAskMutationActor,
} from "./hrouter-group1.ts";
import type {
  RoutedRequest,
} from "./hrouter-misc.ts";
import type {
  Request,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  invalidPayload,
  notFound,
  protocolError,
  routedError,
  routedPayload,
  unpackRequest,
} from "./hrh-misc-group1.ts";
import {
  hcxAuthorize,
  type hcxCtx,
} from "./hrouter-connx-group0.ts";
import {
  validUid,
} from "./y-hrh-misc-group0-group0.ts";
import { grantAuthorityCoordinator } from "./host-router-grant-authority.ts";
import { principalReadFailure } from "./host-router-helpers-principal.ts";
import { ConcealedGrantReadError } from "./durable-grant-management-read.ts";

function grantMutationActor(ctx: hcxCtx): HostAskMutationActor {
  const session = ctx.session!;
  return {
    sessionUid: session.sessionUid,
    principalUid: session.principal.principalUid,
    participantUid: session.participant.participantUid,
    ...(session.clientUid === undefined ? {} : { clientUid: session.clientUid }),
  };
}

export function hcxGetGrant(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
  const input = unpackRequest(request, GetGrantRequestSchema);
  if (input instanceof Error) {
    return invalidPayload(request.requestUid, input.message);
  }
  if (!validUid(input.grantUid, "grt")) {
    return invalidPayload(request.requestUid, "grant_uid is invalid");
  }
  const controller = grantAuthorityCoordinator(ctx);
  const expiryController = ctx.configuration.grantExpiryController;
  if (controller === undefined || expiryController === undefined) return routedError(request.requestUid,
    protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, "GetGrant authoritative runtime is unavailable"));
  try {
    const result = controller.getGrant(input.grantUid, grantMutationActor(ctx));
    const expiry = result.case === "missing" ? undefined : result.grantExpiry;
    if (expiry !== undefined) expiryController.adoptGrantExpiry(expiry);
    const routed = result.case === "found"
      ? routedPayload(request.requestUid, GetGrantResponseSchema, result.response)
      : notFound(request.requestUid, "Grant");
    if (expiry === undefined) return routed;
    return { ...routed, afterResponse: () => {
      void expiryController.deliverGrantExpiry(expiry).catch(() => {
        // Durable expiry journals retain committed cutoffs for retry and restart recovery.
      });
    } };
  } catch (error) {
    if (error instanceof ConcealedGrantReadError) return notFound(request.requestUid, "Grant");
    return principalReadFailure(request.requestUid, error);
  }
}

export function hcxCreateGrant(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
  const input = unpackRequest(request, CreateGrantRequestSchema);
  if (input instanceof Error) {
    return invalidPayload(request.requestUid, input.message);
  }
  const scope = input.scope?.scope;
  if (
    input.capability.length === 0 ||
    ![GrantLevelValue.READ, GrantLevelValue.WRITE, GrantLevelValue.EXECUTE].includes(input.level) ||
    ![GrantDecisionValue.ALLOW, GrantDecisionValue.PROMPT, GrantDecisionValue.DENY].includes(input.decision) ||
    !validUid(input.principalUid, "pri") ||
    (input.participantUid !== undefined && !validUid(input.participantUid, "prt")) ||
    input.idempotencyKey.length === 0 ||
    scope === undefined ||
    (scope.case === "hostWide"
      ? scope.value !== true
      : scope.case === "spaceUid"
        ? !validUid(scope.value, "spc")
        : scope.case === "terminalUid"
          ? !validUid(scope.value, "trm")
          : scope.case === "pathPrefix"
            ? scope.value.length === 0
            : true)
  ) {
    return invalidPayload(request.requestUid, "CreateGrant request is invalid");
  }
  const controller = ctx.configuration.grantCreationController;
  const expiryController = ctx.configuration.grantExpiryController;
  if (controller === undefined || expiryController === undefined) {
    return routedError(
      request.requestUid,
      protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, "CreateGrant runtime is unavailable"),
    );
  }
  try {
    const result = controller.createGrant(
      input,
      grantMutationActor(ctx),
      () => ctx.configuration.uid("grt"),
    );
    const grantExpiry = result.case === "created" ? result.result.grantExpiry : result.grantExpiry;
    if (grantExpiry !== undefined) expiryController.adoptGrantExpiry(grantExpiry);
    if (result.case === "denied") {
      const routed = routedError(request.requestUid, result.error);
      if (grantExpiry === undefined) return routed;
      return {
        ...routed,
        afterResponse: () => {
          void expiryController.deliverGrantExpiry(grantExpiry).catch(() => {
            // Durable expiry journals own retry and restart recovery.
          });
        },
      };
    }
    const mutation = result.result;
    const grant = mutation.response.grant;
    if (
      grant === undefined ||
      !validUid(grant.grantUid, "grt") ||
      grant.capability !== input.capability ||
      grant.level !== input.level ||
      grant.decision !== input.decision ||
      grant.principalUid !== input.principalUid ||
      grant.participantUid !== input.participantUid ||
      grant.scope === undefined ||
      !equals(GrantScopeSchema, grant.scope, input.scope!) ||
      grant.reason !== input.reason ||
      (input.expiresAt === undefined
        ? grant.expiresAt !== undefined
        : grant.expiresAt === undefined || !equals(TimestampSchema, grant.expiresAt, input.expiresAt)) ||
      grant.createdAt === undefined ||
      !validUid(grant.createdByPrincipalUid, "pri") ||
      grant.revokedAt !== undefined
    ) {
      return routedError(
        request.requestUid,
        protocolError(ErrorCode.INTERNAL, "CreateGrant runtime returned inconsistent Grant truth"),
      );
    }
    const routed = routedPayload(request.requestUid, CreateGrantResponseSchema, mutation.response);
    if (grantExpiry === undefined) return routed;
    return {
      ...routed,
      afterResponse: () => {
        void expiryController.deliverGrantExpiry(grantExpiry).catch(() => {
          // Durable expiry journals own retry and restart recovery.
        });
      },
    };
  } catch (error) {
    return createGrantFailure(request.requestUid, error);
  }
}

export function hcxRevokeGrant(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
  const denied = hcxAuthorize(ctx, GrantLevelValue.WRITE, { hostWide: true }, CORE_GRANTS);
  if (denied !== undefined) return routedError(request.requestUid, denied);
  const input = unpackRequest(request, RevokeGrantRequestSchema);
  if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
  if (!validUid(input.grantUid, "grt") || input.idempotencyKey.length === 0) {
    return invalidPayload(request.requestUid, "grant_uid or idempotency_key is invalid");
  }
  const controller = ctx.configuration.grantRevocationController;
  if (controller === undefined) {
    return routedError(
      request.requestUid,
      protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, "RevokeGrant runtime is unavailable"),
    );
  }
  try {
    const result = controller.revokeGrant(input, {
      principalUid: ctx.session!.principal.principalUid,
      participantUid: ctx.session!.participant.participantUid,
    });
    controller.adoptGrantRevocation(result);
    const routed = routedPayload(request.requestUid, RevokeGrantResponseSchema, result.response);
    return {
      ...routed,
      afterResponse: () => {
        void controller.deliverGrantRevocation(result).catch(() => {
          // Durable cutoff journals own retry and restart recovery.
        });
      },
    };
  } catch (error) {
    return grantRevocationFailure(request.requestUid, error);
  }
}
