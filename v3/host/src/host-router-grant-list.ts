import { create } from "@bufbuild/protobuf";
import { anyPack } from "@bufbuild/protobuf/wkt";
import type { Request } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  GrantDecision as GrantDecisionValue,
  GrantDenialSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ListGrantsRequestSchema,
  ListGrantsResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import type { RoutedRequest, } from "./hrouter-misc.ts";
import type { hcxCtx } from "./hrouter-connx-group0.ts";
import {
  CORE_GRANTS,
  CORE_GRANTS_VERSION,
} from "./hrouter-group1.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger.ts";
import { protoJsonResponseFrameByteLength } from "./proto-json-frame-codec.ts";
import {
  capabilityKey,
  decodeGrantCursor,
  encodeGrantCursor,
  grantFilterBinding,
  invalidPayload,
  notFound,
  protocolError,
  routedError,
  routedPayload,
  unpackRequest,
  validUid,
} from "./host-router-support.ts";
import { grantAuthorityCoordinator } from "./host-router-grant-authority.ts";
import { principalReadFailure } from "./host-router-helpers-principal.ts";
import { ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";

export function hcxListGrants(ctx: hcxCtx, request: Request): RoutedRequest {
  const input = unpackRequest(request, ListGrantsRequestSchema);
  if (input instanceof Error) {
    return invalidPayload(request.requestUid, input.message);
  }
  const decisions = [...input.decisions].sort((left, right) => left - right);
  if (
    (input.principalUid !== undefined &&
      !validUid(input.principalUid, "pri")) ||
    (input.participantUid !== undefined &&
      !validUid(input.participantUid, "prt")) ||
    (input.capability !== undefined && input.capability.length === 0) ||
    (input.spaceUid !== undefined && !validUid(input.spaceUid, "spc")) ||
    decisions.some((decision) =>
      ![
        GrantDecisionValue.ALLOW,
        GrantDecisionValue.PROMPT,
        GrantDecisionValue.DENY,
      ].includes(decision)
    ) ||
    new Set(decisions).size !== decisions.length
  ) {
    return invalidPayload(
      request.requestUid,
      "Grant filters are invalid",
    );
  }
  const effectiveDecisions = decisions.length === 0
    ? [
      GrantDecisionValue.ALLOW,
      GrantDecisionValue.PROMPT,
      GrantDecisionValue.DENY,
    ]
    : decisions;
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
  const filter = JSON.stringify([
    input.principalUid ?? "",
    input.participantUid ?? "",
    input.capability ?? "",
    effectiveDecisions,
    input.includeRevoked,
    input.spaceUid ?? "",
  ]);
  const filterBinding = grantFilterBinding(
    ctx.configuration.cursorKey,
    filter,
  );
  let snapshotSequence: bigint | undefined;
  let after:
    | { readonly createdAuditSequence: bigint; readonly grantUid: string }
    | undefined;
  if ((input.cursor ?? "") !== "") {
    const cursor = decodeGrantCursor(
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
    snapshotSequence = BigInt(cursor.q);
    after = {
      createdAuditSequence: BigInt(cursor.c),
      grantUid: cursor.l,
    };
  }
  const coordinator = grantAuthorityCoordinator(ctx);
  const expiryController = ctx.configuration.grantExpiryController;
  if (coordinator === undefined || expiryController === undefined) {
    return routedError(request.requestUid, protocolError(ErrorCode.CAPABILITY_UNAVAILABLE,
      "ListGrants authoritative runtime is unavailable"));
  }
  const pageQuery = {
    decisions: effectiveDecisions,
    includeRevoked: input.includeRevoked,
    ...(input.principalUid === undefined ? {} : { principalUid: input.principalUid }),
    ...(input.participantUid === undefined ? {} : { participantUid: input.participantUid }),
    ...(input.capability === undefined ? {} : { capability: input.capability }),
    ...(input.spaceUid === undefined ? {} : { spaceUid: input.spaceUid }),
    ...(after === undefined ? {} : { after }),
  };
  let result: ReturnType<typeof coordinator.listGrants>;
  try {
    result = coordinator.listGrants({
      ...pageQuery,
      limit: pageSize,
      ...(snapshotSequence === undefined ? {} : { snapshotSequence }),
    }, {
      principalUid: ctx.session!.principal.principalUid,
      participantUid: ctx.session!.participant.participantUid,
      ...(ctx.session!.clientUid === undefined ? {} : { clientUid: ctx.session!.clientUid }),
    });
    expiryController.adoptGrantExpiry(result.grantExpiry);
  } catch (error) {
    return principalReadFailure(request.requestUid, error);
  }
  const deliver = () => {
    void expiryController.deliverGrantExpiry(result.grantExpiry).catch(() => {});
  };
  const maximumFrameBytes = ctx.configuration.serverHello.limits!.maxFrameBytes;
  const page = result.case === "page" ? result.page : undefined;
  const candidateFor = (count: number): RoutedRequest => {
    if (page === undefined) throw new DurableLedgerInvariantError("Grant list page is unavailable");
    const hasMore = count < page.grants.length || page.next !== undefined;
    const lastOrder = page.orders[count - 1];
    if (hasMore && lastOrder === undefined) {
      throw new DurableLedgerInvariantError(
        "Grant page continuation order is unavailable",
      );
    }
    const nextCursor = !hasMore
      ? undefined
      : encodeGrantCursor(ctx.configuration.cursorKey, {
        v: 1,
        k: "grants",
        p: ctx.session!.principal.principalUid,
        r: ctx.session!.revision,
        f: filterBinding,
        q: page.snapshotSequence.toString(),
        c: lastOrder!.createdAuditSequence.toString(),
        l: lastOrder!.grantUid,
      });
    return routedPayload(
      request.requestUid,
      ListGrantsResponseSchema,
      create(ListGrantsResponseSchema, {
        grants: [...page.grants.slice(0, count)],
        ...(nextCursor === undefined ? {} : { nextCursor }),
        asOfSeq: page.snapshotSequence,
      }),
    );
  };
  try {
    if (result.case === "denied") {
      return { ...routedError(request.requestUid, create(ErrorSchema, {
        code: ErrorCode.PERMISSION_DENIED, message: "grant denied", retryable: false,
        details: [anyPack(GrantDenialSchema, result.denial)],
      })), afterResponse: deliver };
    }
    if (result.case === "missingSpace") return { ...notFound(request.requestUid, "Space"), afterResponse: deliver };
    const full = candidateFor(page!.grants.length);
    const shaped = protoJsonResponseFrameByteLength(full.response) <= maximumFrameBytes ? full : (() => {
      let low = 1, high = page!.grants.length - 1;
      let best: RoutedRequest | undefined;
      while (low <= high) {
        const count = Math.floor((low + high) / 2);
        const candidate = candidateFor(count);
        if (protoJsonResponseFrameByteLength(candidate.response) <= maximumFrameBytes) { best = candidate; low = count + 1; }
        else high = count - 1;
      }
      return best ?? routedError(request.requestUid, protocolError(ErrorCode.RESOURCE_EXHAUSTED,
        "one Grant page row cannot fit max_frame_bytes"));
    })();
    return { ...shaped, afterResponse: deliver };
  } catch (error) {
    return { ...principalReadFailure(request.requestUid, error), afterResponse: deliver };
  }
}
