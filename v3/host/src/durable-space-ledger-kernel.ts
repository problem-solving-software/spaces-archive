/**
 * Kernel helpers extracted from DurableSpaceLedgerRepository (Task 4b).
 *
 * Each was a #private method whose only dependency was #database (directly or via
 * another helper in this file). ECMAScript #private members are unreachable across
 * module boundaries, so domain modules could not call them; as module-level functions
 * of (database, ...args) they can. Behaviour is unchanged - the class now delegates.
 *
 * Immutable Task 4b split provenance: b16699f.
 */

import type { Database } from "bun:sqlite";
import { fromBinary } from "@bufbuild/protobuf";
import type { DescMessage, MessageShape } from "@bufbuild/protobuf";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import {
  type DurableIdempotencyKey,
  type SQLiteBlob,
} from "./durable-space-ledger.ts";
import { requireUID } from "./durable-space-ledger-support.ts";
import type { Participant, Space } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { ParticipantSchema, SpaceSchema, SpaceStatus } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";

export function readOptional<Desc extends DescMessage>(
  database: Database,
  table: string,
  keyColumn: string,
  key: string,
  schema: Desc,
): MessageShape<Desc> | undefined {
  const row = database
    .query(`SELECT message FROM ${table} WHERE ${keyColumn} = ?`)
    .get(key) as { message: SQLiteBlob } | null;
  return row === null ? undefined : fromBinary(schema, row.message);
}

export function readRequired<Desc extends DescMessage>(
  database: Database,
  table: string,
  keyColumn: string,
  key: string,
  schema: Desc,
): MessageShape<Desc> {
  const value = readOptional(database, table, keyColumn, key, schema);
  if (value === undefined) {
    throw new DurableLedgerInvariantError(`${keyColumn} does not exist: ${key}`);
  }
  return value;
}

export function requireLiveSpace(
  database: Database,
  spaceUid: string): Space {
  requireUID(spaceUid, "space_uid");
  const row = database
    .query(
      `SELECT s.message
       FROM spaces s
       LEFT JOIN space_tombstones t ON t.space_uid = s.space_uid
       WHERE s.space_uid = ? AND t.space_uid IS NULL`,
    )
    .get(spaceUid) as { message: SQLiteBlob } | null;
  if (row === null) {
    throw new DurableLedgerInvariantError(`Space does not exist: ${spaceUid}`);
  }
  return fromBinary(SpaceSchema, row.message);
}

export function requireMutableSpace(
  database: Database,
  spaceUid: string): Space {
  const space = requireLiveSpace(database, spaceUid);
  if (space.status !== SpaceStatus.ACTIVE) {
    throw new DurableLedgerInvariantError("Space is not active");
  }
  return space;
}

export function requireParticipant(
  database: Database,
  spaceUid: string, participantUid: string): Participant {
  const present = database
    .query(
      "SELECT 1 AS present FROM space_participants WHERE space_uid = ? AND participant_uid = ?",
    )
    .get(spaceUid, participantUid);
  if (present === null) {
    throw new DurableLedgerInvariantError(
      `participant is not admitted to Space: ${participantUid}`,
    );
  }
  return readRequired(database, 
    "participants",
    "participant_uid",
    participantUid,
    ParticipantSchema,
  );
}

export function idempotencyRow(
  database: Database,
  idempotency: DurableIdempotencyKey): {
  request: SQLiteBlob;
  result_type: string;
  result: SQLiteBlob;
} | null {
  requireUID(idempotency.principalUid, "idempotency principal_uid");
  requireUID(idempotency.method, "idempotency method");
  requireUID(idempotency.key, "idempotency key");
  if (idempotency.requestBytes.byteLength === 0) {
    throw new DurableLedgerInvariantError(
      "idempotency request bytes must not be empty",
    );
  }
  return database
    .query(
      "SELECT request, result_type, result FROM idempotency_results WHERE principal_uid = ? AND method = ? AND idempotency_key = ?",
    )
    .get(
      idempotency.principalUid,
      idempotency.method,
      idempotency.key,
    ) as {
      request: SQLiteBlob;
      result_type: string;
      result: SQLiteBlob;
    } | null;
}

export function insertIdempotencyResult(
  database: Database,
  idempotency: DurableIdempotencyKey,
  resultType: string,
  result: Uint8Array,
): void {
  database
    .query(
      "INSERT INTO idempotency_results(principal_uid, method, idempotency_key, request, result_type, result) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(
      idempotency.principalUid,
      idempotency.method,
      idempotency.key,
      idempotency.requestBytes,
      resultType,
      result,
    );
}
