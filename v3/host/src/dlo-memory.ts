/**
 * Ledger operations extracted from DurableSpaceLedgerRepository. Readonly
 * constructor fields are threaded as explicit parameters. Behaviour unchanged.
 */

import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
  fromBinary,
  toBinary,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import type {
  MemoryEvent,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";
import {
  MemoryEntryArchived_ArchiveReason,
  MemoryEntryArchivedSchema,
  MemoryEntrySchema,
  MemoryEventSchema,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";

import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  StreamEndSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";

import {
  compareText,
  compareTimestamps,
  encodeSequence,
  timestamp,
  timestampScalar,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  memoryLastSequenceInsideTransaction,
  updateEntity,
} from "./durable-space-ledger-validators.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import {
  MAX_ASSIGNABLE_SEQUENCE,
} from "./durable-space-ledger.ts";
import {
  MAX_UINT64,
} from "./host-router.ts";

export function appendMemoryEventInsideTransaction(
  database: Database,
  spaceUid: string,
  event: MemoryEvent,
  participantUid: string | undefined,
  emittedAt: Date): EventEnvelope {
  if (event.event.case === undefined) {
    throw new DurableLedgerInvariantError("MemoryEvent event must be set");
  }
  const current = memoryLastSequenceInsideTransaction(database, spaceUid);
  if (current >= MAX_ASSIGNABLE_SEQUENCE) {
    throw new DurableLedgerInvariantError("Memory stream sequence is exhausted");
  }
  const sequence = current + 1n;
  const envelope = create(EventEnvelopeSchema, {
    stream: { scopeUid: spaceUid, kind: StreamKind.MEMORY_EVENTS },
    seq: sequence,
    emittedAt: timestamp(emittedAt),
    participantUid,
    event: { case: "memory", value: clone(MemoryEventSchema, event) },
  });
  database
    .query(
      "INSERT INTO memory_events(space_uid, seq, envelope) VALUES (?, ?, ?)")
    .run(
      spaceUid,
      encodeSequence(sequence),
      toBinary(EventEnvelopeSchema, envelope));
  database
    .query("UPDATE memory_stream_heads SET last_seq = ? WHERE space_uid = ?")
    .run(encodeSequence(sequence), spaceUid);
  return envelope;
}

export function appendMemoryStreamEndInsideTransaction(
  database: Database,
  spaceUid: string,
  participantUid: string,
  emittedAt: Date,
  reason: string): EventEnvelope {
  const current = memoryLastSequenceInsideTransaction(database, spaceUid);
  if (current >= MAX_ASSIGNABLE_SEQUENCE) {
    throw new DurableLedgerInvariantError("Memory stream sequence is exhausted");
  }
  const sequence = current + 1n;
  const envelope = create(EventEnvelopeSchema, {
    stream: { scopeUid: spaceUid, kind: StreamKind.MEMORY_EVENTS },
    seq: sequence,
    emittedAt: timestamp(emittedAt),
    participantUid,
    event: {
      case: "end",
      value: create(StreamEndSchema, { reason }),
    },
  });
  database
    .query(
      "INSERT INTO memory_events(space_uid, seq, envelope) VALUES (?, ?, ?)")
    .run(
      spaceUid,
      encodeSequence(sequence),
      toBinary(EventEnvelopeSchema, envelope));
  database
    .query("UPDATE memory_stream_heads SET last_seq = ? WHERE space_uid = ?")
    .run(encodeSequence(sequence), spaceUid);
  return envelope;
}

export function materializeExpiredMemoryInsideTransaction(
  database: Database,
  spaceUid: string,
  at: Date): readonly EventEnvelope[] {
  const rows = database
    .query("SELECT message FROM memory_entries WHERE space_uid = ?")
    .all(spaceUid) as Array<{ message: SQLiteBlob }>;
  const atTimestamp = timestamp(at);
  const due = rows
    .map(({ message }) => fromBinary(MemoryEntrySchema, message))
    .filter((entry) =>
      entry.archivedAt === undefined &&
      entry.expiresAt !== undefined &&
      compareTimestamps(entry.expiresAt, atTimestamp) <= 0
    )
    .sort((left, right) =>
      compareTimestamps(left.expiresAt!, right.expiresAt!) ||
      compareText(left.memoryEntryUid, right.memoryEntryUid)
    );
  return due.map((entry) => {
    entry.archivedAt = clone(TimestampSchema, atTimestamp);
    updateEntity(database, 
      "memory_entries",
      "memory_entry_uid",
      entry.memoryEntryUid,
      MemoryEntrySchema,
      entry);
    return appendMemoryEventInsideTransaction(database, 
      spaceUid,
      create(MemoryEventSchema, {
        event: {
          case: "entryArchived",
          value: create(MemoryEntryArchivedSchema, {
            memoryEntryUid: entry.memoryEntryUid,
            reason: MemoryEntryArchived_ArchiveReason.EXPIRED,
          }),
        },
      }),
      undefined,
      at);
  });
}

export function replayMemoryPage(
  database: Database,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint): readonly EventEnvelope[] {
  if (fromSequence < 1n || fromSequence > MAX_UINT64) {
    throw new DurableLedgerInvariantError(
      "memory resume sequence is outside uint64 event range");
  }
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new DurableLedgerInvariantError(
      "memory replay page limit must be a positive integer");
  }
  const lastSequence = memoryLastSequenceInsideTransaction(database, spaceUid);
  const through = throughSequence ?? lastSequence;
  if (through < fromSequence || through > lastSequence) return [];
  const rows = database
    .query(
      "SELECT envelope FROM memory_events WHERE space_uid = ? AND seq >= ? AND seq <= ? ORDER BY seq LIMIT ?")
    .all(
      spaceUid,
      encodeSequence(fromSequence),
      encodeSequence(through),
      limit) as Array<{ envelope: SQLiteBlob }>;
  return rows.map(({ envelope }) => fromBinary(EventEnvelopeSchema, envelope));
}

export function appendRestorationMemoryEvent(
  database: Database,
  spaceUid: string,
  event: MemoryEvent,
  emittedAt: MessageShape<typeof TimestampSchema>): EventEnvelope {
  timestampScalar(emittedAt, "Bundle Memory event timestamp");
  const current = memoryLastSequenceInsideTransaction(database, spaceUid);
  if (current >= MAX_ASSIGNABLE_SEQUENCE || event.event.case === undefined) {
    throw new DurableLedgerInvariantError("invalid Bundle Memory restoration event");
  }
  const sequence = current + 1n;
  const envelope = create(EventEnvelopeSchema, {
    stream: { scopeUid: spaceUid, kind: StreamKind.MEMORY_EVENTS },
    seq: sequence,
    emittedAt: clone(TimestampSchema, emittedAt),
    event: { case: "memory", value: clone(MemoryEventSchema, event) },
  });
  database.query(
    "INSERT INTO memory_events(space_uid, seq, envelope) VALUES (?, ?, ?)").run(spaceUid, encodeSequence(sequence), toBinary(EventEnvelopeSchema, envelope));
  database.query("UPDATE memory_stream_heads SET last_seq = ? WHERE space_uid = ?")
    .run(encodeSequence(sequence), spaceUid);
  return envelope;
}
