import { create } from "@bufbuild/protobuf";
import { anyPack } from "@bufbuild/protobuf/wkt";
import {
  EvaluateGrantRequestSchema, EvaluateGrantResponseSchema, GrantDenialSchema, GrantLevel,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type { Request } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type { hcxCtx } from "./hrouter-connx-group0.ts";
import type { RoutedRequest } from "./hrouter-misc.ts";
import { invalidPayload, protocolError, routedError, routedPayload, unpackRequest } from "./hrh-misc-group1.ts";
import { validUid } from "./y-hrh-misc-group0-group0.ts";
import { principalReadFailure } from "./host-router-helpers-principal.ts";
import { grantAuthorityCoordinator } from "./host-router-grant-authority.ts";

/** Write-free caller gate and target preflight from one durable authorization snapshot. */
export function hcxEvaluateGrant(ctx: hcxCtx, request: Request): RoutedRequest {
  const input = unpackRequest(request, EvaluateGrantRequestSchema);
  if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
  if (
    !validUid(input.principalUid, "pri") ||
    (input.participantUid !== undefined && !validUid(input.participantUid, "prt")) ||
    (input.spaceUid !== undefined && !validUid(input.spaceUid, "spc")) ||
    (input.terminalUid !== undefined && !validUid(input.terminalUid, "trm")) ||
    input.capability.length === 0 ||
    ![GrantLevel.READ, GrantLevel.WRITE, GrantLevel.EXECUTE].includes(input.level) ||
    input.path === ""
  ) return invalidPayload(request.requestUid, "EvaluateGrant request is invalid");

  // Lexical normalization alone cannot establish symlink or registry case-policy truth.
  // Keep path preflight unavailable until the canonicalization owner is integrated.
  if (input.path !== undefined) return routedError(request.requestUid,
    protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, "EvaluateGrant path canonicalization is unavailable"));
  const controller = grantAuthorityCoordinator(ctx);
  if (controller === undefined) return routedError(request.requestUid,
    protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, "EvaluateGrant authoritative runtime is unavailable"));
  try {
    const result = controller.evaluateGrantReadOnly(input, {
      principalUid: ctx.session!.principal.principalUid,
      participantUid: ctx.session!.participant.participantUid,
    });
    if (result.case === "denied") return routedError(request.requestUid, create(ErrorSchema, {
      code: ErrorCode.PERMISSION_DENIED,
      message: "grant denied",
      details: [anyPack(GrantDenialSchema, create(GrantDenialSchema, {
        capability: "core.grants/1", requestedLevel: GrantLevel.READ,
        decision: result.callerResponse.decision, denyCause: result.callerResponse.denyCause,
      }))],
    }));
    return routedPayload(request.requestUid, EvaluateGrantResponseSchema, result.targetResponse);
  } catch (error) {
    return principalReadFailure(request.requestUid, error);
  }
}
