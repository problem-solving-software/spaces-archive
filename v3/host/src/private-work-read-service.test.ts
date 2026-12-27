import { afterEach, describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ContentPartSchema,
  TextPartSchema,
  ThreadSchema,
  ThreadStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  WorkMode,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  CreateWorkItemRequestSchema,
  ListWorkAttemptsRequestSchema,
  ListWorkAttemptsResponseSchema,
  ListWorkItemsRequestSchema,
  ListWorkItemsResponseSchema,
  ListWorkSnapshotRequestSchema,
  ListWorkSnapshotResponseSchema,
  StartWorkItemRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  DurableBoardEventFrameCapacityError,
  DurableSpaceLedgerRepository,
  DurableWorkResponseFrameCapacityError,
} from "./durable-space-ledger.ts";
import {
  PrivateWorkPageLimitError,
  PrivateWorkReadService,
} from "./private-work-read-service.ts";
import {
  protoJsonSuccessResponseFrameByteLength,
} from "./proto-json-frame-codec.ts";
import { transportTestUid } from "./transport-test-fixture.ts";
import {
  InvalidWorkPageCursorError,
} from "./work-page-cursor.ts";

const FIXED_DATE = new Date("2026-07-19T12:00:00.000Z");
const CURSOR_KEY = new Uint8Array(32).fill(0x5c);
const LARGE_FRAME_LIMIT = 1_048_576;
const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-work-read-"));
  temporaryDirectories.push(directory);
  return join(directory, "host.sqlite3");
}

function timestamp(offset = 0n) {
  return create(TimestampSchema, {
    seconds: 1_752_926_400n + offset,
  });
}

function open(path: string, maximumFrameBytes: number) {
  return new DurableSpaceLedgerRepository(path, () => FIXED_DATE, {
    boardEventMaxFrameBytes: maximumFrameBytes,
  });
}

function createFoundation(repository: DurableSpaceLedgerRepository) {
  const principalUid = transportTestUid("pri", 2_000);
  const participantUid = transportTestUid("prt", 2_001);
  const targetParticipantUid = transportTestUid("prt", 2_002);
  const spaceUid = transportTestUid("spc", 2_003);
  const threadUid = transportTestUid("thr", 2_004);
  repository.createSpace({
    creator: create(ParticipantSchema, {
      participantUid,
      principalUid,
      kind: ParticipantKind.HUMAN,
      displayName: "Owner",
      createdAt: timestamp(),
    }),
    space: create(SpaceSchema, {
      spaceUid,
      name: "Adaptive Work",
      status: SpaceStatus.ACTIVE,
      defaultThreadUid: threadUid,
      createdByParticipantUid: participantUid,
      createdAt: timestamp(),
      updatedAt: timestamp(),
    }),
    defaultThread: create(ThreadSchema, {
      threadUid,
      spaceUid,
      title: "Work",
      status: ThreadStatus.ACTIVE,
      createdByParticipantUid: participantUid,
      createdAt: timestamp(),
      updatedAt: timestamp(),
    }),
    emittedAt: FIXED_DATE,
  });
  repository.admitParticipant(
    spaceUid,
    create(ParticipantSchema, {
      participantUid: targetParticipantUid,
      principalUid: transportTestUid("pri", 2_005),
      agentUid: transportTestUid("agt", 2_006),
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Worker",
      createdAt: timestamp(1n),
    }),
  );
  return {
    principalUid,
    participantUid,
    targetParticipantUid,
    spaceUid,
    threadUid,
  };
}

function createWorkItem(
  repository: DurableSpaceLedgerRepository,
  foundation: ReturnType<typeof createFoundation>,
  offset: number,
  text: string,
) {
  return repository.createWorkItemFoundationIdempotent(
    create(CreateWorkItemRequestSchema, {
      idempotencyKey: transportTestUid("idem", offset),
      workItem: {
        spaceUid: foundation.spaceUid,
        threadUid: foundation.threadUid,
        title: `Item ${offset} 💾`,
        promptParts: [
          create(ContentPartSchema, {
            part: {
              case: "text",
              value: create(TextPartSchema, { text }),
            },
          }),
        ],
        targetParticipantUids: [foundation.targetParticipantUid],
        mode: WorkMode.MANUAL,
      },
    }),
    transportTestUid("wrk", offset),
    {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    },
    {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    },
    FIXED_DATE,
  ).response.workItem!;
}

describe("private Work read cursor and response shaping", () => {
  test("makes bounded progress across operational and H2 pages after restart", () => {
    const path = databasePath();
    let repository = open(path, LARGE_FRAME_LIMIT);
    const foundation = createFoundation(repository);
    const hostileText = "line\n\"quoted\"\\slash💾e\u0301".repeat(320);
    const workItems = [2_020, 2_021, 2_022].map((offset) =>
      createWorkItem(repository, foundation, offset, hostileText)
    );
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    const started = repository.beginInitialWorkAttemptFoundationIdempotent(
      create(StartWorkItemRequestSchema, {
        workItemUid: workItems[0]!.workItemUid,
        idempotencyKey: transportTestUid("idem", 2_024),
        expectedRevisionCount: 1n,
      }),
      transportTestUid("run", 2_025),
      actor,
      FIXED_DATE,
    ).response.workAttempt!;
    const session = {
      principalUid: foundation.principalUid,
      revision: 1,
    };
    let reads = new PrivateWorkReadService(
      repository,
      CURSOR_KEY,
      LARGE_FRAME_LIMIT,
    );
    const completeItems = reads.listWorkItems(
      session,
      create(ListWorkItemsRequestSchema, {
        spaceUid: foundation.spaceUid,
        limit: 3,
      }),
    );
    const completeSnapshot = reads.listWorkSnapshot(
      session,
      create(ListWorkSnapshotRequestSchema, {
        spaceUid: foundation.spaceUid,
        limit: 4,
      }),
    );
    const completeItemBytes = protoJsonSuccessResponseFrameByteLength(
      ListWorkItemsResponseSchema,
      completeItems,
    );
    const completeSnapshotBytes = protoJsonSuccessResponseFrameByteLength(
      ListWorkSnapshotResponseSchema,
      completeSnapshot,
    );
    repository.close();

    let shapedLimit = Math.min(
      completeItemBytes,
      completeSnapshotBytes,
    ) - 1;
    for (;;) {
      try {
        repository = open(path, shapedLimit);
        break;
      } catch (error) {
        if (
          error instanceof DurableBoardEventFrameCapacityError ||
          error instanceof DurableWorkResponseFrameCapacityError
        ) {
          shapedLimit = Math.max(shapedLimit, error.actualFrameBytes);
          continue;
        }
        throw error;
      }
    }
    expect(shapedLimit).toBeLessThan(
      Math.min(completeItemBytes, completeSnapshotBytes),
    );
    reads = new PrivateWorkReadService(
      repository,
      CURSOR_KEY,
      shapedLimit,
    );

    const firstItems = reads.listWorkItems(
      session,
      create(ListWorkItemsRequestSchema, {
        spaceUid: foundation.spaceUid,
        limit: 3,
      }),
    );
    expect(firstItems.workItems.length).toBeGreaterThanOrEqual(1);
    expect(firstItems.workItems.length).toBeLessThan(3);
    expect(firstItems.nextCursor).toBeDefined();
    expect(
      protoJsonSuccessResponseFrameByteLength(
        ListWorkItemsResponseSchema,
        firstItems,
      ),
    ).toBeLessThanOrEqual(shapedLimit);

    const firstSnapshot = reads.listWorkSnapshot(
      session,
      create(ListWorkSnapshotRequestSchema, {
        spaceUid: foundation.spaceUid,
        limit: 4,
      }),
    );
    expect(firstSnapshot.rows.length).toBeGreaterThanOrEqual(1);
    expect(firstSnapshot.rows.length).toBeLessThan(4);
    expect(firstSnapshot.nextCursor).toBeDefined();
    const pinnedSequence = firstSnapshot.asOfSeq;
    expect(
      protoJsonSuccessResponseFrameByteLength(
        ListWorkSnapshotResponseSchema,
        firstSnapshot,
      ),
    ).toBeLessThanOrEqual(shapedLimit);

    expect(() =>
      reads.listWorkAttempts(
        session,
        create(ListWorkAttemptsRequestSchema, {
          spaceUid: foundation.spaceUid,
          cursor: firstItems.nextCursor!,
        }),
      )
    ).toThrow(InvalidWorkPageCursorError);
    expect(() =>
      reads.listWorkItems(
        session,
        create(ListWorkItemsRequestSchema, {
          spaceUid: foundation.spaceUid,
          limit: 0,
        }),
      )
    ).toThrow(PrivateWorkPageLimitError);
    expect(() =>
      reads.listWorkItems(
        session,
        create(ListWorkItemsRequestSchema, {
          spaceUid: foundation.spaceUid,
          limit: repository.workStorageLimits().maxPageSize + 1,
        }),
      )
    ).toThrow(PrivateWorkPageLimitError);
    repository.close();

    repository = open(path, shapedLimit);
    createWorkItem(repository, foundation, 2_030, "later");
    repository.close();
    repository = open(path, shapedLimit);
    reads = new PrivateWorkReadService(
      repository,
      CURSOR_KEY,
      shapedLimit,
    );
    const seenItems = [...firstItems.workItems];
    let itemCursor = firstItems.nextCursor;
    while (itemCursor !== undefined) {
      const page = reads.listWorkItems(
        session,
        create(ListWorkItemsRequestSchema, {
          spaceUid: foundation.spaceUid,
          limit: 2,
          cursor: itemCursor,
        }),
      );
      expect(
        protoJsonSuccessResponseFrameByteLength(
          ListWorkItemsResponseSchema,
          page,
        ),
      ).toBeLessThanOrEqual(shapedLimit);
      seenItems.push(...page.workItems);
      itemCursor = page.nextCursor;
    }
    const seenItemUids = seenItems.map((item) => item.workItemUid);
    expect(new Set(seenItemUids).size).toBe(seenItemUids.length);
    expect(seenItemUids).toEqual(
      [...seenItemUids].sort(),
    );
    expect(seenItemUids).toEqual(
      [...workItems.map((item) => item.workItemUid), transportTestUid("wrk", 2_030)]
        .sort(),
    );

    const snapshotRows = [...firstSnapshot.rows];
    let snapshotCursor = firstSnapshot.nextCursor;
    while (snapshotCursor !== undefined) {
      const page = reads.listWorkSnapshot(
        session,
        create(ListWorkSnapshotRequestSchema, {
          spaceUid: foundation.spaceUid,
          limit: 2,
          cursor: snapshotCursor!,
        }),
      );
      expect(page.asOfSeq).toBe(pinnedSequence);
      expect(
        protoJsonSuccessResponseFrameByteLength(
          ListWorkSnapshotResponseSchema,
          page,
        ),
      ).toBeLessThanOrEqual(shapedLimit);
      snapshotRows.push(...page.rows);
      snapshotCursor = page.nextCursor;
    }
    const snapshotKeys = snapshotRows.map((row) =>
      row.row.case === "workItem"
        ? `workItem:${row.row.value.workItemUid}`
        : row.row.case === "workAttempt"
        ? `workAttempt:${row.row.value.workAttemptUid}`
        : `unexpected:${row.row.case ?? "unset"}`
    );
    expect(snapshotKeys).toEqual([
      ...workItems.map((item) => `workItem:${item.workItemUid}`).sort(),
      `workAttempt:${started.workAttemptUid}`,
    ]);
    expect(new Set(snapshotKeys).size).toBe(snapshotKeys.length);
    expect(
      snapshotKeys.includes(`workItem:${transportTestUid("wrk", 2_030)}`),
    ).toBe(false);
    repository.close();
  });

  test("pages attempts with authenticated continuation and identical tamper failure", () => {
    const path = databasePath();
    const repository = open(path, LARGE_FRAME_LIMIT);
    const foundation = createFoundation(repository);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    for (const offset of [2_100, 2_110]) {
      const item = createWorkItem(repository, foundation, offset, "attempt");
      repository.beginInitialWorkAttemptFoundationIdempotent(
        create(StartWorkItemRequestSchema, {
          workItemUid: item.workItemUid,
          idempotencyKey: transportTestUid("idem", offset + 1),
          expectedRevisionCount: 1n,
        }),
        transportTestUid("run", offset + 2),
        actor,
        FIXED_DATE,
      );
    }
    const reads = new PrivateWorkReadService(
      repository,
      CURSOR_KEY,
      LARGE_FRAME_LIMIT,
    );
    const session = {
      principalUid: foundation.principalUid,
      revision: 1,
    };
    const first = reads.listWorkAttempts(
      session,
      create(ListWorkAttemptsRequestSchema, {
        spaceUid: foundation.spaceUid,
        limit: 1,
      }),
    );
    expect(first.workAttempts).toHaveLength(1);
    expect(first.nextCursor).toBeDefined();
    const second = reads.listWorkAttempts(
      session,
      create(ListWorkAttemptsRequestSchema, {
          spaceUid: foundation.spaceUid,
          cursor: first.nextCursor!,
      }),
    );
    expect(second.workAttempts).toHaveLength(1);
    expect(second.nextCursor).toBeUndefined();
    expect(
      [first.workAttempts[0]!.workAttemptUid, second.workAttempts[0]!.workAttemptUid],
    ).toEqual(
      [transportTestUid("run", 2_102), transportTestUid("run", 2_112)]
        .sort(),
    );
    expect(
      protoJsonSuccessResponseFrameByteLength(
        ListWorkAttemptsResponseSchema,
        first,
      ),
    ).toBeLessThanOrEqual(LARGE_FRAME_LIMIT);
    expect(
      protoJsonSuccessResponseFrameByteLength(
        ListWorkAttemptsResponseSchema,
        second,
      ),
    ).toBeLessThanOrEqual(LARGE_FRAME_LIMIT);
    expect(() =>
      reads.listWorkAttempts(
        session,
        create(ListWorkAttemptsRequestSchema, {
          spaceUid: foundation.spaceUid,
          cursor:
            `${first.nextCursor!.slice(0, -1)}${
              first.nextCursor!.endsWith("a") ? "b" : "a"
            }`,
        }),
      )
    ).toThrow("Work page cursor is invalid for this request");
    repository.close();
  });
});
