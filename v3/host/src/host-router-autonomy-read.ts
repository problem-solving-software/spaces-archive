import { anyPack } from "@bufbuild/protobuf/wkt";
import { create } from "@bufbuild/protobuf";
import type { Request } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  GetAutonomySessionRequestSchema, GetAutonomySessionResponseSchema,
  ListAutonomySessionsRequestSchema, ListAutonomySessionsResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
import { AutonomyState, GrantDenialSchema, type GrantDenial } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type { RoutedRequest } from "./hrouter-misc.ts";
import type { hcxCtx } from "./hrouter-connx-group0.ts";
import { grantAuthorityCoordinator } from "./host-router-grant-authority.ts";
import { HostSecurityInvariantError } from "./durable-host-security.ts";
import { ConcealedGrantReadError } from "./durable-grant-management-read.ts";
import { protoJsonResponseFrameByteLength } from "./proto-json-frame-codec.ts";
import {
  autonomySessionFilterBinding, decodeAutonomySessionCursor,
  encodeAutonomySessionCursor, invalidPayload, notFound, protocolError,
  routedError, routedPayload, unpackRequest, validUid, capabilityKey,
} from "./host-router-support.ts";
import { CORE_GRANTS, CORE_GRANTS_VERSION } from "./hrouter-group1.ts";

const STATES = [AutonomyState.ACTIVE, AutonomyState.COMPLETED, AutonomyState.EXPIRED, AutonomyState.REVOKED, AutonomyState.SUPERSEDED] as const;
const actor = (ctx: hcxCtx) => ({ principalUid: ctx.session!.principal.principalUid, participantUid: ctx.session!.participant.participantUid });
const denied = (requestUid: string, denial: GrantDenial): RoutedRequest => routedError(requestUid, create(ErrorSchema, { code: ErrorCode.PERMISSION_DENIED, message: "grant denied", retryable: false, details: [anyPack(GrantDenialSchema, denial)] }));

export function hcxGetAutonomySession(ctx: hcxCtx, request: Request): RoutedRequest {
  const input = unpackRequest(request, GetAutonomySessionRequestSchema);
  if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
  if (!validUid(input.autonomySessionUid, "aut")) return invalidPayload(request.requestUid, "autonomy_session_uid is invalid");
  const controller = grantAuthorityCoordinator(ctx);
  const expiry = ctx.configuration.grantExpiryController;
  if (controller === undefined || expiry === undefined) return routedError(request.requestUid, protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, "Autonomy read runtime is unavailable"));
  let afterResponse: (() => void) | undefined;
  try {
    const result = controller.getAutonomySessionEnforced(input.autonomySessionUid, actor(ctx));
    if (result.case === "missingUnauthorized") return notFound(request.requestUid, "AutonomySession");
    expiry.adoptGrantExpiry(result.grantExpiry);
    afterResponse = () => { void expiry.deliverGrantExpiry(result.grantExpiry).catch(() => {}); };
    if (result.case === "denied") return { ...notFound(request.requestUid, "AutonomySession"), afterResponse };
    if (result.case === "missing") return { ...notFound(request.requestUid, "AutonomySession"), afterResponse };
    const routed = routedPayload(request.requestUid, GetAutonomySessionResponseSchema, create(GetAutonomySessionResponseSchema, { session: result.session }));
    if (protoJsonResponseFrameByteLength(routed.response) > ctx.configuration.serverHello.limits!.maxFrameBytes) return { ...routedError(request.requestUid, protocolError(ErrorCode.RESOURCE_EXHAUSTED, "AutonomySession cannot fit max_frame_bytes")), afterResponse };
    return { ...routed, afterResponse };
  } catch (error) {
    const response = error instanceof ConcealedGrantReadError
      ? notFound(request.requestUid, "AutonomySession")
      : routedError(request.requestUid, protocolError(ErrorCode.INTERNAL, error instanceof HostSecurityInvariantError ? error.message : "AutonomySession read failed"));
    return afterResponse === undefined ? response : { ...response, afterResponse };
  }
}

export function hcxListAutonomySessions(ctx: hcxCtx, request: Request): RoutedRequest {
  const input = unpackRequest(request, ListAutonomySessionsRequestSchema);
  if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
  const states = [...input.states].sort((a, b) => a - b);
  const concreteStates = new Set<number>(STATES);
  if ((input.spaceUid !== undefined && !validUid(input.spaceUid, "spc")) || (input.delegatePrincipalUid !== undefined && !validUid(input.delegatePrincipalUid, "pri")) || states.some((state) => !concreteStates.has(state)) || new Set(states).size !== states.length) return invalidPayload(request.requestUid, "AutonomySession filters are invalid");
  const effectiveStates = states.length === 0 ? [...STATES] : states;
  const maximum = ctx.session!.capabilities.get(capabilityKey(CORE_GRANTS, CORE_GRANTS_VERSION))!.limits.max_grant_page_size;
  if (maximum === undefined || maximum <= 0n) return routedError(request.requestUid, protocolError(ErrorCode.INTERNAL, "Host Grant page limit is unavailable"));
  const requestedLimit = input.limit ?? 0;
  if (BigInt(requestedLimit) > maximum) return routedError(request.requestUid, protocolError(ErrorCode.RESOURCE_EXHAUSTED, "limit exceeds max_grant_page_size"));
  const pageSize = requestedLimit === 0 ? Number(maximum < 50n ? maximum : 50n) : requestedLimit;
  const filterBinding = autonomySessionFilterBinding(ctx.configuration.cursorKey, JSON.stringify([input.spaceUid ?? "", input.delegatePrincipalUid ?? "", effectiveStates]));
  let snapshotSequence: bigint | undefined;
  let after: { readonly startedAuditSequence: bigint; readonly autonomySessionUid: string } | undefined;
  if ((input.cursor ?? "") !== "") {
    const cursor = decodeAutonomySessionCursor(ctx.configuration.cursorKey, input.cursor!);
    if (cursor instanceof Error || cursor.p !== ctx.session!.principal.principalUid || cursor.r !== ctx.session!.revision || cursor.f !== filterBinding) return invalidPayload(request.requestUid, "cursor is invalid for this request");
    snapshotSequence = BigInt(cursor.q); after = { startedAuditSequence: BigInt(cursor.s), autonomySessionUid: cursor.l };
  }
  const controller = grantAuthorityCoordinator(ctx);
  const expiry = ctx.configuration.grantExpiryController;
  if (controller === undefined || expiry === undefined) return routedError(request.requestUid, protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, "Autonomy read runtime is unavailable"));
  let afterResponse: (() => void) | undefined;
  try {
    const result = controller.listAutonomySessionsEnforced({ states: effectiveStates, limit: pageSize, ...(input.spaceUid === undefined ? {} : { spaceUid: input.spaceUid }), ...(input.delegatePrincipalUid === undefined ? {} : { delegatePrincipalUid: input.delegatePrincipalUid }), ...(snapshotSequence === undefined ? {} : { snapshotSequence }), ...(after === undefined ? {} : { after }) }, actor(ctx));
    expiry.adoptGrantExpiry(result.grantExpiry);
    afterResponse = () => { void expiry.deliverGrantExpiry(result.grantExpiry).catch(() => {}); };
    if (result.case === "denied") return { ...denied(request.requestUid, result.denial), afterResponse };
    if (result.case === "missingSpace") return { ...notFound(request.requestUid, "Space"), afterResponse };
    const page = result.page;
    const candidateFor = (count: number): RoutedRequest => {
      const hasMore = count < page.sessions.length || page.next !== undefined;
      const last = page.orders[count - 1];
      if (hasMore && last === undefined) throw new HostSecurityInvariantError("AutonomySession page continuation is unavailable");
      const nextCursor = !hasMore ? undefined : encodeAutonomySessionCursor(ctx.configuration.cursorKey, { v: 1, k: "autonomy-sessions", p: ctx.session!.principal.principalUid, r: ctx.session!.revision, f: filterBinding, q: page.snapshotSequence.toString(), s: last!.startedAuditSequence.toString(), l: last!.autonomySessionUid });
      return routedPayload(request.requestUid, ListAutonomySessionsResponseSchema, create(ListAutonomySessionsResponseSchema, { sessions: [...page.sessions.slice(0, count)], ...(nextCursor === undefined ? {} : { nextCursor }), asOfSeq: page.snapshotSequence }));
    };
    const full = candidateFor(page.sessions.length);
    if (protoJsonResponseFrameByteLength(full.response) <= ctx.configuration.serverHello.limits!.maxFrameBytes) return { ...full, afterResponse };
    let low = 1, high = page.sessions.length - 1, best: RoutedRequest | undefined;
    while (low <= high) { const count = Math.floor((low + high) / 2); const candidate = candidateFor(count); if (protoJsonResponseFrameByteLength(candidate.response) <= ctx.configuration.serverHello.limits!.maxFrameBytes) { best = candidate; low = count + 1; } else high = count - 1; }
    return best === undefined ? { ...routedError(request.requestUid, protocolError(ErrorCode.RESOURCE_EXHAUSTED, "one AutonomySession page row cannot fit max_frame_bytes")), afterResponse } : { ...best, afterResponse };
  } catch (error) {
    const response = routedError(request.requestUid, protocolError(ErrorCode.INTERNAL, error instanceof HostSecurityInvariantError ? error.message : "AutonomySession list failed"));
    return afterResponse === undefined ? response : { ...response, afterResponse };
  }
}
