import type { hcxCtx } from "./hrouter-connx-group0.ts";
import type { ConnectionOrigin } from "./host-router.ts";
import { routeHarnessPermission } from "./harness-permission-router.ts";
import { HARNESS_PERMISSION_SERVICE, boundedHarnessPermissionReply } from "./harness-permission-router-runtime.ts";
import type { Request } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  BeginHarnessAuthenticationRequestSchema,
  BeginHarnessAuthenticationResponseSchema,
  CancelHarnessAuthenticationRequestSchema,
  CancelHarnessAuthenticationResponseSchema,
  ListHarnessesRequestSchema,
  ListHarnessesResponseSchema,
  ProbeHarnessRequestSchema,
  ProbeHarnessResponseSchema,
  SetHarnessAccountSourceRequestSchema,
  SetHarnessAccountSourceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/harness_service_pb.ts";
import { PrincipalKind } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { create } from "@bufbuild/protobuf";
import { DurationSchema } from "@bufbuild/protobuf/wkt";
import {
  HARNESS_METHODS,
  HarnessServiceRuntime,
  HarnessServiceRuntimeError,
} from "./harness-service-runtime.ts";
import type { AuthenticatedSession, RoutedRequest } from "./host-router.ts";
import type { HarnessEnrollmentLifecycleRuntime } from "./harness-enrollment-lifecycle.ts";
import {
  invalidPayload,
  protocolError,
  routedError,
  routedPayload,
  unpackRequest,
} from "./host-router-helpers-misc.ts";

export type HarnessRoutingService = Pick<
  HarnessServiceRuntime,
  "isRecovered" | "listHarnesses" | "probeHarness" |
    "beginHarnessAuthentication" | "cancelHarnessAuthentication"
> & Partial<Pick<HarnessServiceRuntime, "setHarnessAccountSource">>;

export type HarnessHostService = HarnessRoutingService & HarnessEnrollmentLifecycleRuntime & {
  readonly supportsModel?: (harnessRef: string, modelRef: string) => boolean;
};

export function completeHarnessHostService(value: HarnessRoutingService): value is HarnessHostService {
  const candidate = value as Partial<HarnessHostService>;
  return typeof candidate.handleGoverningGrantRevoked === "function" &&
    typeof candidate.handleGoverningGrantExpired === "function" &&
    typeof candidate.expireDueFlow === "function" &&
    typeof candidate.nextExpiryDeadlineMilliseconds === "function";
}

export function assertHarnessServiceOffer(
  capabilities: readonly { readonly name: string; readonly version: number }[],
  service: HarnessHostService | undefined,
): void {
  const offered = capabilities.some((capability) =>
    capability.name === "profile.harness" && capability.version === 1
  );
  if (offered && (service === undefined || !completeHarnessHostService(service) || !service.isRecovered())) {
    throw new TypeError("profile.harness/1 requires explicitly recovered enrollment runtime");
  }
}

function viewer(session: AuthenticatedSession) {
  return {
    principalUid: session.principal.principalUid,
    sessionUid: session.sessionUid,
    ...(session.clientUid === undefined ? {} : { clientUid: session.clientUid }),
  };
}

function failure(requestUid: string, error: unknown): RoutedRequest {
  if (!(error instanceof HarnessServiceRuntimeError)) {
    return routedError(requestUid, protocolError(ErrorCode.INTERNAL, "Harness operation failed"));
  }
  const code = error.code === "INVALID_ARGUMENT" || error.code === "IDEMPOTENCY_CONFLICT"
    ? ErrorCode.INVALID_ARGUMENT
    : error.code === "PERMISSION_DENIED"
    ? ErrorCode.PERMISSION_DENIED
    : error.code === "RESOURCE_EXHAUSTED"
    ? ErrorCode.RESOURCE_EXHAUSTED
    : ErrorCode.CAPABILITY_UNAVAILABLE;
  const retryAfter = error.code === "RESOURCE_EXHAUSTED" &&
      error.retryAfterMilliseconds !== undefined
    ? create(DurationSchema, {
      seconds: BigInt(Math.floor(error.retryAfterMilliseconds / 1_000)),
      nanos: (error.retryAfterMilliseconds % 1_000) * 1_000_000,
    })
    : undefined;
  const value = protocolError(
    code,
    "Harness operation is unavailable",
    retryAfter !== undefined,
  );
  value.retryAfter = retryAfter;
  return routedError(requestUid, value);
}

export function routeHarnessList(
  runtime: HarnessRoutingService,
  session: AuthenticatedSession,
  request: Request,
): RoutedRequest {
  const input = unpackRequest(request, ListHarnessesRequestSchema);
  if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
  try {
    return routedPayload(request.requestUid, ListHarnessesResponseSchema,
      runtime.listHarnesses(input, viewer(session)));
  } catch (error) {
    return failure(request.requestUid, error);
  }
}

export async function routeHarnessAsync(
  runtime: HarnessRoutingService,
  session: AuthenticatedSession,
  request: Request,
): Promise<RoutedRequest> {
  try {
    if (request.method === HARNESS_METHODS.probe) {
      const input = unpackRequest(request, ProbeHarnessRequestSchema);
      if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
      return routedPayload(request.requestUid, ProbeHarnessResponseSchema,
        await runtime.probeHarness(input, viewer(session)));
    }
    if (request.method === HARNESS_METHODS.begin) {
      const input = unpackRequest(request, BeginHarnessAuthenticationRequestSchema);
      if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
      return routedPayload(request.requestUid, BeginHarnessAuthenticationResponseSchema,
        await runtime.beginHarnessAuthentication(input, viewer(session)));
    }
    if (request.method === HARNESS_METHODS.cancel) {
      const input = unpackRequest(request, CancelHarnessAuthenticationRequestSchema);
      if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
      return routedPayload(request.requestUid, CancelHarnessAuthenticationResponseSchema,
        await runtime.cancelHarnessAuthentication(input, viewer(session)));
    }
    if (request.method === HARNESS_METHODS.accountSource) {
      const input = unpackRequest(request, SetHarnessAccountSourceRequestSchema);
      if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
      const principal = session.principal;
      if (principal.localOwner !== true || principal.kind !== PrincipalKind.HUMAN ||
          principal.disabledAt !== undefined || session.participant.deactivatedAt !== undefined ||
          session.participant.principalUid !== principal.principalUid) {
        return routedError(request.requestUid, protocolError(ErrorCode.PERMISSION_DENIED, "Harness account source requires an active local owner"));
      }
      if (runtime.setHarnessAccountSource === undefined) {
        return routedError(request.requestUid, protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, "Harness method is not implemented"));
      }
      return routedPayload(request.requestUid, SetHarnessAccountSourceResponseSchema,
        await runtime.setHarnessAccountSource(input, viewer(session)));
    }
    return routedError(request.requestUid,
      protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, "Harness method is not implemented"));
  } catch (error) {
    return failure(request.requestUid, error);
  }
}


export function routeHarnessSynchronous(ctx: hcxCtx, request: Request, origin: ConnectionOrigin): RoutedRequest | undefined {
  if (request.method.startsWith(HARNESS_PERMISSION_SERVICE)) return boundedHarnessPermissionReply(ctx, routeHarnessPermission(ctx, request, origin));
  if (request.method === HARNESS_METHODS.list) return routeHarnessList(ctx.configuration.harnessService!, ctx.session!, request);
  if ([HARNESS_METHODS.probe, HARNESS_METHODS.begin, HARNESS_METHODS.cancel, HARNESS_METHODS.accountSource].some(method => method === request.method)) {
    return routedError(request.requestUid, protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, "Harness mutation requires asynchronous request dispatch"));
  }
  return undefined;
}
