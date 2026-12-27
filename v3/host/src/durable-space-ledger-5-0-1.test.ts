import { describe, expect, test } from "bun:test";
import {
  DEFAULT_WORK_STORAGE_LIMITS,
} from "./durable-space-ledger-5-0-helpers.ts";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  TextPartSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  WorkAttemptState,
  WorkItemState,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  CancelWorkItemRequestSchema,
  CreateWorkItemRequestSchema,
  PauseWorkItemRequestSchema,
  ResumeWorkItemRequestSchema,
  StartWorkItemRequestSchema,
  UpdateWorkItemRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  DurableSpaceLedgerRepository,
  DurableWorkCapacityError,
} from "./durable-space-ledger.ts";
import {
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  FIXED_DATE,
  createTypedWorkFoundation,
  databasePath,
  manualWorkRequest,
  open,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("enforces Work storage limits transactionally and audits lowered limits on restart", () => {
    const path = databasePath();
    const workStorageLimits = {
      ...DEFAULT_WORK_STORAGE_LIMITS,
      maxPageSize: 2,
      maxWorkItemsPerSpace: 2,
      maxActiveAttemptsPerSpace: 1,
      maxSchedulesPerSpace: 2,
    };
    expect(() =>
      new DurableSpaceLedgerRepository(
        databasePath(),
        () => FIXED_DATE,
        {
          workStorageLimits: {
            ...workStorageLimits,
            maxCommandResultBytes: 0,
          },
        },
      )
    ).toThrow("Work storage limits are invalid");
    let repository = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      { workStorageLimits },
    );
    const foundation = createTypedWorkFoundation(repository, 725);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    const first = repository.createWorkItemFoundationIdempotent(
      manualWorkRequest(foundation, transportTestUid("idem", 726)),
      transportTestUid("wrk", 727),
      actor,
      actor,
      FIXED_DATE,
    ).response.workItem!;
    const second = repository.createWorkItemFoundationIdempotent(
      manualWorkRequest(foundation, transportTestUid("idem", 728)),
      transportTestUid("wrk", 729),
      actor,
      actor,
      FIXED_DATE,
    ).response.workItem!;
    const thirdRequest = manualWorkRequest(
      foundation,
      transportTestUid("idem", 730),
    );
    expect(() =>
      repository.createWorkItemFoundationIdempotent(
        thirdRequest,
        transportTestUid("wrk", 731),
        actor,
        actor,
        FIXED_DATE,
      )
    ).toThrow(DurableWorkCapacityError);
    expect(repository.findWorkItem(transportTestUid("wrk", 731)))
      .toBeUndefined();
    expect(() =>
      repository.listWorkItemPage({
        spaceUid: foundation.spaceUid,
        limit: 3,
      })
    ).toThrow("Work page limit is invalid");

    repository.beginInitialWorkAttemptFoundationIdempotent(
      create(StartWorkItemRequestSchema, {
        workItemUid: first.workItemUid,
        idempotencyKey: transportTestUid("idem", 732),
        expectedRevisionCount: 1n,
      }),
      transportTestUid("run", 733),
      actor,
      FIXED_DATE,
    );
    const competitor = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      { workStorageLimits },
    );
    const secondStart = create(StartWorkItemRequestSchema, {
      workItemUid: second.workItemUid,
      idempotencyKey: transportTestUid("idem", 734),
      expectedRevisionCount: 1n,
    });
    expect(() =>
      competitor.beginInitialWorkAttemptFoundationIdempotent(
        secondStart,
        transportTestUid("run", 735),
        actor,
        FIXED_DATE,
      )
    ).toThrow(DurableWorkCapacityError);
    expect(repository.findWorkAttempt(transportTestUid("run", 735)))
      .toBeUndefined();
    repository.cancelWorkItemFoundationIdempotent(
      create(CancelWorkItemRequestSchema, {
        workItemUid: first.workItemUid,
        idempotencyKey: transportTestUid("idem", 736),
        expectedRevisionCount: 2n,
      }),
      actor,
      FIXED_DATE,
    );
    expect(
      competitor.beginInitialWorkAttemptFoundationIdempotent(
        secondStart,
        transportTestUid("run", 735),
        actor,
        FIXED_DATE,
      ).response.workAttempt?.state,
    ).toBe(WorkAttemptState.PENDING);
    expect(repository.workStorageLimits()).toEqual(workStorageLimits);
    competitor.close();
    repository.close();

    repository = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      {
        workStorageLimits: {
          ...workStorageLimits,
          maxWorkItemsPerSpace: 3,
          maxSchedulesPerSpace: 3,
        },
      },
    );
    expect(
      repository.createWorkItemFoundationIdempotent(
        thirdRequest,
        transportTestUid("wrk", 731),
        actor,
        actor,
        FIXED_DATE,
      ).response.workItem?.workItemUid,
    ).toBe(transportTestUid("wrk", 731));
    repository.close();

    expect(() =>
      new DurableSpaceLedgerRepository(
        path,
        () => FIXED_DATE,
        { workStorageLimits },
      )
    ).toThrow(DurableWorkCapacityError);
  });

test("updates idle manual Work with exact replay and restart history", () => {
    const path = databasePath();
    let repository = open(path);
    const foundation = createTypedWorkFoundation(repository, 720);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
      clientUid: transportTestUid("cli", 721),
    };
    const createRequest = manualWorkRequest(
      foundation,
      transportTestUid("idem", 722),
    );
    const created = repository.createWorkItemFoundationIdempotent(
      createRequest,
      transportTestUid("wrk", 723),
      actor,
      actor,
      FIXED_DATE,
    );
    const updateRequest = create(UpdateWorkItemRequestSchema, {
      workItemUid: created.response.workItem!.workItemUid,
      workItem: clone(CreateWorkItemRequestSchema, createRequest).workItem,
      idempotencyKey: transportTestUid("idem", 724),
      expectedRevisionCount: 1n,
    });
    updateRequest.workItem!.title = "Ship the exact durable board";
    updateRequest.workItem!.promptParts[0]!.part = {
      case: "text",
      value: create(TextPartSchema, { text: "Implement, audit, and verify." }),
    };
    const updatedAt = new Date(FIXED_DATE.getTime() + 1_000);
    const commits: Array<[bigint, bigint]> = [];
    repository.observeBoardCommits((commit) => {
      commits.push([commit.firstSequence, commit.lastSequence]);
    });
    const updated = repository.updateWorkItemFoundationIdempotent(
      updateRequest,
      actor,
      updatedAt,
    );
    expect(updated.replayed).toBe(false);
    expect(updated.response.workItem?.title)
      .toBe("Ship the exact durable board");
    expect(updated.response.workItem?.promptParts[0]?.part).toMatchObject({
      case: "text",
      value: { text: "Implement, audit, and verify." },
    });
    expect(updated.response.workItem?.state).toBe(WorkItemState.ACTIVE);
    expect(updated.response.workItem?.revisionCount).toBe(2n);
    expect(updated.response.workItem?.createdAt)
      .toEqual(created.response.workItem?.createdAt);
    expect(updated.response.workItem?.updatedAt).toEqual(create(TimestampSchema, {
      seconds: BigInt(Math.floor(updatedAt.getTime() / 1_000)),
      nanos: 0,
    }));
    expect(created.response.workItem?.title).toBe("Ship the durable board");
    expect(commits).toEqual([[2n, 2n]]);
    expect(
      repository.replayBoardPage(foundation.spaceUid, 2n, 1)[0]?.event,
    ).toMatchObject({
      case: "board",
      value: {
        event: {
          case: "workItemUpdated",
          value: {
            actor: {
              principalUid: actor.principalUid,
              participantUid: actor.participantUid,
              clientUid: actor.clientUid,
            },
          },
        },
      },
    });

    expect(
      repository.updateWorkItemFoundationIdempotent(
        updateRequest,
        actor,
        new Date(updatedAt.getTime() + 1_000),
      ),
    ).toEqual({
      response: updated.response,
      replayed: true,
      boardEnvelopes: [],
    });
    const conflict = clone(UpdateWorkItemRequestSchema, updateRequest);
    conflict.workItem!.title = "Conflicting replacement";
    expect(() =>
      repository.updateWorkItemFoundationIdempotent(
        conflict,
        actor,
        updatedAt,
      )
    ).toThrow("idempotency key conflicts");
    expect(repository.boardStreamBoundary(foundation.spaceUid).lastSequence)
      .toBe(2n);
    const backdated = clone(UpdateWorkItemRequestSchema, updateRequest);
    backdated.idempotencyKey = transportTestUid("idem", 725);
    backdated.expectedRevisionCount = 2n;
    backdated.workItem!.title = "Backdated replacement";
    expect(() =>
      repository.updateWorkItemFoundationIdempotent(
        backdated,
        actor,
        FIXED_DATE,
      )
    ).toThrow("trusted time regressed");
    expect(repository.findWorkItem(updateRequest.workItemUid))
      .toEqual(updated.response.workItem);
    expect(repository.boardStreamBoundary(foundation.spaceUid).lastSequence)
      .toBe(2n);
    repository.close();

    repository = open(path);
    try {
      expect(repository.findWorkItem(updateRequest.workItemUid))
        .toEqual(updated.response.workItem);
      expect(
        repository.updateWorkItemFoundationIdempotent(
          updateRequest,
          actor,
          FIXED_DATE,
        ).response,
      ).toEqual(updated.response);
      expect(repository.boardStreamBoundary(foundation.spaceUid).lastSequence)
        .toBe(2n);
    } finally {
      repository.close();
    }
  });

test("fences manual Work replacement by scope, target, state, and revision", () => {
    const repository = open();
    try {
      const foundation = createTypedWorkFoundation(repository, 745);
      const actor = {
        principalUid: foundation.principalUid,
        participantUid: foundation.participantUid,
      };
      const createRequest = manualWorkRequest(
        foundation,
        transportTestUid("idem", 746),
      );
      const workItem = repository.createWorkItemFoundationIdempotent(
        createRequest,
        transportTestUid("wrk", 747),
        actor,
        actor,
        FIXED_DATE,
      ).response.workItem!;
      const replacement = (
        key: string,
        expectedRevisionCount: bigint,
      ) =>
        create(UpdateWorkItemRequestSchema, {
          workItemUid: workItem.workItemUid,
          workItem: clone(CreateWorkItemRequestSchema, createRequest).workItem,
          idempotencyKey: key,
          expectedRevisionCount,
        });

      expect(() =>
        repository.updateWorkItemFoundationIdempotent(
          replacement(transportTestUid("idem", 748), 0n),
          actor,
          FIXED_DATE,
        )
      ).toThrow("must be positive");
      expect(() =>
        repository.updateWorkItemFoundationIdempotent(
          replacement(transportTestUid("idem", 749), 2n),
          actor,
          FIXED_DATE,
        )
      ).toThrow("current state or revision");

      const wrongScope = replacement(transportTestUid("idem", 750), 1n);
      wrongScope.workItem!.spaceUid = transportTestUid("spc", 751);
      expect(() =>
        repository.updateWorkItemFoundationIdempotent(
          wrongScope,
          actor,
          FIXED_DATE,
        )
      ).toThrow("immutable scope");

      const humanTarget = replacement(transportTestUid("idem", 752), 1n);
      humanTarget.workItem!.targetParticipantUids = [
        foundation.participantUid,
      ];
      expect(() =>
        repository.updateWorkItemFoundationIdempotent(
          humanTarget,
          actor,
          FIXED_DATE,
        )
      ).toThrow("active hosted agent");

      repository.pauseWorkItemFoundationIdempotent(
        create(PauseWorkItemRequestSchema, {
          workItemUid: workItem.workItemUid,
          idempotencyKey: transportTestUid("idem", 753),
          expectedRevisionCount: 1n,
        }),
        actor,
        FIXED_DATE,
      );
      const pausedUpdate = replacement(transportTestUid("idem", 754), 2n);
      pausedUpdate.workItem!.title = "Updated while paused";
      const updated = repository.updateWorkItemFoundationIdempotent(
        pausedUpdate,
        actor,
        new Date(FIXED_DATE.getTime() + 1_000),
      ).response.workItem!;
      expect(updated.state).toBe(WorkItemState.PAUSED);
      expect(updated.revisionCount).toBe(3n);

      repository.resumeWorkItemFoundationIdempotent(
        create(ResumeWorkItemRequestSchema, {
          workItemUid: workItem.workItemUid,
          idempotencyKey: transportTestUid("idem", 755),
          expectedRevisionCount: 3n,
        }),
        actor,
        FIXED_DATE,
      );
      repository.beginInitialWorkAttemptFoundationIdempotent(
        create(StartWorkItemRequestSchema, {
          workItemUid: workItem.workItemUid,
          idempotencyKey: transportTestUid("idem", 756),
          expectedRevisionCount: 4n,
        }),
        transportTestUid("run", 757),
        actor,
        FIXED_DATE,
      );
      expect(() =>
        repository.updateWorkItemFoundationIdempotent(
          replacement(transportTestUid("idem", 758), 5n),
          actor,
          FIXED_DATE,
        )
      ).toThrow("current state or revision");
      expect(repository.boardStreamBoundary(foundation.spaceUid).lastSequence)
        .toBe(6n);
    } finally {
      repository.close();
    }
  });

test("serializes competing manual Work replacements at one revision", () => {
    const path = databasePath();
    const first = open(path);
    const foundation = createTypedWorkFoundation(first, 765);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    const createRequest = manualWorkRequest(
      foundation,
      transportTestUid("idem", 766),
    );
    const workItem = first.createWorkItemFoundationIdempotent(
      createRequest,
      transportTestUid("wrk", 767),
      actor,
      actor,
      FIXED_DATE,
    ).response.workItem!;
    const second = open(path);
    try {
      const request = (key: string, title: string) => {
        const value = create(UpdateWorkItemRequestSchema, {
          workItemUid: workItem.workItemUid,
          workItem: clone(CreateWorkItemRequestSchema, createRequest).workItem,
          idempotencyKey: key,
          expectedRevisionCount: 1n,
        });
        value.workItem!.title = title;
        return value;
      };
      first.updateWorkItemFoundationIdempotent(
        request(transportTestUid("idem", 768), "First replacement"),
        actor,
        FIXED_DATE,
      );
      expect(() =>
        second.updateWorkItemFoundationIdempotent(
          request(transportTestUid("idem", 769), "Stale replacement"),
          actor,
          FIXED_DATE,
        )
      ).toThrow("current state or revision");
      expect(second.findWorkItem(workItem.workItemUid)).toMatchObject({
        title: "First replacement",
        revisionCount: 2n,
      });
      expect(second.boardStreamBoundary(foundation.spaceUid).lastSequence)
        .toBe(2n);
    } finally {
      second.close();
      first.close();
    }
  });

test("serializes competing manual starts and fences Space archive", () => {
    const path = databasePath();
    const first = open(path);
    const foundation = createTypedWorkFoundation(first, 730);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    const created = first.createWorkItemFoundationIdempotent(
      manualWorkRequest(foundation, transportTestUid("idem", 731)),
      transportTestUid("wrk", 732),
      actor,
      actor,
      FIXED_DATE,
    );
    const second = open(path);
    try {
      first.beginInitialWorkAttemptFoundationIdempotent(
        create(StartWorkItemRequestSchema, {
          workItemUid: created.response.workItem!.workItemUid,
          idempotencyKey: transportTestUid("idem", 733),
          expectedRevisionCount: 1n,
        }),
        transportTestUid("run", 734),
        actor,
        FIXED_DATE,
      );
      expect(() =>
        second.beginInitialWorkAttemptFoundationIdempotent(
          create(StartWorkItemRequestSchema, {
            workItemUid: created.response.workItem!.workItemUid,
            idempotencyKey: transportTestUid("idem", 735),
            expectedRevisionCount: 1n,
          }),
          transportTestUid("run", 736),
          actor,
          FIXED_DATE,
        )
      ).toThrow("expected revision");
      expect(() =>
        second.updateSpace(
          foundation.spaceUid,
          { archive: true },
          foundation.participantUid,
          FIXED_DATE,
        )
      ).toThrow("live ledger producers");
      expect(second.boardStreamBoundary(foundation.spaceUid).lastSequence)
        .toBe(3n);
    } finally {
      second.close();
      first.close();
    }
  });
});
