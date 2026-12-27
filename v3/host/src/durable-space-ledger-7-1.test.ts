import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  createHash,
} from "node:crypto";
import {
  create,
  fromBinary,
  toBinary,
} from "@bufbuild/protobuf";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  WorkItemState,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  CancelWorkItemRequestSchema,
  StartWorkItemRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  FIXED_DATE,
  createTypedWorkFoundation,
  databasePath,
  manualWorkRequest,
  open,
  sequenceBytes,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("keeps archived Work provenance readable without materializing StreamEnd", () => {
    const repository = open();
    try {
      const foundation = createTypedWorkFoundation(repository, 1_060);
      const actor = {
        principalUid: foundation.principalUid,
        participantUid: foundation.participantUid,
      };
      const created = repository.createWorkItemFoundationIdempotent(
        manualWorkRequest(foundation, transportTestUid("idem", 1_061)),
        transportTestUid("wrk", 1_062),
        actor,
        actor,
        FIXED_DATE,
      );
      repository.cancelWorkItemFoundationIdempotent(
        create(CancelWorkItemRequestSchema, {
          workItemUid: created.response.workItem!.workItemUid,
          idempotencyKey: transportTestUid("idem", 1_063),
          expectedRevisionCount: 1n,
        }),
        actor,
        FIXED_DATE,
      );
      repository.updateSpace(
        foundation.spaceUid,
        { archive: true },
        foundation.participantUid,
        FIXED_DATE,
      );
      const snapshot = repository.listWorkSnapshotPage({
        spaceUid: foundation.spaceUid,
        limit: 10,
      });
      expect(snapshot.snapshotSequence).toBe(3n);
      expect(snapshot.rows).toHaveLength(1);
      expect(snapshot.rows[0]?.row.case).toBe("workItem");
      expect(
        repository.listWorkItemPage({
          spaceUid: foundation.spaceUid,
          limit: 10,
        }).workItems[0]?.state,
      ).toBe(WorkItemState.CANCELLED);
      expect(() =>
        repository.listWorkSnapshotPage({
          spaceUid: foundation.spaceUid,
          limit: 10,
          snapshotSequence: 4n,
        })
      ).toThrow("newer than the Board");
      expect(() =>
        repository.listWorkSnapshotPage({
          spaceUid: foundation.spaceUid,
          limit: 10,
          snapshotSequence: 3n,
          after: {
            rowCase: "workItem",
            uid: transportTestUid("run", 1_064),
          },
        })
      ).toThrow("continuation uid");
    } finally {
      repository.close();
    }
  });

test("closes an empty Board stream durably and publishes only after commit", () => {
    const repository = open();
    try {
      const foundation = createTypedWorkFoundation(repository, 750);
      const commits: Array<[bigint, bigint]> = [];
      repository.observeBoardCommits((commit) => {
        commits.push([commit.firstSequence, commit.lastSequence]);
      });
      const result = repository.updateSpace(
        foundation.spaceUid,
        { archive: true },
        foundation.participantUid,
        FIXED_DATE,
      );
      expect(result.boardEnvelopes?.map((envelope) => envelope.event.case))
        .toEqual(["end"]);
      expect(repository.boardStreamBoundary(foundation.spaceUid)).toEqual({
        lastSequence: 1n,
        retentionFloorSequence: 1n,
      });
      expect(
        repository.replayAcceptedBoardSubscriptionPage(
          foundation.spaceUid,
          1n,
          10,
        )[0]?.event,
      ).toEqual({
        case: "end",
        value: expect.objectContaining({ reason: "space_archived" }),
      });
      expect(commits).toEqual([[1n, 1n]]);
    } finally {
      repository.close();
    }
  });

test("migrates an archived v44 Space to one deterministic Board end", () => {
    const path = databasePath();
    let repository = open(path);
    const foundation = createTypedWorkFoundation(repository, 760);
    const archived = repository.updateSpace(
      foundation.spaceUid,
      { archive: true },
      foundation.participantUid,
      FIXED_DATE,
    );
    repository.close();
    const database = new Database(path, { strict: true });
    database.exec(`
      DROP TRIGGER pending_ask_capacity_update;
      DROP TABLE pending_ask_capacity;
      DROP TRIGGER work_dispatch_state_transitions_update;
      DROP TRIGGER work_dispatch_state_transitions_delete;
      DROP TABLE work_dispatch_state_transitions;
      DROP TRIGGER work_dispatch_state_floors_update;
      DROP TRIGGER work_dispatch_state_floors_delete;
      DROP TABLE work_dispatch_state_floors;
      DROP TABLE work_dispatch_bindings;
      DROP TABLE work_attempts;
      DROP TABLE work_items;
      DROP TABLE board_events;
      DROP TABLE board_stream_heads;
      PRAGMA user_version = 44;
    `);
    database.close(false);

    repository = open(path);
    try {
      const replay = repository.replayAcceptedBoardSubscriptionPage(
        foundation.spaceUid,
        1n,
        10,
      );
      expect(replay).toHaveLength(1);
      expect(replay[0]?.participantUid).toBeUndefined();
      expect(replay[0]?.emittedAt).toEqual(archived.space.archivedAt);
      expect(replay[0]?.event.case).toBe("end");
      expect(
        replay[0]?.event.case === "end"
          ? replay[0].event.value.reason
          : undefined,
      ).toBe("space_archived");
    } finally {
      repository.close();
    }
  });

test("rejects a missing paired WorkAttempt cancellation on restart", () => {
    const path = databasePath();
    const repository = open(path);
    const foundation = createTypedWorkFoundation(repository, 900);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    const created = repository.createWorkItemFoundationIdempotent(
      manualWorkRequest(foundation, transportTestUid("idem", 901)),
      transportTestUid("wrk", 902),
      actor,
      actor,
      FIXED_DATE,
    );
    repository.beginInitialWorkAttemptFoundationIdempotent(
      create(StartWorkItemRequestSchema, {
        workItemUid: created.response.workItem!.workItemUid,
        idempotencyKey: transportTestUid("idem", 903),
        expectedRevisionCount: 1n,
      }),
      transportTestUid("run", 904),
      actor,
      FIXED_DATE,
    );
    repository.cancelWorkItemFoundationIdempotent(
      create(CancelWorkItemRequestSchema, {
        workItemUid: created.response.workItem!.workItemUid,
        idempotencyKey: transportTestUid("idem", 905),
        expectedRevisionCount: 2n,
      }),
      actor,
      FIXED_DATE,
    );
    repository.close();

    const database = new Database(path, { strict: true });
    const row = database.query(
      "SELECT envelope FROM board_events WHERE space_uid = ? AND seq = ?",
    ).get(foundation.spaceUid, sequenceBytes(5n)) as {
      envelope: Uint8Array;
    };
    const ownerEnvelope = fromBinary(EventEnvelopeSchema, row.envelope);
    ownerEnvelope.seq = 4n;
    const ownerBytes = toBinary(EventEnvelopeSchema, ownerEnvelope);
    database.exec(`
      DROP TRIGGER board_events_update;
      DROP TRIGGER board_events_delete;
    `);
    database.query(
      "DELETE FROM board_events WHERE space_uid = ? AND seq = ?",
    ).run(foundation.spaceUid, sequenceBytes(4n));
    database.query(
      `UPDATE board_events
       SET seq = ?, envelope = ?, envelope_sha256 = ?
       WHERE space_uid = ? AND seq = ?`,
    ).run(
      sequenceBytes(4n),
      ownerBytes,
      createHash("sha256").update(ownerBytes).digest(),
      foundation.spaceUid,
      sequenceBytes(5n),
    );
    database.query(
      "UPDATE board_stream_heads SET last_seq = ? WHERE space_uid = ?",
    ).run(sequenceBytes(4n), foundation.spaceUid);
    database.close(false);
    expect(() => open(path)).toThrow("WorkItem revision history is invalid");
  });

test("rejects Board deletion tampering on restart", () => {
    const path = databasePath();
    const repository = open(path);
    const foundation = createTypedWorkFoundation(repository, 770);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    repository.createWorkItemFoundationIdempotent(
      manualWorkRequest(foundation, transportTestUid("idem", 771)),
      transportTestUid("wrk", 772),
      actor,
      actor,
      FIXED_DATE,
    );
    repository.close();
    const database = new Database(path, { strict: true });
    database.exec("DROP TRIGGER board_events_delete");
    database.query(
      "DELETE FROM board_events WHERE space_uid = ?",
    ).run(foundation.spaceUid);
    database.query(
      "UPDATE board_stream_heads SET last_seq = zeroblob(8) WHERE space_uid = ?",
    ).run(foundation.spaceUid);
    database.close(false);
    expect(() => open(path)).toThrow(
      "WorkItem projection and Board history differ",
    );
  });
});
