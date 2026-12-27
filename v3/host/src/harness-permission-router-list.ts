import { create } from "@bufbuild/protobuf";
import { anyPack } from "@bufbuild/protobuf/wkt";
import type { Request } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { ListExecutionGrantsRequestSchema, ListExecutionGrantsResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/harness_permission_service_pb.ts";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { GrantDenialSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { hcxCtx } from "./hrouter-connx-group0.ts";
import type { RoutedRequest } from "./host-router.ts";
import { decodeGrantCursor, encodeGrantCursor, grantFilterBinding, invalidPayload, protocolError, routedError, routedPayload, unpackRequest } from "./host-router-support.ts";
import { HARNESS_PERMISSIONS, HARNESS_PERMISSION_SERVICE, harnessPermissionRuntime, harnessPermissionFailure, finishHarnessPermissionExpiry, validateHarnessPermissionReply } from "./harness-permission-router-runtime.ts";
import { protoJsonResponseFrameByteLength } from "./proto-json-frame-codec.ts";

export function routeHarnessPermissionList(ctx: hcxCtx, request: Request): RoutedRequest {
  const input = unpackRequest(request, ListExecutionGrantsRequestSchema);
  if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
  const maximum = ctx.session!.capabilities.get(`${HARNESS_PERMISSIONS}/1`)?.limits.max_grant_page_size;
  if (maximum === undefined || maximum < 1n) return routedError(request.requestUid, protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, "Permission page authority unavailable"));
  if (BigInt(input.limit) > maximum) return routedError(request.requestUid, protocolError(ErrorCode.RESOURCE_EXHAUSTED, "limit exceeds max_grant_page_size"));
  const limit = input.limit === 0 ? Number(maximum < 50n ? maximum : 50n) : input.limit;
  const session = ctx.session!;
  const binding = grantFilterBinding(ctx.configuration.cursorKey, JSON.stringify([
    `${HARNESS_PERMISSION_SERVICE}ListExecutionGrants`, ctx.hello.hostUid, session.principal.principalUid,
    "profile.harness", "EXECUTE", "ALLOW", "hostWide", "participant-absent", "include-revoked",
  ]));
  let continuation: { snapshotSequence?: bigint; after?: { createdAuditSequence: bigint; grantUid: string } } = {};
  if (input.cursor !== "") {
    const cursor = decodeGrantCursor(ctx.configuration.cursorKey, input.cursor);
    if (cursor instanceof Error || cursor.p !== session.principal.principalUid || cursor.r !== session.revision || cursor.f !== binding) {
      return invalidPayload(request.requestUid, "cursor is invalid for this request");
    }
    continuation = { snapshotSequence: BigInt(cursor.q), after: { createdAuditSequence: BigInt(cursor.c), grantUid: cursor.l } };
  }
  try {
    const { principal } = harnessPermissionRuntime(ctx.configuration);
    const result = principal.listExecutionGrants({ limit, ...continuation }, {
      principalUid: session.principal.principalUid, participantUid: session.participant.participantUid,
    });
    return finishHarnessPermissionExpiry(ctx, request.requestUid, result.grantExpiry, () => {
      if (result.case === "denied") return routedError(request.requestUid, create(ErrorSchema, {
        code: ErrorCode.PERMISSION_DENIED, message: "grant denied", details: [anyPack(GrantDenialSchema, result.denial)],
      }));
      if (result.case !== "page") throw new Error("Permission list returned unexpected scope");
      const page = result.page;
      if (page.grants.length !== page.orders.length || page.grants.length > limit) throw new Error("Permission list returned invalid bounds");
      for (const [index, grant] of page.grants.entries()) {
        validateHarnessPermissionReply(grant, session.principal.principalUid, page.orders[index]!.grantUid);
      }
      const candidate = (count: number): RoutedRequest => {
        const more = count < page.grants.length || page.next !== undefined;
        const last = page.orders[count - 1];
        if (more && !last) throw new Error("Permission list continuation missing");
        const nextCursor = more ? encodeGrantCursor(ctx.configuration.cursorKey, {
          v: 1, k: "grants", p: session.principal.principalUid, r: session.revision, f: binding,
          q: page.snapshotSequence.toString(), c: last!.createdAuditSequence.toString(), l: last!.grantUid,
        }) : "";
        return routedPayload(request.requestUid, ListExecutionGrantsResponseSchema, create(ListExecutionGrantsResponseSchema, {
          grants: [...page.grants.slice(0, count)], nextCursor, asOfSeq: page.snapshotSequence,
        }));
      };
      const full = candidate(page.grants.length);
      if (protoJsonResponseFrameByteLength(full.response) <= ctx.hello.limits!.maxFrameBytes) return full;
      let low = 1, high = page.grants.length - 1, best: RoutedRequest | undefined;
      while (low <= high) {
        const count = Math.floor((low + high) / 2), result = candidate(count);
        if (protoJsonResponseFrameByteLength(result.response) <= ctx.hello.limits!.maxFrameBytes) { best = result; low = count + 1; }
        else high = count - 1;
      }
      return best ?? routedError(request.requestUid, protocolError(ErrorCode.RESOURCE_EXHAUSTED, "one Grant cannot fit max_frame_bytes"));
    });
  } catch (error) { return harnessPermissionFailure(request.requestUid, error); }
}
