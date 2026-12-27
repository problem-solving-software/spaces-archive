import type { Request } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import type { hcxCtx } from "./hrouter-connx-group0.ts";
import type { RoutedRequest } from "./hrouter-misc.ts";
import { hcxCreateGrant, hcxGetGrant, hcxRevokeGrant } from "./host-router-grant-mutations.ts";
import { hcxEvaluateGrant } from "./host-router-grant-evaluation.ts";

export const GRANT_POINT_METHODS = {
  getGrant: "spaces.v1.GrantService.GetGrant",
  createGrant: "spaces.v1.GrantService.CreateGrant",
  revokeGrant: "spaces.v1.GrantService.RevokeGrant",
  evaluateGrant: "spaces.v1.GrantService.EvaluateGrant",
} as const;

export function routeGrantPointRequest(ctx: hcxCtx, request: Request): RoutedRequest {
  switch (request.method) {
    case GRANT_POINT_METHODS.getGrant: return hcxGetGrant(ctx, request);
    case GRANT_POINT_METHODS.createGrant: return hcxCreateGrant(ctx, request);
    case GRANT_POINT_METHODS.revokeGrant: return hcxRevokeGrant(ctx, request);
    case GRANT_POINT_METHODS.evaluateGrant: return hcxEvaluateGrant(ctx, request);
    default: throw new Error("unexpected Grant point method");
  }
}
