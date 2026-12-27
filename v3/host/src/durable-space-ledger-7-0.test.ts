import { describe, expect, test } from "bun:test";
import {
  DEFAULT_WORK_STORAGE_LIMITS,
} from "./durable-space-ledger-7-helpers.ts";
import {
  Database,
} from "bun:sqlite";
import {
  create,
} from "@bufbuild/protobuf";
import {
  WorkAttemptState,
  WorkCancelReason,
  WorkItemState,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  CancelWorkItemRequestSchema,
  PauseWorkItemRequestSchema,
  StartWorkItemRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  WorkRpcService,
} from "./work-service.ts";
import {
  FIXED_DATE,
  createTypedWorkFoundation,
  databasePath,
  manualWorkRequest,
  open,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("scopes one control idempotency key independently per WorkItem", () => {
    const repository = open();
    try {
      const foundation = createTypedWorkFoundation(repository, 840);
      const actor = {
        principalUid: foundation.principalUid,
        participantUid: foundation.participantUid,
      };
      const first = repository.createWorkItemFoundationIdempotent(
        manualWorkRequest(foundation, transportTestUid("idem", 841)),
        transportTestUid("wrk", 842),
        actor,
        actor,
        FIXED_DATE,
      ).response.workItem!;
      const second = repository.createWorkItemFoundationIdempotent(
        manualWorkRequest(foundation, transportTestUid("idem", 843)),
        transportTestUid("wrk", 844),
        actor,
        actor,
        FIXED_DATE,
      ).response.workItem!;
      const sharedKey = transportTestUid("idem", 845);
      for (const workItem of [first, second]) {
        expect(
          repository.pauseWorkItemFoundationIdempotent(
            create(PauseWorkItemRequestSchema, {
              workItemUid: workItem.workItemUid,
              idempotencyKey: sharedKey,
              expectedRevisionCount: 1n,
            }),
            actor,
            FIXED_DATE,
          ).response.workItem?.state,
        ).toBe(WorkItemState.PAUSED);
      }
      expect(repository.boardStreamBoundary(foundation.spaceUid).lastSequence)
        .toBe(4n);
    } finally {
      repository.close();
    }
  });

test("cancels a pristine PENDING attempt before its owner and then archives", () => {
    const path = databasePath();
    let repository = open(path);
    const foundation = createTypedWorkFoundation(repository, 850);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    const created = repository.createWorkItemFoundationIdempotent(
      manualWorkRequest(foundation, transportTestUid("idem", 851)),
      transportTestUid("wrk", 852),
      actor,
      actor,
      FIXED_DATE,
    );
    const started = repository.beginInitialWorkAttemptFoundationIdempotent(
      create(StartWorkItemRequestSchema, {
        workItemUid: created.response.workItem!.workItemUid,
        idempotencyKey: transportTestUid("idem", 853),
        expectedRevisionCount: 1n,
      }),
      transportTestUid("run", 854),
      actor,
      new Date(FIXED_DATE.getTime() + 1_000),
    );
    const commits: Array<[bigint, bigint]> = [];
    repository.observeBoardCommits((commit) => {
      commits.push([commit.firstSequence, commit.lastSequence]);
    });
    const cancelled = repository.cancelWorkItemFoundationIdempotent(
      create(CancelWorkItemRequestSchema, {
        workItemUid: created.response.workItem!.workItemUid,
        idempotencyKey: transportTestUid("idem", 855),
        expectedRevisionCount: 2n,
      }),
      actor,
      new Date(FIXED_DATE.getTime() + 2_000),
    );
    expect(cancelled.response.workItem?.state).toBe(WorkItemState.CANCELLED);
    expect(cancelled.response.workItem?.revisionCount).toBe(3n);
    expect(cancelled.workAttempt?.state).toBe(WorkAttemptState.CANCELLED);
    expect(cancelled.workAttempt?.cancelReason)
      .toBe(WorkCancelReason.WORK_ITEM_CANCELLED);
    expect(cancelled.workAttempt?.terminalAt)
      .toEqual(cancelled.workAttempt?.updatedAt);
    expect(
      repository.replayBoardPage(foundation.spaceUid, 4n, 2)
        .map((envelope) =>
          envelope.event.case === "board"
            ? envelope.event.value.event.case
            : envelope.event.case
        ),
    ).toEqual(["workAttemptUpdated", "workItemUpdated"]);
    expect(commits).toEqual([[4n, 5n]]);
    const replayed = repository.cancelWorkItemFoundationIdempotent(
      create(CancelWorkItemRequestSchema, {
        workItemUid: created.response.workItem!.workItemUid,
        idempotencyKey: transportTestUid("idem", 855),
        expectedRevisionCount: 2n,
      }),
      actor,
      FIXED_DATE,
    );
    expect(replayed).toEqual({
      response: cancelled.response,
      workAttempt: cancelled.workAttempt!,
      replayed: true,
      boardEnvelopes: [],
    });
    expect(commits).toEqual([[4n, 5n]]);
    repository.updateSpace(
      foundation.spaceUid,
      { archive: true },
      foundation.participantUid,
      new Date(FIXED_DATE.getTime() + 3_000),
    );
    repository.close();

    repository = open(path);
    try {
      expect(
        repository.findWorkAttempt(
          started.response.workAttempt!.workAttemptUid,
        ),
      ).toEqual(cancelled.workAttempt);
      expect(repository.boardStreamBoundary(foundation.spaceUid).lastSequence)
        .toBe(6n);
    } finally {
      repository.close();
    }
  });

test("migrates v45 RUNNING ownership before private cancellation", () => {
    const path = databasePath();
    let repository = open(path);
    const foundation = createTypedWorkFoundation(repository, 880);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    const created = repository.createWorkItemFoundationIdempotent(
      manualWorkRequest(foundation, transportTestUid("idem", 881)),
      transportTestUid("wrk", 882),
      actor,
      actor,
      FIXED_DATE,
    );
    repository.beginInitialWorkAttemptFoundationIdempotent(
      create(StartWorkItemRequestSchema, {
        workItemUid: created.response.workItem!.workItemUid,
        idempotencyKey: transportTestUid("idem", 883),
        expectedRevisionCount: 1n,
      }),
      transportTestUid("run", 884),
      actor,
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
      PRAGMA user_version = 45;
    `);
    database.close(false);

    repository = open(path);
    try {
      const migrated = new Database(path, { readonly: true, strict: true });
      expect((migrated.query("PRAGMA user_version").get() as {
        user_version: number;
      }).user_version).toBe(87);
      migrated.close(false);
      expect(
        repository.cancelWorkItemFoundationIdempotent(
          create(CancelWorkItemRequestSchema, {
            workItemUid: created.response.workItem!.workItemUid,
            idempotencyKey: transportTestUid("idem", 885),
            expectedRevisionCount: 2n,
          }),
          actor,
          FIXED_DATE,
        ).response.workItem?.state,
      ).toBe(WorkItemState.CANCELLED);
    } finally {
      repository.close();
    }
  });

test("pages current Work ownership by Space and typed uid across restart", () => {
    const path = databasePath();
    let repository = open(path);
    const foundation = createTypedWorkFoundation(repository, 920);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    const itemUids = [926, 924, 925, 923].map((offset) =>
      transportTestUid("wrk", offset)
    );
    const items = itemUids.map((workItemUid, index) =>
      repository.createWorkItemFoundationIdempotent(
        manualWorkRequest(
          foundation,
          transportTestUid("idem", 930 + index),
        ),
        workItemUid,
        actor,
        actor,
        FIXED_DATE,
      ).response.workItem!
    );
    repository.pauseWorkItemFoundationIdempotent(
      create(PauseWorkItemRequestSchema, {
        workItemUid: items[1]!.workItemUid,
        idempotencyKey: transportTestUid("idem", 940),
        expectedRevisionCount: 1n,
      }),
      actor,
      FIXED_DATE,
    );
    const pending = repository.beginInitialWorkAttemptFoundationIdempotent(
      create(StartWorkItemRequestSchema, {
        workItemUid: items[2]!.workItemUid,
        idempotencyKey: transportTestUid("idem", 941),
        expectedRevisionCount: 1n,
      }),
      transportTestUid("run", 942),
      actor,
      FIXED_DATE,
    );
    const cancelledStart =
      repository.beginInitialWorkAttemptFoundationIdempotent(
        create(StartWorkItemRequestSchema, {
          workItemUid: items[3]!.workItemUid,
          idempotencyKey: transportTestUid("idem", 943),
          expectedRevisionCount: 1n,
        }),
        transportTestUid("run", 944),
        actor,
        FIXED_DATE,
      );
    repository.cancelWorkItemFoundationIdempotent(
      create(CancelWorkItemRequestSchema, {
        workItemUid: items[3]!.workItemUid,
        idempotencyKey: transportTestUid("idem", 945),
        expectedRevisionCount: 2n,
      }),
      actor,
      FIXED_DATE,
    );
    const other = createTypedWorkFoundation(repository, 950);
    repository.createWorkItemFoundationIdempotent(
      manualWorkRequest(other, transportTestUid("idem", 956)),
      transportTestUid("wrk", 957),
      {
        principalUid: other.principalUid,
        participantUid: other.participantUid,
      },
      {
        principalUid: other.principalUid,
        participantUid: other.participantUid,
      },
      FIXED_DATE,
    );

    const first = repository.listWorkItemPage({
      spaceUid: foundation.spaceUid,
      limit: 2,
    });
    expect(first.workItems.map((item) => item.workItemUid)).toEqual(
      [...itemUids].sort().slice(0, 2),
    );
    expect(first.nextWorkItemUid).toBe(first.workItems[1]!.workItemUid);
    const second = repository.listWorkItemPage({
      spaceUid: foundation.spaceUid,
      limit: 2,
      afterWorkItemUid: first.nextWorkItemUid!,
    });
    expect(second.workItems.map((item) => item.workItemUid)).toEqual(
      [...itemUids].sort().slice(2),
    );
    expect(second.nextWorkItemUid).toBeUndefined();
    first.workItems[0]!.title = "caller mutation";
    expect(
      repository.listWorkItemPage({
        spaceUid: foundation.spaceUid,
        limit: 1,
      }).workItems[0]!.title,
    ).toBe("Ship the durable board");

    const attempts = repository.listWorkAttemptPage({
      spaceUid: foundation.spaceUid,
      limit: 10,
    });
    expect(attempts.workAttempts.map((attempt) => [
      attempt.workAttemptUid,
      attempt.state,
    ])).toEqual([
      [pending.response.workAttempt!.workAttemptUid, WorkAttemptState.PENDING],
      [
        cancelledStart.response.workAttempt!.workAttemptUid,
        WorkAttemptState.CANCELLED,
      ],
    ]);
    expect(
      repository.listWorkAttemptPage({
        spaceUid: other.spaceUid,
        limit: 10,
      }).workAttempts,
    ).toEqual([]);
    expect(() =>
      repository.listWorkItemPage({
        spaceUid: foundation.spaceUid,
        limit: 0,
      })
    ).toThrow("page limit");
    expect(() =>
      repository.listWorkAttemptPage({
        spaceUid: foundation.spaceUid,
        limit: 1,
        afterWorkAttemptUid: transportTestUid("wrk", 999),
      })
    ).toThrow("continuation uid");
    repository.close();

    repository = open(path);
    try {
      expect(
        repository.listWorkItemPage({
          spaceUid: foundation.spaceUid,
          limit: 10,
        }).workItems.map((item) => item.workItemUid),
      ).toEqual([...itemUids].sort());
      expect(
        repository.findWorkItem(transportTestUid("wrk", 999)),
      ).toBeUndefined();
      expect(() => repository.findWorkItem("wrong")).toThrow("work_item_uid");
    } finally {
      repository.close();
    }
  });

test("recovers pending Work attempts beyond the first storage page after restart", () => {
    const path = databasePath();
    const maximumFrameBytes = 1_000_000;
    const workStorageLimits = {
      ...DEFAULT_WORK_STORAGE_LIMITS,
      maxPageSize: 2,
    };
    const authorityPolicy = {
      revisionSha256: new Uint8Array(32).fill(0x58),
      authorize() {
        return {
          authorityBindingSha256: new Uint8Array(32).fill(0xb8),
        };
      },
    };
    let repository = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      {
        workStorageLimits,
        workDispatchAuthorityPolicy: authorityPolicy,
        boardEventMaxFrameBytes: maximumFrameBytes,
      },
    );
    const foundation = createTypedWorkFoundation(repository, 1120);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    const attemptUids = Array.from({ length: 3 }, (_, index) => {
      const item = repository.createWorkItemFoundationIdempotent(
        manualWorkRequest(
          foundation,
          transportTestUid("idem", 1130 + index * 3),
        ),
        transportTestUid("wrk", 1131 + index * 3),
        actor,
        actor,
        FIXED_DATE,
      ).response.workItem!;
      const attemptUid = transportTestUid("run", 1132 + index * 3);
      repository.beginInitialWorkAttemptFoundationIdempotent(
        create(StartWorkItemRequestSchema, {
          workItemUid: item.workItemUid,
          idempotencyKey: transportTestUid("idem", 1140 + index),
          expectedRevisionCount: item.revisionCount,
        }),
        attemptUid,
        actor,
        FIXED_DATE,
      );
      return attemptUid;
    });
    repository.close();

    repository = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      {
        workStorageLimits,
        workDispatchAuthorityPolicy: authorityPolicy,
        boardEventMaxFrameBytes: maximumFrameBytes,
      },
    );
    let allocatedUid = 1200;
    const service = new WorkRpcService({
      repository,
      cursorKey: new Uint8Array(32).fill(0x42),
      maximumFrameBytes,
      uid: (prefix) => transportTestUid(prefix, allocatedUid++),
      clock: () => FIXED_DATE,
    });

    try {
      expect(service.recoverPendingDispatches()).toBe(attemptUids.length);
      expect(attemptUids.map((attemptUid) =>
        repository.findWorkAttempt(attemptUid)?.state
      )).toEqual(attemptUids.map(() => WorkAttemptState.DISPATCHED));
    } finally {
      repository.close();
    }
  });

test("materializes immutable heterogeneous Work snapshots at Board boundaries", () => {
    const repository = open();
    try {
      const foundation = createTypedWorkFoundation(repository, 980);
      const actor = {
        principalUid: foundation.principalUid,
        participantUid: foundation.participantUid,
      };
      const created = repository.createWorkItemFoundationIdempotent(
        manualWorkRequest(foundation, transportTestUid("idem", 981)),
        transportTestUid("wrk", 982),
        actor,
        actor,
        FIXED_DATE,
      );
      const started = repository.beginInitialWorkAttemptFoundationIdempotent(
        create(StartWorkItemRequestSchema, {
          workItemUid: created.response.workItem!.workItemUid,
          idempotencyKey: transportTestUid("idem", 983),
          expectedRevisionCount: 1n,
        }),
        transportTestUid("run", 984),
        actor,
        FIXED_DATE,
      );
      const pinned = repository.listWorkSnapshotPage({
        spaceUid: foundation.spaceUid,
        limit: 10,
      });
      expect(pinned.snapshotSequence).toBe(3n);
      expect(pinned.rows.map((row) => row.row.case)).toEqual([
        "workItem",
        "workAttempt",
      ]);
      expect(
        pinned.rows[0]?.row.case === "workItem"
          ? pinned.rows[0].row.value.state
          : undefined,
      ).toBe(WorkItemState.RUNNING);
      expect(
        pinned.rows[1]?.row.case === "workAttempt"
          ? pinned.rows[1].row.value.state
          : undefined,
      ).toBe(WorkAttemptState.PENDING);
      expect(() =>
        repository.listWorkSnapshotPage({
          spaceUid: foundation.spaceUid,
          limit: 10,
          snapshotSequence: 2n,
        })
      ).toThrow("cuts an atomic");

      repository.cancelWorkItemFoundationIdempotent(
        create(CancelWorkItemRequestSchema, {
          workItemUid: created.response.workItem!.workItemUid,
          idempotencyKey: transportTestUid("idem", 985),
          expectedRevisionCount: 2n,
        }),
        actor,
        FIXED_DATE,
      );
      expect(
        repository.listWorkSnapshotPage({
          spaceUid: foundation.spaceUid,
          limit: 10,
          snapshotSequence: pinned.snapshotSequence,
        }),
      ).toEqual(pinned);
      const current = repository.listWorkSnapshotPage({
        spaceUid: foundation.spaceUid,
        limit: 10,
      });
      expect(current.snapshotSequence).toBe(5n);
      expect(
        current.rows[0]?.row.case === "workItem"
          ? current.rows[0].row.value.state
          : undefined,
      ).toBe(WorkItemState.CANCELLED);
      expect(
        current.rows[1]?.row.case === "workAttempt"
          ? current.rows[1].row.value.state
          : undefined,
      ).toBe(WorkAttemptState.CANCELLED);
      expect(started.response.workAttempt?.state)
        .toBe(WorkAttemptState.PENDING);
    } finally {
      repository.close();
    }
  });

test("continues one pinned Work snapshot across concurrent writes and restart", () => {
    const path = databasePath();
    let first = open(path);
    const foundation = createTypedWorkFoundation(first, 1_020);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    for (let index = 0; index < 3; index += 1) {
      first.createWorkItemFoundationIdempotent(
        manualWorkRequest(
          foundation,
          transportTestUid("idem", 1_021 + index),
        ),
        transportTestUid("wrk", 1_031 + index),
        actor,
        actor,
        FIXED_DATE,
      );
    }
    const page = first.listWorkSnapshotPage({
      spaceUid: foundation.spaceUid,
      limit: 1,
    });
    expect(page.snapshotSequence).toBe(3n);
    expect(page.next).toBeDefined();

    const second = open(path);
    second.createWorkItemFoundationIdempotent(
      manualWorkRequest(foundation, transportTestUid("idem", 1_040)),
      transportTestUid("wrk", 1_041),
      actor,
      actor,
      FIXED_DATE,
    );
    second.close();
    const continuation = first.listWorkSnapshotPage({
      spaceUid: foundation.spaceUid,
      limit: 10,
      snapshotSequence: page.snapshotSequence,
      after: page.next!,
    });
    expect(continuation.rows).toHaveLength(2);
    expect(
      continuation.rows.every((row) =>
        row.row.case === "workItem" &&
        row.row.value.workItemUid !== transportTestUid("wrk", 1_041)
      ),
    ).toBe(true);
    expect(() =>
      first.listWorkSnapshotPage({
        spaceUid: foundation.spaceUid,
        limit: 1,
        after: page.next!,
      })
    ).toThrow("requires its snapshot");
    first.close();

    first = open(path);
    try {
      expect(
        first.listWorkSnapshotPage({
          spaceUid: foundation.spaceUid,
          limit: 10,
          snapshotSequence: page.snapshotSequence,
          after: page.next!,
        }),
      ).toEqual(continuation);
    } finally {
      first.close();
    }
  });
});
