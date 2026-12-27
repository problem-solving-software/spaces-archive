import { requireHarnessPermissionAuthority, HarnessPermissionUnavailable } from "./harness-permission-guards.ts";
import type { HarnessPermissionPageQuery } from "./harness-permission-page.ts";
import { getGrantEnforced } from "./durable-grant-management-read.ts";
import { listGrantsEnforced } from "./durable-grant-management-list.ts";
import { create } from "@bufbuild/protobuf";
import { GrantDecision, GrantLevel } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { CreateGrantRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import type { CreateExecutionGrantRequest } from "../../sdk/ts/src/gen/spaces/v1/harness_permission_service_pb.ts";
import type { DurableWorkActor } from "./durable-space-ledger.ts";
import type { lg3Ctx } from "./z-durable-ledger-ops2-group0.ts";
import { lg3TrustedNow } from "./z-durable-ledger-ops2-group0.ts";
import type { GrantManagementReadEffects } from "./durable-grant-management-read.ts";
import { createGrantEnforced } from "./durable-grant-creation-enforcement.ts";

/** Repository-owned operations; caller must enter the recovered Principal synchronization gate. */
export function harnessPermissionOperations(ctx: lg3Ctx, effects: GrantManagementReadEffects) {
  return {
    assertAuthority(actor: DurableWorkActor) {
      ctx.database.transaction(() => {
        if (requireHarnessPermissionAuthority(ctx).localOwnerPrincipalUid !== actor.principalUid) throw new HarnessPermissionUnavailable("Harness permission owner authority is inconsistent");
      }).deferred();
    },
    get(grantUid: string, actor: DurableWorkActor) {
      return getGrantEnforced(ctx, grantUid, actor, effects, "harness");
    },
    list(query: HarnessPermissionPageQuery, actor: DurableWorkActor) {
      return listGrantsEnforced(ctx, { ...query, principalUid: actor.principalUid, capability: "profile.harness", decisions: [GrantDecision.ALLOW], includeRevoked: true }, actor, effects, "harness");
    },
    create(request: CreateExecutionGrantRequest, actor: DurableWorkActor, allocate: () => string) {
      const ordinary = create(CreateGrantRequestSchema, {
        idempotencyKey: request.idempotencyKey, reason: request.reason,
        ...(request.expiresAt === undefined ? {} : { expiresAt: request.expiresAt }),
        principalUid: actor.principalUid, capability: "profile.harness", level: GrantLevel.EXECUTE,
        decision: GrantDecision.ALLOW, scope: { scope: { case: "hostWide", value: true } },
      });
      return createGrantEnforced(ctx, ordinary, allocate, actor, lg3TrustedNow(ctx), effects, "harness");
    },
  };
}
