import { clone, create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { EventEnvelope } from
  "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  ScheduleSchema,
  ScheduleState,
  WorkAttemptState,
  WorkCancelReason,
  WorkItemState,
  WorkMode,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  CancelWorkItemRequestSchema,
  PauseWorkItemRequestSchema,
  ResumeWorkItemRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import { blockedWorkScenario } from "./durable-budget-admission-helpers.ts";
import {
  FIXED_DATE,
  createPendingManualWorkScenario,
  createTypedWorkFoundation,
  databasePath,
  manualWorkRequest,
} from "./durable-space-ledger-helpers.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { timestamp } from "./durable-space-ledger-support.ts";
import { controlManualWorkItemFoundationIdempotent } from
  "./durable-work-foundation-control.ts";
import {
  insertWorkScheduleProjectionInsideTransaction,
  updateWorkItemProjectionInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import { transportTestUid } from "./transport-test-fixture.ts";

function actorFor(foundation: ReturnType<typeof createTypedWorkFoundation>) {
  return {
    principalUid: foundation.principalUid,
    participantUid: foundation.participantUid,
  };
}

function createManualItem(repository: DurableSpaceLedgerRepository, offset: number) {
  const foundation = createTypedWorkFoundation(repository, offset);
  const actor = actorFor(foundation);
  const item = repository.createWorkItemFoundationIdempotent(
    manualWorkRequest(foundation, transportTestUid("idem", offset + 10)),
    transportTestUid("wrk", offset + 11),
    actor,
    actor,
    FIXED_DATE,
  ).response.workItem!;
  return { actor, foundation, item };
}

function eventCases(result: {
  readonly boardEnvelopes: readonly EventEnvelope[];
}): (string | undefined)[] {
  return result.boardEnvelopes.map((envelope) => {
    if (envelope.event.case !== "board") return envelope.event.case;
    return envelope.event.value.event.case;
  });
}

function scheduledScenario(
  offset: number,
  itemState: WorkItemState.ACTIVE | WorkItemState.PAUSED,
) {
  const path = databasePath();
  const repository = new DurableSpaceLedgerRepository(path, () => FIXED_DATE);
  const scenario = createManualItem(repository, offset);
  const workStorageLimits = repository.workStorageLimits();
  const boardEventMaxFrameBytes = repository.boardEventMaxFrameBytes();
  repository.close();
  const changedAt = timestamp(FIXED_DATE);
  const schedule = create(ScheduleSchema, {
    scheduleUid: transportTestUid("job", offset + 12),
    workItemUid: scenario.item.workItemUid,
    spec: {
      expression: "* * * * *",
      timeZoneRef: "UTC",
      missedRunGraceMs: 60_000n,
    },
    state: itemState === WorkItemState.ACTIVE
      ? ScheduleState.ACTIVE
      : ScheduleState.PAUSED,
    ...(itemState === WorkItemState.ACTIVE
      ? { nextRunAt: timestamp(new Date(FIXED_DATE.getTime() + 60_000)) }
      : {}),
    lastEvaluatedAt: clone(TimestampSchema, changedAt),
    createdAt: clone(TimestampSchema, changedAt),
    updatedAt: clone(TimestampSchema, changedAt),
  });
  const database = new Database(path, { strict: true });
  database.exec("PRAGMA foreign_keys = OFF");
  const setup = database.transaction(() => {
    scenario.item.mode = WorkMode.SUPERVISED;
    scenario.item.state = itemState;
    scenario.item.autonomySessionUid = transportTestUid("aut", offset + 13);
    scenario.item.schedule = schedule;
    scenario.item.revisionCount += 1n;
    insertWorkScheduleProjectionInsideTransaction(
      database,
      schedule,
      scenario.item.spaceUid,
    );
    updateWorkItemProjectionInsideTransaction(database, scenario.item);
  });
  setup.immediate();
  return {
    context: {
      database,
      workStorageLimits,
      boardEventMaxFrameBytes,
      publishBoardCommit: () => {},
    },
    database,
    ...scenario,
  };
}

test("keeps pause, resume, and cancel action identity and results distinct", () => {
  const repository = new DurableSpaceLedgerRepository(databasePath(), () => FIXED_DATE);
  try {
    const { actor, item } = createManualItem(repository, 31_000);
    const sharedKey = transportTestUid("idem", 31_020);
    const pauseRequest = create(PauseWorkItemRequestSchema, {
      workItemUid: item.workItemUid,
      idempotencyKey: sharedKey,
      expectedRevisionCount: 1n,
    });
    const paused = repository.pauseWorkItemFoundationIdempotent(
      pauseRequest,
      actor,
      FIXED_DATE,
    );
    const resumeRequest = create(ResumeWorkItemRequestSchema, {
      workItemUid: item.workItemUid,
      idempotencyKey: sharedKey,
      expectedRevisionCount: 2n,
    });
    const resumed = repository.resumeWorkItemFoundationIdempotent(
      resumeRequest,
      actor,
      FIXED_DATE,
    );
    const cancelRequest = create(CancelWorkItemRequestSchema, {
      workItemUid: item.workItemUid,
      idempotencyKey: sharedKey,
      expectedRevisionCount: 3n,
    });
    const cancelled = repository.cancelWorkItemFoundationIdempotent(
      cancelRequest,
      actor,
      FIXED_DATE,
    );

    expect(paused.response.workItem).toMatchObject({
      state: WorkItemState.PAUSED,
      revisionCount: 2n,
    });
    expect(resumed.response.workItem).toMatchObject({
      state: WorkItemState.ACTIVE,
      revisionCount: 3n,
    });
    expect(cancelled.response.workItem).toMatchObject({
      state: WorkItemState.CANCELLED,
      revisionCount: 4n,
      cancelReason: WorkCancelReason.USER_REQUESTED,
    });
    expect(cancelled.response.workItem?.terminalAt)
      .toEqual(cancelled.response.workItem?.updatedAt);
    expect([
      paused.response.$typeName,
      resumed.response.$typeName,
      cancelled.response.$typeName,
    ]).toEqual([
      "spaces.v1.PauseWorkItemResponse",
      "spaces.v1.ResumeWorkItemResponse",
      "spaces.v1.CancelWorkItemResponse",
    ]);
    expect(repository.pauseWorkItemFoundationIdempotent(
      pauseRequest,
      actor,
      FIXED_DATE,
    ).response).toEqual(paused.response);
    expect(repository.resumeWorkItemFoundationIdempotent(
      resumeRequest,
      actor,
      FIXED_DATE,
    ).response).toEqual(resumed.response);
    expect(repository.cancelWorkItemFoundationIdempotent(
      cancelRequest,
      actor,
      FIXED_DATE,
    ).response).toEqual(cancelled.response);
  } finally {
    repository.close();
  }
});

test("keeps pause and resume source-state preconditions distinct", () => {
  const repository = new DurableSpaceLedgerRepository(databasePath(), () => FIXED_DATE);
  try {
    const { actor, item } = createManualItem(repository, 31_100);
    expect(() => repository.resumeWorkItemFoundationIdempotent(
      create(ResumeWorkItemRequestSchema, {
        workItemUid: item.workItemUid,
        idempotencyKey: transportTestUid("idem", 31_112),
        expectedRevisionCount: 1n,
      }),
      actor,
      FIXED_DATE,
    )).toThrow("transition conflicts");
    const paused = repository.pauseWorkItemFoundationIdempotent(
      create(PauseWorkItemRequestSchema, {
        workItemUid: item.workItemUid,
        idempotencyKey: transportTestUid("idem", 31_113),
        expectedRevisionCount: 1n,
      }),
      actor,
      FIXED_DATE,
    ).response.workItem!;
    expect(() => repository.pauseWorkItemFoundationIdempotent(
      create(PauseWorkItemRequestSchema, {
        workItemUid: item.workItemUid,
        idempotencyKey: transportTestUid("idem", 31_114),
        expectedRevisionCount: paused.revisionCount,
      }),
      actor,
      FIXED_DATE,
    )).toThrow("transition conflicts");
  } finally {
    repository.close();
  }
});

test("keeps scheduled pause, resume, and cancel effects distinct", () => {
  const pause = scheduledScenario(31_200, WorkItemState.ACTIVE);
  const resume = scheduledScenario(31_300, WorkItemState.PAUSED);
  const cancel = scheduledScenario(31_400, WorkItemState.ACTIVE);
  const changedAt = new Date(FIXED_DATE.getTime() + 30_000);
  try {
    const paused = controlManualWorkItemFoundationIdempotent(
      pause.context,
      { action: "pause", request: create(PauseWorkItemRequestSchema, {
        workItemUid: pause.item.workItemUid,
        idempotencyKey: transportTestUid("idem", 31_214),
        expectedRevisionCount: pause.item.revisionCount,
      }) },
      pause.actor,
      changedAt,
    );
    const resumed = controlManualWorkItemFoundationIdempotent(
      resume.context,
      { action: "resume", request: create(ResumeWorkItemRequestSchema, {
        workItemUid: resume.item.workItemUid,
        idempotencyKey: transportTestUid("idem", 31_314),
        expectedRevisionCount: resume.item.revisionCount,
      }) },
      resume.actor,
      changedAt,
    );
    const cancelled = controlManualWorkItemFoundationIdempotent(
      cancel.context,
      { action: "cancel", request: create(CancelWorkItemRequestSchema, {
        workItemUid: cancel.item.workItemUid,
        idempotencyKey: transportTestUid("idem", 31_414),
        expectedRevisionCount: cancel.item.revisionCount,
      }) },
      cancel.actor,
      changedAt,
    );

    expect(paused.response.workItem?.schedule).toMatchObject({
      state: ScheduleState.PAUSED,
      nextRunAt: undefined,
    });
    expect(paused.response.workItem?.schedule?.lastEvaluatedAt)
      .toEqual(timestamp(FIXED_DATE));
    expect(resumed.response.workItem?.schedule?.state).toBe(ScheduleState.ACTIVE);
    expect(resumed.response.workItem?.schedule?.nextRunAt).toBeDefined();
    expect(resumed.response.workItem?.schedule?.lastEvaluatedAt)
      .toEqual(timestamp(changedAt));
    expect(cancelled.response.workItem?.schedule).toMatchObject({
      state: ScheduleState.STOPPED,
      nextRunAt: undefined,
    });
    expect(cancelled.response.workItem?.schedule?.lastEvaluatedAt)
      .toEqual(timestamp(FIXED_DATE));
    expect(eventCases(paused)).toEqual(["scheduleUpdated", "workItemUpdated"]);
    expect(eventCases(resumed)).toEqual(["scheduleUpdated", "workItemUpdated"]);
    expect(eventCases(cancelled)).toEqual(["scheduleUpdated", "workItemUpdated"]);
  } finally {
    pause.database.close(false);
    resume.database.close(false);
    cancel.database.close(false);
  }
});

test("keeps cancel-only RUNNING attempt handling and Board event order", () => {
  const scenario = createPendingManualWorkScenario(databasePath(), 31_500);
  try {
    const running = scenario.repository.findWorkItem(scenario.workItemUid)!;
    const cancelled = scenario.repository.cancelWorkItemFoundationIdempotent(
      create(CancelWorkItemRequestSchema, {
        workItemUid: running.workItemUid,
        idempotencyKey: transportTestUid("idem", 31_520),
        expectedRevisionCount: running.revisionCount,
      }),
      scenario.actor,
      FIXED_DATE,
    );
    expect(cancelled.response.workItem?.state).toBe(WorkItemState.CANCELLED);
    expect(cancelled.workAttempt).toMatchObject({
      state: WorkAttemptState.CANCELLED,
      cancelReason: WorkCancelReason.WORK_ITEM_CANCELLED,
    });
    expect(eventCases(cancelled)).toEqual([
      "workAttemptUpdated",
      "workItemUpdated",
    ]);
    const replayed = scenario.repository.cancelWorkItemFoundationIdempotent(
      create(CancelWorkItemRequestSchema, {
        workItemUid: running.workItemUid,
        idempotencyKey: transportTestUid("idem", 31_520),
        expectedRevisionCount: running.revisionCount,
      }),
      scenario.actor,
      FIXED_DATE,
    );
    expect(replayed.replayed).toBe(true);
    expect(replayed.workAttempt).toEqual(cancelled.workAttempt);
  } finally {
    scenario.repository.close();
  }
});

test("keeps cancel acceptance for ACTIVE, PAUSED, and BLOCKED owners", () => {
  const activeRepository = new DurableSpaceLedgerRepository(databasePath(), () => FIXED_DATE);
  const pausedRepository = new DurableSpaceLedgerRepository(databasePath(), () => FIXED_DATE);
  const blocked = blockedWorkScenario(databasePath(), 31_800);
  try {
    const active = createManualItem(activeRepository, 31_600);
    const paused = createManualItem(pausedRepository, 31_700);
    const pausedItem = pausedRepository.pauseWorkItemFoundationIdempotent(
      create(PauseWorkItemRequestSchema, {
        workItemUid: paused.item.workItemUid,
        idempotencyKey: transportTestUid("idem", 31_712),
        expectedRevisionCount: 1n,
      }),
      paused.actor,
      FIXED_DATE,
    ).response.workItem!;
    const activeCancelled = activeRepository.cancelWorkItemFoundationIdempotent(
      create(CancelWorkItemRequestSchema, {
        workItemUid: active.item.workItemUid,
        idempotencyKey: transportTestUid("idem", 31_612),
        expectedRevisionCount: 1n,
      }),
      active.actor,
      FIXED_DATE,
    );
    const pausedCancelled = pausedRepository.cancelWorkItemFoundationIdempotent(
      create(CancelWorkItemRequestSchema, {
        workItemUid: paused.item.workItemUid,
        idempotencyKey: transportTestUid("idem", 31_713),
        expectedRevisionCount: pausedItem.revisionCount,
      }),
      paused.actor,
      FIXED_DATE,
    );
    const blockedItem = blocked.value.findWorkItem(blocked.workItemUid)!;
    const blockedCancelled = blocked.value.cancelWorkItemFoundationIdempotent(
      create(CancelWorkItemRequestSchema, {
        workItemUid: blocked.workItemUid,
        idempotencyKey: transportTestUid("idem", 31_820),
        expectedRevisionCount: blockedItem.revisionCount,
      }),
      blocked.actor,
      FIXED_DATE,
    );
    expect([
      activeCancelled.response.workItem?.state,
      pausedCancelled.response.workItem?.state,
      blockedCancelled.response.workItem?.state,
    ]).toEqual([
      WorkItemState.CANCELLED,
      WorkItemState.CANCELLED,
      WorkItemState.CANCELLED,
    ]);
    expect(blockedCancelled.workAttempt).toBeUndefined();
  } finally {
    activeRepository.close();
    pausedRepository.close();
    blocked.value.close();
  }
});
