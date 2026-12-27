import { clone, create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import type { Thread } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  SpaceLedgerEventSchema,
  ThreadCreatedSchema,
  ThreadSchema,
  ThreadStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { Error as ProtocolError } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { EventEnvelopeSchema } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type { Participant, Space } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type {
  CreateSpaceRequest,
  CreateSpaceResponse,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import { CreateSpaceResponseSchema } from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import { FakeHostBudgets } from "./fake-host-budgets.ts";
import {
  deterministicTimestamp,
  protocolError,
} from "./fake-host-session.ts";

export class FakeHostResources extends FakeHostBudgets {
  createSpace(request: CreateSpaceRequest): CreateSpaceResponse | ProtocolError {
    if (request.name.trim() === "" || request.idempotencyKey === "") {
      return protocolError(
        ErrorCode.INVALID_ARGUMENT,
        "name and idempotency_key must be non-empty",
      );
    }

    const replay = this.createRequests.get(request.idempotencyKey);
    if (replay !== undefined) {
      if (replay[0] !== request.name) {
        return protocolError(
          ErrorCode.INVALID_ARGUMENT,
          "idempotency_key was already used with a different request",
        );
      }
      return clone(CreateSpaceResponseSchema, replay[1]);
    }

    const spaceUid = this.nextUid("spc");
    const threadUid = this.nextUid("thr");
    const createdAt = deterministicTimestamp(this.uidCounter);
    const space = create(SpaceSchema, {
      spaceUid,
      name: request.name,
      status: SpaceStatus.ACTIVE,
      defaultThreadUid: threadUid,
      createdByParticipantUid: this.creatorParticipant.participantUid,
      createdAt,
      updatedAt: clone(TimestampSchema, createdAt),
    });
    const thread = create(ThreadSchema, {
      threadUid,
      spaceUid,
      title: "Main",
      status: ThreadStatus.ACTIVE,
      createdByParticipantUid: this.creatorParticipant.participantUid,
      createdAt: clone(TimestampSchema, createdAt),
      updatedAt: clone(TimestampSchema, createdAt),
    });
    const initialLedgerEvent = create(SpaceLedgerEventSchema, {
      event: {
        case: "threadCreated",
        value: create(ThreadCreatedSchema, {
          thread: clone(ThreadSchema, thread),
        }),
      },
    });
    const initialEnvelope = this.makeLedgerEnvelope(
      spaceUid,
      1n,
      initialLedgerEvent,
      this.creatorParticipant.participantUid,
    );
    const response = create(CreateSpaceResponseSchema, {
      space: clone(SpaceSchema, space),
    });

    // No state is made visible until all members of the creation transaction exist.
    this.spaces.set(spaceUid, space);
    this.threads.set(threadUid, thread);
    this.rosters.set(spaceUid, [
      clone(ParticipantSchema, this.creatorParticipant),
    ]);
    this.ledgers.set(spaceUid, [initialEnvelope]);
    this.retentionFloors.set(spaceUid, 1n);
    this.createRequests.set(request.idempotencyKey, [request.name, response]);

    return clone(CreateSpaceResponseSchema, response);
  }



  compactSpaceLedgerBefore(spaceUid: string, retentionFloorSeq: bigint): void {
    const ledger = this.ledgers.get(spaceUid);
    if (ledger === undefined) {
      throw new RangeError("space does not exist");
    }
    const previousFloor = this.retentionFloors.get(spaceUid) ?? 1n;
    const lastSeq = BigInt(ledger.length);
    if (
      retentionFloorSeq < previousFloor ||
      retentionFloorSeq < 1n ||
      retentionFloorSeq > lastSeq + 1n
    ) {
      throw new RangeError("retention floor must advance within the stream");
    }
    this.retentionFloors.set(spaceUid, retentionFloorSeq);
  }

  readSpace(spaceUid: string): Space | undefined {
    const space = this.spaces.get(spaceUid);
    return space === undefined ? undefined : clone(SpaceSchema, space);
  }

  readThread(threadUid: string): Thread | undefined {
    const thread = this.threads.get(threadUid);
    return thread === undefined ? undefined : clone(ThreadSchema, thread);
  }

  readParticipants(spaceUid: string): Participant[] {
    return (this.rosters.get(spaceUid) ?? []).map((participant) =>
      clone(ParticipantSchema, participant)
    );
  }

  readSpaceLedger(spaceUid: string): EventEnvelope[] {
    return (this.ledgers.get(spaceUid) ?? []).map((envelope) =>
      clone(EventEnvelopeSchema, envelope)
    );
  }

  readRetentionFloorSeq(spaceUid: string): bigint | undefined {
    return this.retentionFloors.get(spaceUid);
  }
}
