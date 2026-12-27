import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
  toBinary,
} from "@bufbuild/protobuf";

import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  SpaceLedgerEventSchema,
  ThreadCreatedSchema,
  ThreadSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import type {
  Participant,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  SpaceSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  UsageAttributionRevisionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  UsageAttributionRevision,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  requireUID,
  validateParticipant,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  storeParticipant,
  insertUsageAccountingEntryInsideTransaction,
} from "./durable-space-ledger-validators.ts";

import type {
  AskStorageLimits,
} from "./durable-space-ledger.ts";
import {
  ZERO_SEQUENCE,
} from "./durable-space-ledger.ts";
import {
  CreateDurableSpace,
  DurableLedgerAppend,
} from "./durable-space-ledger.ts";

import {
  admitRequiredParticipantsInsideTransaction,
} from "./dlo-misc-group3.ts";

import {
  appendInsideTransaction,
} from "./z-dlo-misc-group1-group0.ts";

export function createSpaceInsideTransaction(
  database: Database,
  askStorageLimits: AskStorageLimits,
  boardEventMaxFrameBytes: number | undefined,
  clock: () => Date,
  requiredParticipants: readonly Participant[],
  input: CreateDurableSpace): EventEnvelope {
  const { space, defaultThread, creator } = input;
  requireUID(space.spaceUid, "space_uid");
  requireUID(defaultThread.threadUid, "default_thread_uid");
  requireUID(creator.participantUid, "creator participant_uid");
  validateParticipant(creator);
  if (space.defaultThreadUid !== defaultThread.threadUid) {
    throw new DurableLedgerInvariantError(
      "Space.default_thread_uid must name the atomically created Thread");
  }
  if (defaultThread.spaceUid !== space.spaceUid) {
    throw new DurableLedgerInvariantError("default Thread belongs to another Space");
  }
  if (
    space.createdByParticipantUid !== creator.participantUid ||
    defaultThread.createdByParticipantUid !== creator.participantUid
  ) {
    throw new DurableLedgerInvariantError("creator attribution is inconsistent");
  }

  database
    .query("INSERT INTO spaces(space_uid, message) VALUES (?, ?)")
    .run(space.spaceUid, toBinary(SpaceSchema, space));
  storeParticipant(database, creator);
  database
    .query(
      "INSERT INTO space_participants(space_uid, participant_uid) VALUES (?, ?)")
    .run(space.spaceUid, creator.participantUid);
  admitRequiredParticipantsInsideTransaction(database, requiredParticipants, space.spaceUid);
  database
    .query("INSERT INTO stream_heads(space_uid, last_seq) VALUES (?, ?)")
    .run(space.spaceUid, ZERO_SEQUENCE);
  database
    .query("INSERT INTO memory_stream_heads(space_uid, last_seq) VALUES (?, ?)")
    .run(space.spaceUid, ZERO_SEQUENCE);
  database
    .query("INSERT INTO board_stream_heads(space_uid, last_seq) VALUES (?, ?)")
    .run(space.spaceUid, ZERO_SEQUENCE);

  const append: DurableLedgerAppend = {
    event: create(SpaceLedgerEventSchema, {
      event: {
        case: "threadCreated",
        value: create(ThreadCreatedSchema, {
          thread: clone(ThreadSchema, defaultThread),
        }),
      },
    }),
    participantUid: creator.participantUid,
    ...(input.emittedAt === undefined ? {} : { emittedAt: input.emittedAt }),
  };
  return appendInsideTransaction(database, askStorageLimits, boardEventMaxFrameBytes, clock, space.spaceUid, append);
}

export function appendUsageAttributionInsideTransaction(
  database: Database,
  attribution: UsageAttributionRevision,
  allowLeaselessAttribution = false): void {
  if (
    (attribution.executionLeaseUid === undefined && !allowLeaselessAttribution) ||
    attribution.occurredAt === undefined ||
    attribution.accountedAt === undefined
  ) {
    throw new DurableLedgerInvariantError(
      "usage attribution is missing its durable execution binding");
  }
  const message = canonicalProtoBytes(
    UsageAttributionRevisionSchema,
    attribution);
  database.query(
    `INSERT INTO usage_attribution_revisions(
       turn_uid, revision_count, execution_lease_uid, intelligence_lane,
       token_source, terminal, message, occurred_at, accounted_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    attribution.turnUid,
    attribution.usageRevisionCount,
    attribution.executionLeaseUid ?? null,
    attribution.executionLeaseUid === undefined ? 1 : 0,
    attribution.tokenSource,
    attribution.terminal ? 1 : 0,
    message,
    toBinary(TimestampSchema, attribution.occurredAt, {
      writeUnknownFields: false,
    }),
    toBinary(TimestampSchema, attribution.accountedAt, {
      writeUnknownFields: false,
    }));
  insertUsageAccountingEntryInsideTransaction(database, attribution);
}
