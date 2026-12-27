import {
  clone,
  create,
  toBinary,
} from "@bufbuild/protobuf";

import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import {
  AutonomyState,
  ContentPartSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  RevokeAutonomySessionRequestSchema,
  RevokeAutonomySessionResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";

import type {
  Error as ProtocolError,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  MemoryEntryKind,
  MemoryEntrySchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  ArchiveMemoryEntryResponseSchema,
  WriteMemoryEntryResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";

import {
  timestamp,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";

import {
  autonomySessionRevocationFailure,
} from "./host-router-helpers-autonomy.ts";
import {
  canonicalWriteMemoryEntryRequestBytes,
  memoryFailure,
} from "./host-router-helpers-memory.ts";

import {
  compareTimestamp,
  invalidPayload,
  notFound,
  protocolError,
  routedError,
  routedPayload,
  unpackRequest,
} from "./hrh-misc-group1.ts";
import {
  CORE_MEMORY,
} from "./hrouter-group1.ts";
import type {
  RoutedRequest,
} from "./hrouter-misc.ts";
import {
  METHODS,
} from "./hrouter-misc.ts";
import {
  protoJsonResponseFrameByteLength,
} from "./proto-json-frame-codec.ts";

import {
  validTimestamp,
  validUid,
  validUnicodeScalars,
} from "./y-hrh-misc-group0-group0.ts";

import {
  AutonomyMode,
  GrantLevel as GrantLevelValue,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  ArchiveMemoryEntryRequestSchema,
  GetMemoryEntryRequestSchema,
  GetMemoryEntryResponseSchema,
  WriteMemoryEntryRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";
import type {
  Request,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";

import {
  hcxAuthorize,
  hcxCapabilityLimit,
  hcxValidateContentParts,
  type hcxCtx,
} from "./hrouter-connx-group0.ts";

export function hcxRevokeAutonomySession(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, RevokeAutonomySessionRequestSchema);
    if (input instanceof Error) {
      return invalidPayload(request.requestUid, input.message);
    }
    if (
      !validUid(input.autonomySessionUid, "aut") ||
      input.idempotencyKey.length === 0
    ) {
      return invalidPayload(
        request.requestUid,
        "autonomy_session_uid or idempotency_key is invalid");
    }
    const controller =
      ctx.configuration.autonomySessionRevocationController;
    if (controller === undefined) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.CAPABILITY_UNAVAILABLE,
          "RevokeAutonomySession runtime is unavailable"));
    }
    try {
      const result = controller.endAutonomySession(
        input,
        ctx.session!.principal.principalUid,
        ctx.session!.participant.participantUid);
      const errorAfterCleanup = (error: ProtocolError): RoutedRequest => ({
        ...routedError(request.requestUid, error),
        afterResponse: () => {
          void controller.deliverAutonomySessionEnd(result).catch(() => {
            // Durable interruption/teardown journals own retry and recovery.
          });
        },
      });
      const session = result.response.session;
      if (
        session === undefined ||
        session.autonomySessionUid !== input.autonomySessionUid ||
        ![
          AutonomyState.COMPLETED,
          AutonomyState.EXPIRED,
          AutonomyState.REVOKED,
          AutonomyState.SUPERSEDED,
        ].includes(session.state) ||
        (
          !result.replayed &&
          session.state !== AutonomyState.EXPIRED &&
          session.state !== AutonomyState.REVOKED
        ) ||
        !validUid(session.authorizingPrincipalUid, "pri") ||
        !validUid(session.delegatePrincipalUid, "pri") ||
        !validUid(session.delegateParticipantUid, "prt") ||
        !validUid(session.spaceUid, "spc") ||
        (
          session.threadUid !== undefined &&
          !validUid(session.threadUid, "thr")
        ) ||
        (
          session.mode !== AutonomyMode.BALANCED &&
          session.mode !== AutonomyMode.FULL
        ) ||
        session.missionDigestSha256.byteLength !== 32 ||
        session.missionSummary.trim().length === 0 ||
        session.envelope === undefined ||
        session.authorizationMethodRef.trim().length === 0 ||
        session.createdAt === undefined ||
        session.expiresAt === undefined ||
        session.lastActivityAt === undefined ||
        session.endedAt === undefined ||
        (
          session.createdAt !== undefined &&
          !validTimestamp(session.createdAt)
        ) ||
        (
          session.expiresAt !== undefined &&
          !validTimestamp(session.expiresAt)
        ) ||
        (
          session.lastActivityAt !== undefined &&
          !validTimestamp(session.lastActivityAt)
        ) ||
        (
          session.endedAt !== undefined &&
          !validTimestamp(session.endedAt)
        ) ||
        (
          session.createdAt !== undefined &&
          session.expiresAt !== undefined &&
          compareTimestamp(session.createdAt, session.expiresAt) >= 0
        ) ||
        (
          session.createdAt !== undefined &&
          session.lastActivityAt !== undefined &&
          compareTimestamp(session.createdAt, session.lastActivityAt) > 0
        ) ||
        (
          session.lastActivityAt !== undefined &&
          session.endedAt !== undefined &&
          compareTimestamp(session.lastActivityAt, session.endedAt) > 0
        ) ||
        session.grantUids.some((grantUid) => !validUid(grantUid, "grt")) ||
        (
          session.authorizationAssertionSha256 !== undefined &&
          session.authorizationAssertionSha256.byteLength !== 32
        ) ||
        (
          (
            session.state === AutonomyState.REVOKED ||
            session.state === AutonomyState.SUPERSEDED
          )
            ? session.endedByPrincipalUid === undefined ||
              !validUid(session.endedByPrincipalUid, "pri")
            : session.endedByPrincipalUid !== undefined
        )
      ) {
        return errorAfterCleanup(
          protocolError(
            ErrorCode.INTERNAL,
            "RevokeAutonomySession runtime returned inconsistent session truth"));
      }
      const routed = routedPayload(
        request.requestUid,
        RevokeAutonomySessionResponseSchema,
        result.response);
      if (
        protoJsonResponseFrameByteLength(routed.response) >
          ctx.configuration.serverHello.limits!.maxFrameBytes
      ) {
        return errorAfterCleanup(
          protocolError(
            ErrorCode.INTERNAL,
            "RevokeAutonomySession response admission is inconsistent"));
      }
      try {
        controller.adoptAutonomySessionEnd(result);
      } catch (error) {
        return {
          ...autonomySessionRevocationFailure(request.requestUid, error),
          afterResponse: () => {
            void controller.deliverAutonomySessionEnd(result).catch(() => {
              // Durable journals remain startup-recoverable after adoption failure.
            });
          },
        };
      }
      return {
        ...routed,
        afterResponse: () => {
          void controller.deliverAutonomySessionEnd(result).catch(() => {
            // Durable interruption/teardown journals own retry and recovery.
          });
        },
      };
    } catch (error) {
      return autonomySessionRevocationFailure(request.requestUid, error);
    }
  }

export function hcxWriteMemoryEntry(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, WriteMemoryEntryRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (
      !validUid(input.spaceUid, "spc") ||
      ![
        MemoryEntryKind.NOTE,
        MemoryEntryKind.INSTRUCTION,
        MemoryEntryKind.FACT,
        MemoryEntryKind.SUMMARY,
        MemoryEntryKind.REFERENCE,
      ].includes(input.kind) ||
      input.idempotencyKey.length === 0 ||
      (input.supersedesMemoryEntryUid !== undefined &&
        !validUid(input.supersedesMemoryEntryUid, "mem")) ||
      input.tags.some((tag) => !validUnicodeScalars(tag)) ||
      (input.key !== undefined &&
        (input.key.length === 0 || !validUnicodeScalars(input.key)))
    ) {
      return invalidPayload(request.requestUid, "MemoryEntry request fields are invalid");
    }
    if (input.expiresAt !== undefined && !validTimestamp(input.expiresAt)) {
      return invalidPayload(request.requestUid, "expires_at must be a valid timestamp");
    }
    const partError = hcxValidateContentParts(ctx, input.parts);
    if (partError !== undefined) return routedError(request.requestUid, partError);
    const space = ctx.configuration.repository.findSpace(input.spaceUid);
    if (space === undefined) return notFound(request.requestUid, "Space");
    const participantUid = ctx.session!.participant.participantUid;
    if (
      ctx.configuration.repository.participantInSpace(space.spaceUid, participantUid) ===
        undefined
    ) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.FAILED_PRECONDITION,
          "acting Participant is not admitted to the Space"));
    }
    const baseLevel = input.kind === MemoryEntryKind.INSTRUCTION
      ? GrantLevelValue.EXECUTE
      : GrantLevelValue.WRITE;
    const denied = hcxAuthorize(ctx, baseLevel, { spaceUid: space.spaceUid }, CORE_MEMORY);
    if (denied !== undefined) return routedError(request.requestUid, denied);

    const idempotency = {
      principalUid: ctx.session!.principal.principalUid,
      method: METHODS.writeMemoryEntry,
      key: input.idempotencyKey,
      requestBytes: canonicalWriteMemoryEntryRequestBytes(input),
    };
    try {
      const replay = ctx.configuration.repository.writeMemoryEntryIdempotencyResult(
        idempotency);
      if (replay !== undefined) {
        const replayedEntry = replay.entry;
        if (replayedEntry === undefined) {
          return routedError(
            request.requestUid,
            protocolError(ErrorCode.INTERNAL, "stored Memory response is incomplete"));
        }
        if (
          baseLevel !== GrantLevelValue.EXECUTE &&
          replayedEntry.supersedesMemoryEntryUid !== undefined
        ) {
          const predecessor = ctx.configuration.repository.findMemoryEntry(
            replayedEntry.supersedesMemoryEntryUid);
          if (
            predecessor !== undefined &&
            predecessor.createdByParticipantUid !== participantUid
          ) {
            const executeDenied = hcxAuthorize(ctx, 
              GrantLevelValue.EXECUTE,
              { spaceUid: space.spaceUid },
              CORE_MEMORY);
            if (executeDenied !== undefined) {
              return routedError(request.requestUid, executeDenied);
            }
          }
        }
        return routedPayload(request.requestUid, WriteMemoryEntryResponseSchema, replay);
      }
    } catch (error) {
      return memoryFailure(request.requestUid, error);
    }

    const now = ctx.configuration.clock?.() ?? new Date();
    if (
      input.expiresAt !== undefined &&
      compareTimestamp(input.expiresAt, timestamp(now)) <= 0
    ) {
      return invalidPayload(request.requestUid, "expires_at must be a future timestamp");
    }

    let canSupersedeOthers = baseLevel === GrantLevelValue.EXECUTE;
    if (!canSupersedeOthers) {
      const explicit = input.supersedesMemoryEntryUid === undefined
        ? undefined
        : ctx.configuration.repository.findMemoryEntry(
          input.supersedesMemoryEntryUid);
      if (
        input.supersedesMemoryEntryUid !== undefined &&
        explicit === undefined
      ) return notFound(request.requestUid, "superseded MemoryEntry");
      if (explicit !== undefined && explicit.spaceUid !== space.spaceUid) {
        return invalidPayload(
          request.requestUid,
          "supersedes_memory_entry_uid belongs to another Space");
      }
      const keyed = input.key === undefined
        ? undefined
        : ctx.configuration.repository.findCurrentMemoryEntryByKey(
          space.spaceUid,
          input.key);
      if (
        (explicit !== undefined && explicit.createdByParticipantUid !== participantUid) ||
        (keyed !== undefined && keyed.createdByParticipantUid !== participantUid)
      ) {
        const executeDenied = hcxAuthorize(ctx, 
          GrantLevelValue.EXECUTE,
          { spaceUid: space.spaceUid },
          CORE_MEMORY);
        if (executeDenied !== undefined) return routedError(request.requestUid, executeDenied);
        canSupersedeOthers = true;
      }
    }

    const entry = create(MemoryEntrySchema, {
      memoryEntryUid: ctx.configuration.uid("mem"),
      spaceUid: space.spaceUid,
      kind: input.kind,
      parts: input.parts.map((part) => clone(ContentPartSchema, part)),
      tags: [...input.tags],
      ...(input.key === undefined ? {} : { key: input.key }),
      ...(input.supersedesMemoryEntryUid === undefined
        ? {}
        : { supersedesMemoryEntryUid: input.supersedesMemoryEntryUid }),
      createdByParticipantUid: participantUid,
      createdAt: timestamp(now),
      ...(input.expiresAt === undefined
        ? {}
        : { expiresAt: clone(TimestampSchema, input.expiresAt) }),
    });
    const maximumBytes = hcxCapabilityLimit(ctx, 
      CORE_MEMORY,
      "max_memory_entry_bytes");
    if (maximumBytes instanceof Error) {
      return routedError(
        request.requestUid,
        protocolError(ErrorCode.INTERNAL, maximumBytes.message));
    }
    if (
      BigInt(toBinary(MemoryEntrySchema, entry, { writeUnknownFields: false }).byteLength) >
        maximumBytes
    ) {
      return routedError(
        request.requestUid,
        protocolError(
          ErrorCode.RESOURCE_EXHAUSTED,
          "MemoryEntry exceeds max_memory_entry_bytes"));
    }
    try {
      let result;
      try {
        result = ctx.configuration.repository.writeMemoryEntryIdempotent(
          entry,
          idempotency,
          canSupersedeOthers);
      } catch (error) {
        if (
          !canSupersedeOthers &&
          error instanceof DurableLedgerInvariantError &&
          error.message.includes("execute grant required")
        ) {
          const executeDenied = hcxAuthorize(ctx, 
            GrantLevelValue.EXECUTE,
            { spaceUid: space.spaceUid },
            CORE_MEMORY);
          if (executeDenied !== undefined) {
            return routedError(request.requestUid, executeDenied);
          }
          result = ctx.configuration.repository.writeMemoryEntryIdempotent(
            entry,
            idempotency,
            true);
        } else {
          throw error;
        }
      }
      return routedPayload(
        request.requestUid,
        WriteMemoryEntryResponseSchema,
        create(WriteMemoryEntryResponseSchema, { entry: result.entry }));
    } catch (error) {
      return memoryFailure(request.requestUid, error);
    }
  }

export function hcxGetMemoryEntry(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, GetMemoryEntryRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.memoryEntryUid, "mem")) {
      return invalidPayload(request.requestUid, "memory_entry_uid is invalid");
    }
    const retained = ctx.configuration.repository.findMemoryEntry(input.memoryEntryUid);
    if (retained === undefined) return notFound(request.requestUid, "MemoryEntry");
    const denied = hcxAuthorize(ctx, 
      GrantLevelValue.READ,
      { spaceUid: retained.spaceUid },
      CORE_MEMORY);
    if (denied !== undefined) return routedError(request.requestUid, denied);
    try {
      const entry = ctx.configuration.repository.getMemoryEntry(input.memoryEntryUid);
      return routedPayload(
        request.requestUid,
        GetMemoryEntryResponseSchema,
        create(GetMemoryEntryResponseSchema, { entry }));
    } catch (error) {
      return memoryFailure(request.requestUid, error);
    }
  }

export function hcxArchiveMemoryEntry(
  ctx: hcxCtx,
  request: Request,
): RoutedRequest {
    const input = unpackRequest(request, ArchiveMemoryEntryRequestSchema);
    if (input instanceof Error) return invalidPayload(request.requestUid, input.message);
    if (!validUid(input.memoryEntryUid, "mem") || input.idempotencyKey.length === 0) {
      return invalidPayload(
        request.requestUid,
        "memory_entry_uid and idempotency_key must be valid");
    }
    const retained = ctx.configuration.repository.findMemoryEntry(input.memoryEntryUid);
    if (retained === undefined) return notFound(request.requestUid, "MemoryEntry");
    const denied = hcxAuthorize(ctx, 
      GrantLevelValue.WRITE,
      { spaceUid: retained.spaceUid },
      CORE_MEMORY);
    if (denied !== undefined) return routedError(request.requestUid, denied);
    const idempotency = {
      principalUid: ctx.session!.principal.principalUid,
      method: METHODS.archiveMemoryEntry,
      key: input.idempotencyKey,
      requestBytes: toBinary(ArchiveMemoryEntryRequestSchema, input, {
        writeUnknownFields: false,
      }),
    };
    try {
      const replay = ctx.configuration.repository.archiveMemoryEntryIdempotencyResult(
        idempotency);
      if (replay !== undefined) {
        return routedPayload(request.requestUid, ArchiveMemoryEntryResponseSchema, replay);
      }
      const result = ctx.configuration.repository.archiveMemoryEntryIdempotent(
        retained.memoryEntryUid,
        ctx.session!.participant.participantUid,
        ctx.configuration.clock?.() ?? new Date(),
        idempotency);
      return routedPayload(
        request.requestUid,
        ArchiveMemoryEntryResponseSchema,
        create(ArchiveMemoryEntryResponseSchema, { entry: result.entry }));
    } catch (error) {
      return memoryFailure(request.requestUid, error);
    }
  }
