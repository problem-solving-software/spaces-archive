import {
  Database,
} from "bun:sqlite";
import {
  toBinary,
} from "@bufbuild/protobuf";

import type {
  Thread,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ThreadSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import {
  decodeStoredCanonical,
  encodeSequence,
  requireSpace,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";

import {
  SQLiteBlob,
} from "./durable-space-ledger.ts";

export function readBoardEnvelopeAt(
  database: Database,
  spaceUid: string,
  sequence: bigint,
): EventEnvelope {
  const row = database.query(
    "SELECT envelope FROM board_events WHERE space_uid = ? AND seq = ?",
  ).get(spaceUid, encodeSequence(sequence)) as {
    envelope: SQLiteBlob;
  } | null;
  if (row === null) {
    throw new DurableLedgerInvariantError(
      "Work Dispatch Board evidence is missing",
    );
  }
  return decodeStoredCanonical(
    EventEnvelopeSchema,
    row.envelope,
    "stored Work Dispatch Board envelope is invalid",
  );
}

export function requireEntitySpace(
  database: Database,
  table: string,
  keyColumn: string,
  key: string,
  spaceUid: string,
): void {
  const row = database
    .query(`SELECT space_uid FROM ${table} WHERE ${keyColumn} = ?`)
    .get(key) as { space_uid: string } | null;
  if (row === null) {
    throw new DurableLedgerInvariantError(`${keyColumn} does not exist: ${key}`);
  }
  requireSpace(row.space_uid, spaceUid, keyColumn);
}

export function insertThreadVersion(
  database: Database,
  thread: Thread, sequence: bigint): void {
  database
    .query(
      "INSERT INTO thread_versions(space_uid, thread_uid, valid_from_seq, message) VALUES (?, ?, ?, ?)",
    )
    .run(
      thread.spaceUid,
      thread.threadUid,
      encodeSequence(sequence),
      toBinary(ThreadSchema, thread),
    );
}
