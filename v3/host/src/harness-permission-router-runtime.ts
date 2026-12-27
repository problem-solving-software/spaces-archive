import { ConcealedGrantReadError } from "./durable-grant-management-read.ts";
import { MAXIMUM_PRINCIPAL_PAGE_CURSOR_TOKEN } from "./principal-page-cursor.ts";
import { create } from "@bufbuild/protobuf";
import { anyPack } from "@bufbuild/protobuf/wkt";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { GrantDenialSchema, type Grant } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { HostRouterConfiguration, RoutedRequest } from "./host-router.ts";
import type { hcxCtx } from "./hrouter-connx-group0.ts";
import type { DurableGrantExpiryResult } from "./durable-space-ledger.ts";
import { DurablePrincipalAuthorizationCoordinator } from "./principal-authorization-coordinator.ts";
import { HostWorkerExecutionCoordinator } from "./host-worker-execution-coordinator.ts";
import { HarnessPermissionNotFound, HarnessPermissionOwnerRefused, HarnessPermissionScopeConflict, HarnessPermissionUnavailable, isHarnessExecutionGrant } from "./harness-permission-guards.ts";
import { HarnessPermissionManagementDenied } from "./durable-grant-revocation-authorization.ts";
import { protocolError, routedError, validUid } from "./host-router-support.ts";
import { protoJsonResponseFrameByteLength } from "./proto-json-frame-codec.ts";

export const HARNESS_PERMISSIONS = "profile.harness.permissions";
export const HARNESS_PERMISSION_SERVICE = "spaces.v1.HarnessPermissionService.";

export function harnessPermissionRuntime(configuration: HostRouterConfiguration) {
  const principal = configuration.grantCreationController;
  const worker = configuration.grantRevocationController;
  if (!(principal instanceof DurablePrincipalAuthorizationCoordinator) ||
    !principal.coordinatesRepository(configuration.repository) || !principal.coordinatesTrustStore(configuration.trustStore) ||
    principal !== configuration.principalReadController || principal !== configuration.grantAskAnswerController ||
    !(worker instanceof HostWorkerExecutionCoordinator) || !worker.coordinatesRepository(configuration.repository) ||
    worker !== configuration.grantExpiryController || worker !== configuration.askAnswerController) {
    throw new HarnessPermissionUnavailable("Harness permission requires recovered authoritative owners");
  }
  return { principal, worker };
}

export function assertHarnessPermissionOffer(configuration: HostRouterConfiguration, recovered: boolean): void {
  const offer = configuration.serverHello.capabilities.find(cap => cap.name === HARNESS_PERMISSIONS && cap.version === 1);
  if (!offer) return;
  if (!recovered) throw new TypeError("profile.harness.permissions/1 requires recovered Host construction");
  const { principal } = harnessPermissionRuntime(configuration);
  if (offer.streams.length !== 0 || offer.limits.max_grant_page_size !== BigInt(configuration.repository.maxGrantPageSize()) ||
    configuration.repository.grantAuditEventMaxFrameBytes() !== configuration.serverHello.limits?.maxFrameBytes ||
    !principal.coordinatesReadyHost(configuration.serverHello.hostUid)) {
    throw new TypeError("profile.harness.permissions/1 requires exact recovered page/frame authority");
  }
  principal.assertHarnessPermissionAuthority();
  principal.bindPrincipalReadFrameAdmission(configuration.serverHello.limits!.maxFrameBytes, MAXIMUM_PRINCIPAL_PAGE_CURSOR_TOKEN);
}

export function harnessPermissionFailure(requestUid: string, error: unknown): RoutedRequest {
  if (error instanceof HarnessPermissionManagementDenied) return routedError(requestUid, create(ErrorSchema, {
    code: ErrorCode.PERMISSION_DENIED, message: "grant denied", details: [anyPack(GrantDenialSchema, error.denial)],
  }));
  const code = error instanceof HarnessPermissionOwnerRefused ? ErrorCode.PERMISSION_DENIED
    : error instanceof HarnessPermissionUnavailable ? ErrorCode.CAPABILITY_UNAVAILABLE
    : error instanceof HarnessPermissionScopeConflict ? ErrorCode.FAILED_PRECONDITION
    : error instanceof HarnessPermissionNotFound || error instanceof ConcealedGrantReadError ? ErrorCode.NOT_FOUND
    : error instanceof Error && /idempotency key|idempotency_key|grant_uid is invalid/.test(error.message) ? ErrorCode.INVALID_ARGUMENT
    : ErrorCode.INTERNAL;
  return routedError(requestUid, protocolError(code, code === ErrorCode.INTERNAL ? "Harness permission operation failed" : code === ErrorCode.NOT_FOUND ? "Grant not found" : error instanceof Error ? error.message : "Harness permission operation unavailable"));
}

export function validateHarnessPermissionReply(grant: Grant | undefined, ownerUid: string, grantUid?: string): void {
  if (!grant || !isHarnessExecutionGrant(grant, ownerUid) || !validUid(grant.grantUid, "grt") ||
    (grantUid !== undefined && grant.grantUid !== grantUid) || !validUid(grant.createdByPrincipalUid, "pri") || !grant.createdAt) {
    throw new Error("Harness permission returned inconsistent Grant truth");
  }
}

export function boundedHarnessPermissionReply(ctx: hcxCtx, routed: RoutedRequest): RoutedRequest {
  return protoJsonResponseFrameByteLength(routed.response) <= ctx.hello.limits!.maxFrameBytes ? routed
    : { ...routedError(routed.response.requestUid, protocolError(ErrorCode.RESOURCE_EXHAUSTED, "Grant reply cannot fit max_frame_bytes")), ...(routed.afterResponse ? { afterResponse: routed.afterResponse } : {}) };
}

export function finishHarnessPermissionExpiry(ctx: hcxCtx, requestUid: string, expiry: DurableGrantExpiryResult | undefined, make: () => RoutedRequest): RoutedRequest {
  const { worker } = harnessPermissionRuntime(ctx.configuration);
  const deliver = () => { if (expiry) void worker.deliverGrantExpiry(expiry).catch(() => {}); };
  try {
    if (expiry) worker.adoptGrantExpiry(expiry);
    return { ...boundedHarnessPermissionReply(ctx, make()), afterResponse: deliver };
  } catch (error) { return { ...harnessPermissionFailure(requestUid, error), afterResponse: deliver }; }
}
