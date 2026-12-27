import {
  create,
  toBinary,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";

import type {
  Error as ProtocolError,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ArtifactKind,
  ArtifactSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  ArchiveArtifactResponseSchema,
  CreateArtifactResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";

import type {
  UsageQueryScope,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  timestamp,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";

import {
  validateUsageQuery,
} from "./host-router-helpers-usage.ts";
import {
  artifactFailure,
  invalidPayload,
  notFound,
  protocolError,
  routedError,
  routedPayload,
  transferFailure,
  unpackRequest,
} from "./hrh-misc-group1.ts";
import {
  CORE_ARTIFACTS,
  CORE_TRANSFER,
  CORE_TRANSFER_VERSION,
  PROFILE_USAGE,
  PROFILE_WORK,
} from "./hrouter-group1.ts";
import type {
  RoutedRequest,
} from "./hrouter-misc.ts";
import {
  METHODS,
} from "./hrouter-misc.ts";
import {
  WorkRpcService,
} from "./work-service.ts";
import {
  validUid,
  validUnicodeScalars,
  workFailure,
} from "./y-hrh-misc-group0-group0.ts";
import type {
  DescMessage,
} from "@bufbuild/protobuf";

import {
  GrantLevel as GrantLevelValue,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  GetWorkAttemptRequestSchema,
  GetWorkAttemptResponseSchema,
  GetWorkItemRequestSchema,
  GetWorkItemResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  GetUsageAttributionRequestSchema,
  GetUsageAttributionResponseSchema,
  GetUsageTotalsRequestSchema,
  GetUsageTotalsResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  AbortTransferRequestSchema,
  AbortTransferResponseSchema,
  ArchiveArtifactRequestSchema,
  CreateArtifactRequestSchema,
  GetArtifactRequestSchema,
  GetArtifactResponseSchema,
  GetTransferRequestSchema,
  GetTransferResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
import type {
  Request,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";

import type {
  StreamRef,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";

import {
  hcxAuthorize,
  hcxCapabilityLimit,
  hcxHasCapability,
  type hcxCtx,
} from "./hrouter-connx-group0.ts";

export function hcxAcceptBinaryTransferChunk(
  ctx: hcxCtx,
  stream: StreamRef,
  sequence: bigint,
  contentType: string,
  payload: Uint8Array,
): ProtocolError | undefined {
    if (ctx.state !== "ready" || ctx.session === undefined) {
      return protocolError(ErrorCode.UNAUTHENTICATED, "session is not ready");
    }
    if (!hcxHasCapability(ctx, CORE_TRANSFER, CORE_TRANSFER_VERSION)) {
      return protocolError(ErrorCode.CAPABILITY_UNAVAILABLE, "core.transfer/1 was not granted");
    }
    if (
      stream.kind !== StreamKind.TRANSFER || !validUid(stream.scopeUid, "trf") ||
      sequence < 1n || contentType !== "application/octet-stream"
    ) return protocolError(ErrorCode.INVALID_ARGUMENT, "binary Transfer chunk header is invalid");
    try {
      ctx.configuration.repository.sendTransferChunk(
        stream.scopeUid, ctx.session.principal.principalUid, sequence - 1n, payload,
        ctx.configuration.clock?.() ?? new Date());
      return undefined;
    } catch (error) {
      const routed = transferFailure("", error);
      return routed.response.result.case === "error"
        ? routed.response.result.value
        : protocolError(ErrorCode.INTERNAL, "binary Transfer chunk failed");
    }
  }

export function hcxGetWorkItem(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, GetWorkItemRequestSchema);
    if (input instanceof Error || !validUid(input.workItemUid, "wrk")) {
      return invalidPayload(request.requestUid, "work_item_uid is invalid");
    }
    const item = ctx.configuration.repository.findWorkItem(input.workItemUid);
    if (
      item === undefined ||
      hcxAuthorize(ctx, 
          GrantLevelValue.READ,
          { spaceUid: item.spaceUid },
          PROFILE_WORK) !== undefined
    ) return notFound(request.requestUid, "WorkItem");
    return routedPayload(
      request.requestUid,
      GetWorkItemResponseSchema,
      create(GetWorkItemResponseSchema, { workItem: item }));
  }

export function hcxControlWorkItem<RequestDesc extends DescMessage, ResponseDesc extends DescMessage>(
  ctx: hcxCtx,
  request: Request,
  requestSchema: RequestDesc,
  responseSchema: ResponseDesc,
  apply: (
      service: WorkRpcService,
      input: MessageShape<RequestDesc>) => MessageShape<ResponseDesc>,
): RoutedRequest {
    const input = unpackRequest(request, requestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    const workItemUid = (input as { workItemUid?: string }).workItemUid;
    if (workItemUid === undefined || !validUid(workItemUid, "wrk")) {
      return invalidPayload(request.requestUid, "work_item_uid is invalid");
    }
    const item = ctx.configuration.repository.findWorkItem(workItemUid);
    if (item === undefined) return notFound(request.requestUid, "WorkItem");
    const denied = hcxAuthorize(ctx, 
      GrantLevelValue.WRITE,
      { spaceUid: item.spaceUid },
      PROFILE_WORK);
    if (denied !== undefined) return routedError(request.requestUid, denied);
    try {
      return routedPayload(
        request.requestUid,
        responseSchema,
        apply(hcxRequiredWorkService(ctx), input));
    } catch (error) { return workFailure(request.requestUid, error); }
  }

export function hcxGetWorkAttempt(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, GetWorkAttemptRequestSchema);
    if (input instanceof Error || !validUid(input.workAttemptUid, "run")) {
      return invalidPayload(request.requestUid, "work_attempt_uid is invalid");
    }
    const attempt = ctx.configuration.repository.findWorkAttempt(
      input.workAttemptUid);
    if (
      attempt === undefined ||
      hcxAuthorize(ctx, 
          GrantLevelValue.READ,
          { spaceUid: attempt.spaceUid },
          PROFILE_WORK) !== undefined
    ) return notFound(request.requestUid, "WorkAttempt");
    return routedPayload(
      request.requestUid,
      GetWorkAttemptResponseSchema,
      create(GetWorkAttemptResponseSchema, { workAttempt: attempt }));
  }

export function hcxRequiredWorkService(
  ctx: hcxCtx,

): WorkRpcService {
    const service = ctx.configuration.workService;
    if (service === undefined) {
      throw new DurableLedgerInvariantError("Work runtime is unavailable");
    }
    return service;
  }

export function hcxGetUsageAttribution(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, GetUsageAttributionRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.turnUid, "trn")) {
      return invalidPayload(request.requestUid, "turn_uid is invalid");
    }
    const spaceUid = ctx.configuration.repository.findTurnSpaceUid(input.turnUid);
    if (spaceUid === undefined) {
      return notFound(request.requestUid, "Usage attribution");
    }
    if (
      hcxAuthorize(ctx, 
        GrantLevelValue.READ,
        { spaceUid },
        PROFILE_USAGE) !== undefined
    ) {
      return notFound(request.requestUid, "Usage attribution");
    }
    const attribution = ctx.configuration.repository.latestUsageAttribution(
      input.turnUid);
    if (attribution === undefined || attribution.spaceUid !== spaceUid) {
      return notFound(request.requestUid, "Usage attribution");
    }
    return routedPayload(
      request.requestUid,
      GetUsageAttributionResponseSchema,
      create(GetUsageAttributionResponseSchema, { attribution }));
  }

export function hcxGetUsageTotals(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, GetUsageTotalsRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    const invalid = validateUsageQuery(
      input.scope,
      input.occurredFromAt,
      input.occurredBeforeAt);
    if (invalid !== undefined) return invalidPayload(request.requestUid, invalid);
    const allowed = hcxUsageAllowedSpaceUids(ctx, input.scope!);
    if (!(allowed instanceof Set)) {
      return routedError(request.requestUid, allowed);
    }
    const totals = ctx.configuration.repository.getUsageTotals({
      scope: input.scope!,
      ...(input.occurredFromAt === undefined
        ? {}
        : { occurredFromAt: input.occurredFromAt }),
      ...(input.occurredBeforeAt === undefined
        ? {}
        : { occurredBeforeAt: input.occurredBeforeAt }),
      allowedSpaceUids: allowed,
    });
    return routedPayload(
      request.requestUid,
      GetUsageTotalsResponseSchema,
      create(GetUsageTotalsResponseSchema, { totals }));
  }

export function hcxUsageAllowedSpaceUids(
  ctx: hcxCtx,
  scope: UsageQueryScope,
): Set<string> | ProtocolError {
    if (scope.subject.case === "hostWide") {
      const denied = hcxAuthorize(ctx, 
        GrantLevelValue.READ,
        { hostWide: true },
        PROFILE_USAGE);
      if (denied !== undefined) return denied;
      return new Set(
        ctx.configuration.repository.listSpaces().map((space) => space.spaceUid));
    }
    return new Set(
      ctx.configuration.repository.listSpaces()
        .filter((space) =>
          hcxAuthorize(ctx, 
            GrantLevelValue.READ,
            { spaceUid: space.spaceUid },
            PROFILE_USAGE) === undefined
        )
        .map((space) => space.spaceUid));
  }

export function hcxCreateArtifact(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, CreateArtifactRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (
      !validUid(input.spaceUid, "spc") || input.idempotencyKey.length === 0 ||
      input.kind < ArtifactKind.FILE || input.kind > ArtifactKind.ARCHIVE ||
      input.name.length === 0 || !validUnicodeScalars(input.name) ||
      !validUnicodeScalars(input.description)
    ) return invalidPayload(request.requestUid, "Artifact create fields are invalid");
    const space = ctx.configuration.repository.findSpace(input.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    const denied = hcxAuthorize(ctx, GrantLevelValue.WRITE, { spaceUid: space.spaceUid }, CORE_ARTIFACTS);
    if (denied !== undefined) return routedError(request.requestUid, denied);
    const artifact = create(ArtifactSchema, {
      artifactUid: ctx.configuration.uid("art"), spaceUid: space.spaceUid,
      kind: input.kind, name: input.name, description: input.description, latestVersion: 0,
      createdByParticipantUid: ctx.session!.participant.participantUid,
      createdAt: timestamp(ctx.configuration.clock?.() ?? new Date()),
    });
    try {
      const result = ctx.configuration.repository.createArtifactIdempotent(artifact, {
        principalUid: ctx.session!.principal.principalUid, method: METHODS.createArtifact,
        key: input.idempotencyKey,
        requestBytes: toBinary(CreateArtifactRequestSchema, input, { writeUnknownFields: false }),
      });
      return routedPayload(request.requestUid, CreateArtifactResponseSchema,
        create(CreateArtifactResponseSchema, { artifact: result.artifact }));
    } catch (error) { return artifactFailure(request.requestUid, error); }
  }

export function hcxGetArtifact(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, GetArtifactRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.artifactUid, "art")) return invalidPayload(request.requestUid, "artifact_uid is invalid");
    try {
      const record = ctx.configuration.repository.getArtifact(input.artifactUid);
      const denied = hcxAuthorize(ctx, GrantLevelValue.READ, { spaceUid: record.artifact.spaceUid }, CORE_ARTIFACTS);
      if (denied !== undefined) return routedError(request.requestUid, denied);
      return routedPayload(request.requestUid, GetArtifactResponseSchema,
        create(GetArtifactResponseSchema, { artifact: record.artifact, versions: [...record.versions] }));
    } catch (error) { return artifactFailure(request.requestUid, error); }
  }

export function hcxArchiveArtifact(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, ArchiveArtifactRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.artifactUid, "art") || input.idempotencyKey.length === 0) {
      return invalidPayload(request.requestUid, "artifact_uid and idempotency_key must be valid");
    }
    let record;
    try { record = ctx.configuration.repository.getArtifact(input.artifactUid); }
    catch (error) { return artifactFailure(request.requestUid, error); }
    const denied = hcxAuthorize(ctx, GrantLevelValue.WRITE, { spaceUid: record.artifact.spaceUid }, CORE_ARTIFACTS);
    if (denied !== undefined) return routedError(request.requestUid, denied);
    try {
      const result = ctx.configuration.repository.archiveArtifactIdempotent(
        input.artifactUid, ctx.session!.participant.participantUid,
        ctx.configuration.clock?.() ?? new Date(), {
          principalUid: ctx.session!.principal.principalUid, method: METHODS.archiveArtifact,
          key: input.idempotencyKey,
          requestBytes: toBinary(ArchiveArtifactRequestSchema, input, { writeUnknownFields: false }),
        });
      return routedPayload(request.requestUid, ArchiveArtifactResponseSchema,
        create(ArchiveArtifactResponseSchema, { artifact: result.artifact }));
    } catch (error) { return artifactFailure(request.requestUid, error); }
  }

export function hcxGetTransfer(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, GetTransferRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.transferUid, "trf")) return invalidPayload(request.requestUid, "transfer_uid is invalid");
    try {
      const transfer = ctx.configuration.repository.getTransfer(
        input.transferUid, ctx.session!.principal.principalUid,
        ctx.configuration.clock?.() ?? new Date());
      return routedPayload(request.requestUid, GetTransferResponseSchema,
        create(GetTransferResponseSchema, { transfer }));
    } catch (error) { return transferFailure(request.requestUid, error); }
  }

export function hcxAbortTransfer(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, AbortTransferRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.transferUid, "trf") || input.idempotencyKey.length === 0) {
      return invalidPayload(request.requestUid, "transfer_uid and idempotency_key must be valid");
    }
    try {
      const result = ctx.configuration.repository.abortTransferIdempotent(
        input.transferUid, ctx.session!.principal.principalUid,
        ctx.configuration.clock?.() ?? new Date(), {
          principalUid: ctx.session!.principal.principalUid, method: METHODS.abortTransfer,
          key: input.idempotencyKey,
          requestBytes: toBinary(AbortTransferRequestSchema, input, { writeUnknownFields: false }),
        });
      return routedPayload(request.requestUid, AbortTransferResponseSchema,
        create(AbortTransferResponseSchema, { transfer: result.transfer }));
    } catch (error) { return transferFailure(request.requestUid, error); }
  }

export function hcxUsagePageSize(
  ctx: hcxCtx,
  limit: number | undefined,
): number | ProtocolError {
    const maximum = hcxCapabilityLimit(ctx, PROFILE_USAGE, "max_usage_page_size");
    if (maximum instanceof Error) {
      return protocolError(ErrorCode.INTERNAL, maximum.message);
    }
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) {
      return protocolError(
        ErrorCode.INVALID_ARGUMENT,
        "limit must be a positive uint32 value");
    }
    if (limit !== undefined && BigInt(limit) > maximum) {
      return protocolError(
        ErrorCode.INVALID_ARGUMENT,
        "limit exceeds max_usage_page_size");
    }
    return limit ?? Number(maximum < 50n ? maximum : 50n);
  }
