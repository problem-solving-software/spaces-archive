/**
 * Validator and projection helpers extracted from
 * DurableSpaceLedgerRepository (Task 4c).
 *
 * Each was a #private method whose only dependency was #database, with no reference
 * to any other class member. Converted to module-level functions of
 * (database, ...args) so sibling domain modules can call them; ECMAScript #private
 * members cannot cross module boundaries. Behaviour unchanged.
 */

import {
  Database,
} from "bun:sqlite";
import {
  create,
  equals,
  fromBinary,
  toBinary,
} from "@bufbuild/protobuf";

import type {
  Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  SetAnnotationResponse,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  SetAnnotationResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";

import {
  AnnotationSchema,
  TurnSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import type {
  Participant,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type {
  ArtifactVersion,
  MemoryEntry,
  Transfer,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  ArtifactVersionSchema,
  MemoryEntrySchema,
  TransferSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  CommitTransferResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_service_pb.ts";

import {
  PrincipalSchema,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";

import {
  AgentTurnExecutionDatabaseRow,
  TransferRow,
  compareAnnotationOrder,
  decodeSequence,
  decodeStoredCanonical,
  encodeSequence,
  requireSpace,
  terminal,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readOptional,
  readRequired,
  insertIdempotencyResult,
} from "./durable-space-ledger-kernel.ts";
import {
  DurableIdempotencyKey,
  DurablePrincipalAuthorizationSnapshot,
  MAX_UINT64,
  SQLiteBlob,
} from "./durable-space-ledger.ts";

export function principalAuthorizationSnapshotAtInsideTransaction(
  database: Database,
  principalUid: string,
  asOfSeq: number,
): DurablePrincipalAuthorizationSnapshot | undefined {
  const row = database.query(
    `SELECT seq, principal_message, row_digest_sha256
     FROM principal_authorization_mirror_changes
     WHERE principal_uid = ? AND seq <= ?
     ORDER BY seq DESC LIMIT 1`,
  ).get(principalUid, asOfSeq) as {
    seq: number;
    principal_message: SQLiteBlob;
    row_digest_sha256: SQLiteBlob;
  } | null;
  if (row === null) return undefined;
  return {
    principal: decodeStoredCanonical(
      PrincipalSchema,
      row.principal_message,
      "stored Principal authorization mirror is invalid",
    ),
    sourceSeq: row.seq,
    sourceDigestSha256: new Uint8Array(row.row_digest_sha256),
  };
}

export function replayPage(
  database: Database,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
  if (fromSequence < 1n || fromSequence > MAX_UINT64) {
    throw new DurableLedgerInvariantError("resume sequence is outside uint64 event range");
  }
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new DurableLedgerInvariantError("replay page limit must be a positive integer");
  }
  const row = database
    .query("SELECT last_seq FROM stream_heads WHERE space_uid = ?")
    .get(spaceUid) as { last_seq: SQLiteBlob } | null;
  if (row === null) {
    throw new DurableLedgerInvariantError(`Space does not exist: ${spaceUid}`);
  }
  const lastSequence = decodeSequence(row.last_seq);
  const through = throughSequence ?? lastSequence;
  if (through < fromSequence || through > lastSequence) return [];
  const rows = database
    .query(
      "SELECT envelope FROM space_ledger WHERE space_uid = ? AND seq >= ? AND seq <= ? ORDER BY seq LIMIT ?",
    )
    .all(
      spaceUid,
      encodeSequence(fromSequence),
      encodeSequence(through),
      limit,
    ) as Array<{ envelope: SQLiteBlob }>;
  return rows.map(({ envelope }) => fromBinary(EventEnvelopeSchema, envelope));
}

export function writeTransferRow(
  database: Database,
  row: TransferRow): void {
  database.query(
    "UPDATE transfers SET message = ?, failure_code = ? WHERE transfer_uid = ?",
  ).run(
    toBinary(TransferSchema, row.transfer),
    row.failureCode,
    row.transfer.transferUid,
  );
}

export function artifactVersion(
  database: Database,
  artifactUid: string, version: number): ArtifactVersion {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new DurableLedgerInvariantError("ArtifactVersion.version must be positive");
  }
  const row = database.query(
    "SELECT message FROM artifact_versions WHERE artifact_uid = ? AND version = ?",
  ).get(artifactUid, version) as { message: SQLiteBlob } | null;
  if (row === null) throw new DurableLedgerInvariantError("ArtifactVersion does not exist");
  return fromBinary(ArtifactVersionSchema, row.message);
}

export function downloadTransferBytes(
  database: Database,
  row: TransferRow): Uint8Array {
  const payload = database.query(
    "SELECT bytes FROM transfer_payloads WHERE transfer_uid = ?",
  ).get(row.transfer.transferUid) as { bytes: SQLiteBlob } | null;
  if (payload === null) {
    throw new DurableLedgerInvariantError("prepared download payload is missing");
  }
  return new Uint8Array(payload.bytes);
}

export function isBundleStageOwned(
  database: Database,
  stageRef: string): boolean {
  return database.query(
    "SELECT 1 FROM transfers WHERE stage_ref = ? LIMIT 1",
  ).get(stageRef) !== null;
}

export function storeCommitResult(
  database: Database,
  idempotency: DurableIdempotencyKey,
  transfer: Transfer,
  version: ArtifactVersion,
): void {
  insertIdempotencyResult(database, 
    idempotency,
    CommitTransferResponseSchema.typeName,
    toBinary(
      CommitTransferResponseSchema,
      create(CommitTransferResponseSchema, { transfer, createdVersion: version }),
    ),
  );
}

export function deleteUnreferencedBlob(
  database: Database,
  contentSha256: Uint8Array): void {
  const referenced = database.query(
    "SELECT 1 FROM artifact_versions WHERE content_sha256 = ? AND content_evicted = 0 LIMIT 1",
  ).get(contentSha256);
  if (referenced === null) {
    database.query("DELETE FROM artifact_blobs WHERE content_sha256 = ?").run(contentSha256);
  }
}

export function annotationResponse(
  database: Database,
  turnUid: string): SetAnnotationResponse {
  const rows = database
    .query(
      "SELECT message FROM annotations WHERE turn_uid = ? ORDER BY kind, participant_uid, reaction_key",
    )
    .all(turnUid) as Array<{ message: SQLiteBlob }>;
  return create(SetAnnotationResponseSchema, {
    annotations: rows.map(({ message }) =>
      fromBinary(AnnotationSchema, message)
    ).sort(compareAnnotationOrder),
  });
}

export function boardLastSequenceInsideTransaction(
  database: Database,
  spaceUid: string): bigint {
  const row = database
    .query("SELECT last_seq FROM board_stream_heads WHERE space_uid = ?")
    .get(spaceUid) as { last_seq: SQLiteBlob } | null;
  if (row === null) {
    throw new DurableLedgerInvariantError(
      `Board stream does not exist: ${spaceUid}`,
    );
  }
  return decodeSequence(row.last_seq);
}

export function memoryLastSequenceInsideTransaction(
  database: Database,
  spaceUid: string): bigint {
  const row = database
    .query("SELECT last_seq FROM memory_stream_heads WHERE space_uid = ?")
    .get(spaceUid) as { last_seq: SQLiteBlob } | null;
  if (row === null) {
    throw new DurableLedgerInvariantError(
      `Memory stream does not exist: ${spaceUid}`,
    );
  }
  return decodeSequence(row.last_seq);
}

export function currentMemoryEntryForKey(
  database: Database,
  spaceUid: string,
  key: string,
): MemoryEntry | undefined {
  if (key.length === 0) {
    throw new DurableLedgerInvariantError("MemoryEntry.key must not be empty");
  }
  const rows = database
    .query("SELECT message FROM memory_entries WHERE space_uid = ?")
    .all(spaceUid) as Array<{ message: SQLiteBlob }>;
  const matches = rows
    .map(({ message }) => fromBinary(MemoryEntrySchema, message))
    .filter((entry) =>
      entry.key === key &&
      entry.archivedAt === undefined &&
      entry.supersededByMemoryEntryUid === undefined
    );
  if (matches.length > 1) {
    throw new DurableLedgerInvariantError(
      "multiple current MemoryEntries occupy one key",
    );
  }
  return matches[0];
}

export function mutableTurn(
  database: Database,
  spaceUid: string, turnUid: string): Turn {
  const turn = readRequired(database, "turns", "turn_uid", turnUid, TurnSchema);
  requireSpace(turn.spaceUid, spaceUid, "Turn");
  if (terminal(turn.status)) {
    throw new DurableLedgerInvariantError("terminal Turn is immutable");
  }
  return turn;
}

export function storeParticipant(
  database: Database,
  participant: Participant): void {
  const existing = readOptional(database, 
    "participants",
    "participant_uid",
    participant.participantUid,
    ParticipantSchema,
  );
  if (existing !== undefined) {
    if (!equals(ParticipantSchema, existing, participant)) {
      throw new DurableLedgerInvariantError(
        `participant identity is immutable: ${participant.participantUid}`,
      );
    }
    return;
  }
  database
    .query("INSERT INTO participants(participant_uid, message) VALUES (?, ?)")
    .run(
      participant.participantUid,
      toBinary(ParticipantSchema, participant),
    );
}

export function closeThreadVersion(
  database: Database,
  threadUid: string, sequence: bigint): void {
  const result = database
    .query(
      "UPDATE thread_versions SET valid_to_seq = ? WHERE thread_uid = ? AND valid_to_seq IS NULL",
    )
    .run(encodeSequence(sequence), threadUid);
  if (result.changes !== 1) {
    throw new DurableLedgerInvariantError(
      `open Thread history does not exist: ${threadUid}`,
    );
  }
}

export function agentTurnExecutionRow(
  database: Database,
  turnUid: string): AgentTurnExecutionDatabaseRow {
  const row = database.query(
    `SELECT turn_uid, agent_session_uid, current_execution_lease_uid,
            materialized_context_sha256, materialized_context, last_progress_seq
     FROM agent_turn_executions WHERE turn_uid = ?`,
  ).get(turnUid) as AgentTurnExecutionDatabaseRow | null;
  if (row === null) {
    throw new DurableLedgerInvariantError(`Agent Turn execution does not exist: ${turnUid}`);
  }
  return row;
}
