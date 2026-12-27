import {
  Database,
} from "bun:sqlite";
import {
  create,
  fromBinary,
  toBinary,
} from "@bufbuild/protobuf";

import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import type {
  Space,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type {
  DeleteSpaceResponse,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";

import {
  DeleteSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";

import {
  normalizeSQLiteError,
  requireUID,
  sameDeleteSpaceRequest,
  timestamp,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  requireLiveSpace,
  idempotencyRow,
  insertIdempotencyResult,
} from "./durable-space-ledger-kernel.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  DurableIdempotencyKey,
} from "./durable-space-ledger.ts";

import {
  IdempotentSpaceDeletionResult,
} from "./durable-space-ledger.ts";

export function ledgerDeleteSpaceIdempotencyResult(
  database: Database,
  idempotency: DurableIdempotencyKey,
): DeleteSpaceResponse | undefined {
    const existing = idempotencyRow(database, idempotency);
    if (existing === null) return undefined;
    if (!sameDeleteSpaceRequest(existing.request, idempotency.requestBytes)) {
      throw new DurableLedgerInvariantError(
        "idempotency key was already used with a different request");
    }
    if (existing.result_type !== DeleteSpaceResponseSchema.typeName) {
      throw new DurableLedgerInvariantError(
        "stored DeleteSpace idempotency result type is invalid");
    }
    return fromBinary(DeleteSpaceResponseSchema, existing.result);
  }

export function ledgerDeleteSpaceIdempotent(
  database: Database,
  spaceUid: string,
  deletedAt: Date,
  idempotency: DurableIdempotencyKey,
): IdempotentSpaceDeletionResult {
    requireUID(spaceUid, "space_uid");
    const transaction = database.transaction(() => {
      const existing = idempotencyRow(database, idempotency);
      if (existing !== null) {
        if (!sameDeleteSpaceRequest(existing.request, idempotency.requestBytes)) {
          throw new DurableLedgerInvariantError(
            "idempotency key was already used with a different request");
        }
        if (existing.result_type !== DeleteSpaceResponseSchema.typeName) {
          throw new DurableLedgerInvariantError(
            "stored DeleteSpace idempotency result type is invalid");
        }
        return {
          response: fromBinary(DeleteSpaceResponseSchema, existing.result),
          replayed: true,
        } satisfies IdempotentSpaceDeletionResult;
      }
      const space = requireLiveSpace(database, spaceUid);
      if (space.status !== SpaceStatus.ARCHIVED) {
        throw new DurableLedgerInvariantError(
          "DeleteSpace requires an archived Space");
      }
      const response = create(DeleteSpaceResponseSchema, {
        spaceUid,
        deletedAt: timestamp(deletedAt),
      });
      database
        .query(
          "INSERT INTO space_tombstones(space_uid, deleted_at) VALUES (?, ?)")
        .run(spaceUid, toBinary(TimestampSchema, response.deletedAt!));
      insertIdempotencyResult(database, 
        idempotency,
        DeleteSpaceResponseSchema.typeName,
        toBinary(DeleteSpaceResponseSchema, response, {
          writeUnknownFields: false,
        }));
      return {
        response,
        replayed: false,
      } satisfies IdempotentSpaceDeletionResult;
    });
    try {
      return transaction.immediate();
    } catch (error) {
      throw normalizeSQLiteError(error);
    }
  }

export function ledgerFindSpace(
  database: Database,
  spaceUid: string,
): Space | undefined {
    const row = database
      .query(
        `SELECT s.message
         FROM spaces s
         LEFT JOIN space_tombstones t ON t.space_uid = s.space_uid
         WHERE s.space_uid = ? AND t.space_uid IS NULL`)
      .get(spaceUid) as { message: SQLiteBlob } | null;
    return row === null ? undefined : fromBinary(SpaceSchema, row.message);
  }

export function ledgerListSpaces(
  database: Database,
): readonly Space[] {
    const rows = database
      .query(
        `SELECT s.message
         FROM spaces s
         LEFT JOIN space_tombstones t ON t.space_uid = s.space_uid
         WHERE t.space_uid IS NULL
         ORDER BY s.space_uid`)
      .all() as Array<{ message: SQLiteBlob }>;
    return rows.map(({ message }) => fromBinary(SpaceSchema, message));
  }
