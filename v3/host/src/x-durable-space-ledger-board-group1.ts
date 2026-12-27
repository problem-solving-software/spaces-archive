import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";

import type {
  GrantAuditRecord,
  SpaceLedgerEvent,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AskState,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ListGrantAuditResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  BoardEventSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  StreamEndSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  protoJsonSuccessResponseFrameByteLength,
  protoJsonStreamEventFrameByteLength,
} from "./proto-json-frame-codec.ts";
import {
  MAXIMUM_GRANT_AUDIT_PAGE_CURSOR_TOKEN,
} from "./grant-audit-page-cursor.ts";
import {
  boardEventActor,
  bytesEqual,
  decodeSequence,
  encodeSequence,
  sha256,
  timestamp,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
  DurableBoardEventFrameCapacityError,
} from "./durable-space-ledger-errors.ts";
import {
  requireMutableSpace,
  requireParticipant,
} from "./durable-space-ledger-kernel.ts";
import {
  boardLastSequenceInsideTransaction,
  insertAskTemporalIntervalInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import {
  MAX_ASSIGNABLE_SEQUENCE,
  MAX_UINT64,
  SQLiteBlob,
  UINT64_CARDINALITY,
} from "./durable-space-ledger.ts";

export function requireBoardEventFrameCapacity(
  boardEventMaxFrameBytes: number | undefined,
  envelope: EventEnvelope): void {
  const maximum = boardEventMaxFrameBytes;
  if (maximum === undefined) return;
  const actual = protoJsonStreamEventFrameByteLength(envelope);
  if (actual > maximum) {
    throw new DurableBoardEventFrameCapacityError(actual, maximum);
  }
}

export function appendBoardEnvelopeInsideTransaction(
  database: Database,
  boardEventMaxFrameBytes: number | undefined,
  spaceUid: string,
  event: EventEnvelope["event"],
  participantUid: string | undefined,
  emittedAt: Date,
): EventEnvelope {
  const current = boardLastSequenceInsideTransaction(database, spaceUid);
  if (current >= MAX_ASSIGNABLE_SEQUENCE) {
    throw new DurableLedgerInvariantError("Board stream sequence is exhausted");
  }
  const sequence = current + 1n;
  const envelope = create(EventEnvelopeSchema, {
    stream: { scopeUid: spaceUid, kind: StreamKind.BOARD_EVENTS },
    seq: sequence,
    emittedAt: timestamp(emittedAt),
    participantUid,
    event,
  });
  requireBoardEventFrameCapacity(boardEventMaxFrameBytes, envelope);
  const bytes = canonicalProtoBytes(EventEnvelopeSchema, envelope);
  database.query(
    `INSERT INTO board_events(
       space_uid, seq, envelope, envelope_sha256
     ) VALUES (?, ?, ?, ?)`,
  ).run(spaceUid, encodeSequence(sequence), bytes, sha256(bytes));
  database.query(
    "UPDATE board_stream_heads SET last_seq = ? WHERE space_uid = ?",
  ).run(encodeSequence(sequence), spaceUid);
  return envelope;
}

export function appendBoardEventInsideTransaction(
  database: Database,
  boardEventMaxFrameBytes: number | undefined,
  spaceUid: string,
  event: MessageShape<typeof BoardEventSchema>,
  participantUid: string | undefined,
  emittedAt: Date,
): EventEnvelope {
  requireMutableSpace(database, spaceUid);
  const actor = boardEventActor(event);
  const systemActor = actor !== undefined &&
    actor.hostSystem &&
    actor.principalUid === undefined &&
    actor.participantUid === undefined &&
    actor.clientUid === undefined &&
    participantUid === undefined;
  if (
    event.event.case === undefined ||
    actor === undefined ||
    (
      !systemActor &&
      (
        actor.hostSystem ||
        actor.principalUid === undefined ||
        actor.participantUid === undefined ||
        participantUid !== actor.participantUid
      )
    )
  ) {
    throw new DurableLedgerInvariantError(
      "Board event actor attribution is invalid",
    );
  }
  if (systemActor) {
    return appendBoardEnvelopeInsideTransaction(database, boardEventMaxFrameBytes, 
      spaceUid,
      {
        case: "board",
        value: clone(BoardEventSchema, event),
      },
      undefined,
      emittedAt,
    );
  }
  const participant = requireParticipant(database, spaceUid, participantUid!);
  if (
    participant.deactivatedAt !== undefined ||
    participant.principalUid !== actor.principalUid
  ) {
    throw new DurableLedgerInvariantError(
      "Board event actor is not active and principal-bound",
    );
  }
  return appendBoardEnvelopeInsideTransaction(database, boardEventMaxFrameBytes, 
    spaceUid,
    {
      case: "board",
      value: clone(BoardEventSchema, event),
    },
    participantUid,
    emittedAt,
  );
}

export function appendBoardStreamEndInsideTransaction(
  database: Database,
  boardEventMaxFrameBytes: number | undefined,
  spaceUid: string,
  participantUid: string | undefined,
  emittedAt: Date,
  reason: string,
): EventEnvelope {
  return appendBoardEnvelopeInsideTransaction(database, boardEventMaxFrameBytes, 
    spaceUid,
    {
      case: "end",
      value: create(StreamEndSchema, { reason }),
    },
    participantUid,
    emittedAt,
  );
}

export function projectAskTemporalMembershipsInsideTransaction(
  database: Database,
  spaceUid: string,
  event: SpaceLedgerEvent,
  sequence: bigint,
): void {
  if (event.event.case !== "askResolved") return;
  const rows = database.query(
    `SELECT ask_uid, raised_seq, state, valid_from_seq
     FROM ask_versions
     WHERE space_uid = ? AND ask_uid = ?
     ORDER BY state`,
  ).all(spaceUid, event.event.value.askUid) as Array<{
    ask_uid: string;
    raised_seq: SQLiteBlob;
    state: number;
    valid_from_seq: SQLiteBlob;
  }>;
  const pending = rows.find(({ state }) => state === AskState.PENDING);
  const terminal = rows.find(({ state }) => state !== AskState.PENDING);
  if (
    rows.length !== 2 ||
    pending === undefined ||
    terminal === undefined ||
    terminal.state !== event.event.value.state ||
    decodeSequence(terminal.valid_from_seq) !== sequence ||
    !bytesEqual(pending.raised_seq, terminal.raised_seq)
  ) {
    throw new DurableLedgerInvariantError(
      "Ask temporal projection requires one exact resolved version pair",
    );
  }
  const raisedSequence = decodeSequence(pending.raised_seq);
  const pendingSourceSequence = decodeSequence(pending.valid_from_seq);
  if (pendingSourceSequence !== raisedSequence || raisedSequence >= sequence) {
    throw new DurableLedgerInvariantError(
      "Ask temporal projection version interval is invalid",
    );
  }
  insertAskTemporalIntervalInsideTransaction(database, 
    spaceUid,
    pending.ask_uid,
    AskState.PENDING,
    raisedSequence,
    pendingSourceSequence,
    raisedSequence,
    sequence,
  );
  insertAskTemporalIntervalInsideTransaction(database, 
    spaceUid,
    terminal.ask_uid,
    terminal.state as AskState,
    raisedSequence,
    sequence,
    sequence,
    UINT64_CARDINALITY,
  );
}

export function requireGrantAuditQueryRecordFrameCapacity(
  grantAuditEventMaxFrameBytes: number | undefined,
  record: GrantAuditRecord,
): void {
  const maximum = grantAuditEventMaxFrameBytes;
  if (maximum === undefined) return;
  const response = create(ListGrantAuditResponseSchema, {
    records: [record],
    nextCursor: MAXIMUM_GRANT_AUDIT_PAGE_CURSOR_TOKEN,
    asOfSeq: MAX_UINT64,
  });
  const actual = protoJsonSuccessResponseFrameByteLength(
    ListGrantAuditResponseSchema,
    response,
  );
  if (actual > maximum) {
    throw new DurableLedgerInvariantError(
      `${ListGrantAuditResponseSchema.typeName} requires ${actual} bytes, exceeding the configured ${maximum}-byte Grant response frame limit`,
    );
  }
}
