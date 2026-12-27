import { create } from "@bufbuild/protobuf";
import { anyPack } from "@bufbuild/protobuf/wkt";
import type { Request } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  GrantAuditKind,
  GrantDenialSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ListGrantAuditRequestSchema,
  ListGrantAuditResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type { RoutedRequest } from "./hrouter-misc.ts";
import type { hcxCtx } from "./hrouter-connx-group0.ts";
import { CORE_GRANTS, CORE_GRANTS_VERSION } from "./hrouter-group1.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger.ts";
import { protoJsonResponseFrameByteLength } from "./proto-json-frame-codec.ts";
import {
  capabilityKey,
  decodeGrantAuditCursor,
  encodeGrantAuditCursor,
  grantAuditFilterBinding,
  invalidPayload,
  protocolError,
  routedError,
  routedPayload,
  unpackRequest,
  validTimestamp,
  validUid,
  compareTimestamp,
} from "./host-router-support.ts";
import { grantAuthorityCoordinator } from "./host-router-grant-authority.ts";
import { principalReadFailure } from "./host-router-helpers-principal.ts";

export function hcxListGrantAudit(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
  const input = unpackRequest(request, ListGrantAuditRequestSchema);
  if (input instanceof Error)
    return invalidPayload(request.requestUid, input.message);
  const kinds = [...input.kinds].sort((a, b) => a - b);
  const concreteKinds = [
    GrantAuditKind.EVALUATION_DENIED,
    GrantAuditKind.EVALUATION_PROMPTED,
    GrantAuditKind.PROMPT_RESOLVED,
    GrantAuditKind.GRANT_CREATED,
    GrantAuditKind.GRANT_UPDATED,
    GrantAuditKind.GRANT_REVOKED,
    GrantAuditKind.GRANT_EXPIRED,
    GrantAuditKind.PRINCIPAL_CREATED,
    GrantAuditKind.PRINCIPAL_KEY_ADDED,
    GrantAuditKind.PRINCIPAL_KEY_REMOVED,
    GrantAuditKind.PRINCIPAL_DISABLED,
    GrantAuditKind.AUTONOMY_SESSION_STARTED,
    GrantAuditKind.AUTONOMY_SESSION_ENDED,
    GrantAuditKind.AUTONOMY_DEVIATION_PROMPTED,
    GrantAuditKind.AUTONOMY_SESSION_ACTIVITY_RECORDED,
  ] as const;
  if (
    (input.principalUid !== undefined &&
      !validUid(input.principalUid, "pri")) ||
    (input.capability !== undefined && input.capability.length === 0) ||
    kinds.some(
      (k) => !concreteKinds.includes(k as (typeof concreteKinds)[number]),
    ) ||
    new Set(kinds).size !== kinds.length ||
    (input.occurredFromAt !== undefined &&
      !validTimestamp(input.occurredFromAt)) ||
    (input.occurredBeforeAt !== undefined &&
      !validTimestamp(input.occurredBeforeAt)) ||
    (input.occurredFromAt !== undefined &&
      input.occurredBeforeAt !== undefined &&
      compareTimestamp(input.occurredFromAt, input.occurredBeforeAt) >= 0)
  )
    return invalidPayload(
      request.requestUid,
      "Grant audit filters are invalid",
    );
  const effectiveKinds = kinds.length === 0 ? [...concreteKinds] : kinds;
  const maximum = ctx.session!.capabilities.get(
    capabilityKey(CORE_GRANTS, CORE_GRANTS_VERSION),
  )!.limits.max_grant_page_size;
  if (maximum === undefined || maximum <= 0n)
    return routedError(
      request.requestUid,
      protocolError(ErrorCode.INTERNAL, "Host Grant page limit is unavailable"),
    );
  const requestedLimit = input.limit ?? 0;
  if (BigInt(requestedLimit) > maximum)
    return routedError(
      request.requestUid,
      protocolError(
        ErrorCode.RESOURCE_EXHAUSTED,
        "limit exceeds max_grant_page_size",
      ),
    );
  const pageSize =
    requestedLimit === 0
      ? Number(maximum < 50n ? maximum : 50n)
      : requestedLimit;
  const filterBinding = grantAuditFilterBinding(
    ctx.configuration.cursorKey,
    JSON.stringify([
      effectiveKinds,
      input.principalUid ?? "",
      input.capability ?? "",
      input.occurredFromAt?.seconds.toString() ?? "",
      input.occurredFromAt?.nanos ?? "",
      input.occurredBeforeAt?.seconds.toString() ?? "",
      input.occurredBeforeAt?.nanos ?? "",
    ]),
  );
  let snapshotSequence: bigint | undefined;
  let afterSequence: bigint | undefined;
  if ((input.cursor ?? "") !== "") {
    const cursor = decodeGrantAuditCursor(
      ctx.configuration.cursorKey,
      input.cursor!,
    );
    if (
      cursor instanceof Error ||
      cursor.p !== ctx.session!.principal.principalUid ||
      cursor.r !== ctx.session!.revision ||
      cursor.f !== filterBinding
    )
      return invalidPayload(
        request.requestUid,
        "cursor is invalid for this request",
      );
    snapshotSequence = BigInt(cursor.q);
    afterSequence = BigInt(cursor.s);
  }
  const coordinator = grantAuthorityCoordinator(ctx);
  const expiryController = ctx.configuration.grantExpiryController;
  if (coordinator === undefined || expiryController === undefined)
    return routedError(
      request.requestUid,
      protocolError(
        ErrorCode.CAPABILITY_UNAVAILABLE,
        "ListGrantAudit authoritative runtime is unavailable",
      ),
    );
  let result: ReturnType<typeof coordinator.listGrantAudit>;
  try {
    result = coordinator.listGrantAudit(
      {
        kinds: effectiveKinds,
        limit: pageSize,
        ...(input.principalUid === undefined
          ? {}
          : { principalUid: input.principalUid }),
        ...(input.capability === undefined
          ? {}
          : { capability: input.capability }),
        ...(input.occurredFromAt === undefined
          ? {}
          : { occurredFromAt: input.occurredFromAt }),
        ...(input.occurredBeforeAt === undefined
          ? {}
          : { occurredBeforeAt: input.occurredBeforeAt }),
        ...(snapshotSequence === undefined ? {} : { snapshotSequence }),
        ...(afterSequence === undefined ? {} : { afterSequence }),
      },
      {
        principalUid: ctx.session!.principal.principalUid,
        participantUid: ctx.session!.participant.participantUid,
        ...(ctx.session!.clientUid === undefined
          ? {}
          : { clientUid: ctx.session!.clientUid }),
      },
    );
    expiryController.adoptGrantExpiry(result.grantExpiry);
  } catch (error) {
    return principalReadFailure(request.requestUid, error);
  }
  const deliver = () => {
    void expiryController
      .deliverGrantExpiry(result.grantExpiry)
      .catch(() => {});
  };
  try {
    if (result.case === "denied")
      return {
        ...routedError(
          request.requestUid,
          create(ErrorSchema, {
            code: ErrorCode.PERMISSION_DENIED,
            message: "grant denied",
            retryable: false,
            details: [anyPack(GrantDenialSchema, result.denial)],
          }),
        ),
        afterResponse: deliver,
      };
    if (result.case === "snapshotUnavailable")
      return {
        ...routedError(
          request.requestUid,
          protocolError(
            ErrorCode.FAILED_PRECONDITION,
            "Grant audit snapshot is unavailable",
          ),
        ),
        afterResponse: deliver,
      };
    const page = result.page;
    const maximumFrameBytes =
      ctx.configuration.serverHello.limits!.maxFrameBytes;
    const candidateFor = (count: number): RoutedRequest => {
      const hasMore =
        count < page.records.length || page.nextSequence !== undefined;
      const last = page.records[count - 1]?.seq;
      if (hasMore && last === undefined)
        throw new DurableLedgerInvariantError(
          "Grant audit continuation sequence is unavailable",
        );
      const nextCursor = !hasMore
        ? undefined
        : encodeGrantAuditCursor(ctx.configuration.cursorKey, {
            v: 1,
            k: "grant-audit",
            p: ctx.session!.principal.principalUid,
            r: ctx.session!.revision,
            f: filterBinding,
            q: page.snapshotSequence.toString(),
            s: last!.toString(),
          });
      return routedPayload(
        request.requestUid,
        ListGrantAuditResponseSchema,
        create(ListGrantAuditResponseSchema, {
          records: [...page.records.slice(0, count)],
          ...(nextCursor === undefined ? {} : { nextCursor }),
          asOfSeq: page.snapshotSequence,
        }),
      );
    };
    const full = candidateFor(page.records.length);
    if (protoJsonResponseFrameByteLength(full.response) <= maximumFrameBytes)
      return { ...full, afterResponse: deliver };
    let low = 1,
      high = page.records.length - 1,
      best: RoutedRequest | undefined;
    while (low <= high) {
      const count = Math.floor((low + high) / 2);
      const candidate = candidateFor(count);
      if (
        protoJsonResponseFrameByteLength(candidate.response) <=
        maximumFrameBytes
      ) {
        best = candidate;
        low = count + 1;
      } else high = count - 1;
    }
    return {
      ...(best ??
        routedError(
          request.requestUid,
          protocolError(
            ErrorCode.RESOURCE_EXHAUSTED,
            "one Grant audit page row cannot fit max_frame_bytes",
          ),
        )),
      afterResponse: deliver,
    };
  } catch (error) {
    return {
      ...principalReadFailure(request.requestUid, error),
      afterResponse: deliver,
    };
  }
}
