import {
  fromBinary,
} from "@bufbuild/protobuf";

import type {
  Participant,
  Space,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type {
  DeleteSpaceResponse,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";

import {
  ledgerDeleteSpaceIdempotencyResult,
  ledgerDeleteSpaceIdempotent,
  ledgerFindSpace,
  ledgerListSpaces,
} from "./durable-ledger-api.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  DurableIdempotencyKey,
  IdempotentSpaceDeletionResult,
} from "./durable-space-ledger.ts";

import {
  type lgcCtx,
} from "./dlctx-misc.ts";

export function lgcDeleteSpaceIdempotencyResult(
  ctx: lgcCtx,
  idempotency: DurableIdempotencyKey,
): DeleteSpaceResponse | undefined {
    return ledgerDeleteSpaceIdempotencyResult(ctx.database, idempotency);
  }

export function lgcDeleteSpaceIdempotent(
  ctx: lgcCtx,
  spaceUid: string,
  deletedAt: Date,
  idempotency: DurableIdempotencyKey,
): IdempotentSpaceDeletionResult {
    return ledgerDeleteSpaceIdempotent(ctx.database, spaceUid, deletedAt, idempotency);
  }

export function lgcFindSpace(
  ctx: lgcCtx,
  spaceUid: string,
): Space | undefined {
    return ledgerFindSpace(ctx.database, spaceUid);
  }

export function lgcListSpaces(
  ctx: lgcCtx,

): readonly Space[] {
    return ledgerListSpaces(ctx.database);
  }

export function lgcParticipantInSpace(
  ctx: lgcCtx,
  spaceUid: string,
  participantUid: string,
): Participant | undefined {
    if (lgcFindSpace(ctx, spaceUid) === undefined) return undefined;
    const row = ctx.database
      .query(
        `SELECT p.message
         FROM participants p
         JOIN space_participants sp ON sp.participant_uid = p.participant_uid
         WHERE sp.space_uid = ? AND sp.participant_uid = ?`)
      .get(spaceUid, participantUid) as { message: SQLiteBlob } | null;
    return row === null ? undefined : fromBinary(ParticipantSchema, row.message);
  }
