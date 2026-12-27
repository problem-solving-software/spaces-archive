import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { timestampScalar } from "./durable-space-ledger-support.ts";
import { create, equals } from "@bufbuild/protobuf";
import type { Request } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { CreateExecutionGrantRequestSchema, CreateExecutionGrantResponseSchema, GetExecutionGrantRequestSchema, GetExecutionGrantResponseSchema, RevokeExecutionGrantRequestSchema, RevokeExecutionGrantResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/harness_permission_service_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type { hcxCtx } from "./hrouter-connx-group0.ts";
import type { ConnectionOrigin, RoutedRequest } from "./host-router.ts";
import { invalidPayload, notFound, protocolError, routedError, routedPayload, unpackRequest, validUid } from "./host-router-support.ts";
import { HARNESS_PERMISSION_SERVICE, harnessPermissionRuntime, harnessPermissionFailure, finishHarnessPermissionExpiry, validateHarnessPermissionReply, boundedHarnessPermissionReply } from "./harness-permission-router-runtime.ts";
import { routeHarnessPermissionList } from "./harness-permission-router-list.ts";
import { revokeHarnessExecutionGrant } from "./host-worker-authority-cutoffs.ts";
import { HarnessPermissionManagementDenied } from "./durable-grant-revocation-authorization.ts";

/** The connection supplies origin; no wire field or Client metadata can override it. */
export function routeHarnessPermission(ctx: hcxCtx, request: Request, origin: ConnectionOrigin): RoutedRequest {
  const session = ctx.session!;
  if (origin !== "loopback" || !session.principal.localOwner || session.principal.disabledAt || session.participant.deactivatedAt) {
    return routedError(request.requestUid, protocolError(ErrorCode.PERMISSION_DENIED, "Harness permission requires an active local-owner loopback session"));
  }
  if (request.method === `${HARNESS_PERMISSION_SERVICE}ListExecutionGrants`) return routeHarnessPermissionList(ctx, request);
  const actor = { principalUid: session.principal.principalUid, participantUid: session.participant.participantUid };
  try {
    const { principal, worker } = harnessPermissionRuntime(ctx.configuration);
    if (request.method === `${HARNESS_PERMISSION_SERVICE}GetExecutionGrant`) {
      const input = unpackRequest(request, GetExecutionGrantRequestSchema);
      if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
      if (!validUid(input.grantUid, "grt")) return invalidPayload(request.requestUid, "grant_uid is invalid");
      const result = principal.getExecutionGrant(input.grantUid, actor);
      return finishHarnessPermissionExpiry(ctx, request.requestUid, result.grantExpiry, () => {
        if (result.case !== "found") return notFound(request.requestUid, "Grant");
        validateHarnessPermissionReply(result.response.grant, actor.principalUid, input.grantUid);
        return routedPayload(request.requestUid, GetExecutionGrantResponseSchema, create(GetExecutionGrantResponseSchema, { grant: result.response.grant }));
      });
    }
    if (request.method === `${HARNESS_PERMISSION_SERVICE}CreateExecutionGrant`) {
      const input = unpackRequest(request, CreateExecutionGrantRequestSchema);
      if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
      if (input.idempotencyKey.length === 0) return invalidPayload(request.requestUid, "idempotency_key is invalid");
      try { if (input.expiresAt) timestampScalar(input.expiresAt, "expires_at"); }
      catch { return invalidPayload(request.requestUid, "expires_at is invalid"); }
      const result = principal.createExecutionGrant(input, actor, () => ctx.configuration.uid("grt"));
      return finishHarnessPermissionExpiry(ctx, request.requestUid, result.case === "created" ? result.result.grantExpiry : result.grantExpiry, () => {
        if (result.case === "denied") return routedError(request.requestUid, result.error);
        validateHarnessPermissionReply(result.result.response.grant, actor.principalUid);
        const expiry = result.result.response.grant!.expiresAt;
        if (input.expiresAt === undefined ? expiry !== undefined : expiry === undefined || !equals(TimestampSchema, expiry, input.expiresAt)) throw new Error("Permission expiry differs from requested expiry");
        return routedPayload(request.requestUid, CreateExecutionGrantResponseSchema, create(CreateExecutionGrantResponseSchema, { grant: result.result.response.grant }));
      });
    }
    if (request.method === `${HARNESS_PERMISSION_SERVICE}RevokeExecutionGrant`) {
      const input = unpackRequest(request, RevokeExecutionGrantRequestSchema);
      if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
      if (!validUid(input.grantUid, "grt") || input.idempotencyKey.length === 0) return invalidPayload(request.requestUid, "grant_uid or idempotency_key is invalid");
      const result = revokeHarnessExecutionGrant(worker, principal, input, actor);
      const deliver = () => { void worker.deliverGrantRevocation(result).catch(() => {}); };
      try {
        worker.adoptGrantRevocation(result);
        validateHarnessPermissionReply(result.response.grant, actor.principalUid, input.grantUid);
        return { ...boundedHarnessPermissionReply(ctx, routedPayload(request.requestUid, RevokeExecutionGrantResponseSchema, create(RevokeExecutionGrantResponseSchema, { grant: result.response.grant }))), afterResponse: deliver };
      } catch (error) { return { ...harnessPermissionFailure(request.requestUid, error), afterResponse: deliver }; }
    }
    return routedError(request.requestUid, protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, "Harness permission method unavailable"));
  } catch (error) {
    if (error instanceof HarnessPermissionManagementDenied) return finishHarnessPermissionExpiry(ctx, request.requestUid, error.precedingExpiry, () => harnessPermissionFailure(request.requestUid, error));
    return harnessPermissionFailure(request.requestUid, error);
  }
}
