import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type { ExecutionLease } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  CommandResultSchema,
  CommandSpecSchema,
  ScheduleSchema,
  ScheduleState,
  WorkMode,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  CancelWorkItemRequestSchema,
  CreateWorkItemRequestSchema,
  PauseWorkItemRequestSchema,
  ReportWorkEffectResultRequestSchema,
  ResumeWorkItemRequestSchema,
  StartWorkItemRequestSchema,
  UpdateWorkItemRequestSchema,
  WorkEffectInvocationSchema,
  WorkEffectPhase,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import type {
  ReportWorkEffectResultRequest,
  WorkEffectInvocation,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import { ConsumeExecutionLeaseRequestSchema } from
  "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  insertWorkScheduleProjectionInsideTransaction,
  readWorkItemProjection,
  updateWorkItemProjectionInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import {
  FIXED_DATE,
  createPendingManualWorkScenario,
  createTypedWorkFoundation,
  databasePath,
  manualWorkRequest,
} from "./durable-space-ledger-helpers.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { DurableLedgerPublication } from "./durable-ledger-publication.ts";
import {
  issueWorkEffectExecutionLease,
  recordWorkEffectExecutionFailure,
  reportWorkEffectResult,
  type DurableWorkEffectLeaseContext,
} from "./durable-work-effect-leases.ts";
import {
  evaluateDueWorkSchedules,
  type DurableWorkScheduleContext,
} from "./durable-work-schedules.ts";
import { timestamp } from "./durable-space-ledger-support.ts";
import { transportTestUid } from "./transport-test-fixture.ts";
import { workEffectOperationInputSha256 } from "./work-effect-kernel.ts";
import { blockedWorkScenario } from "./durable-budget-admission-helpers.ts";

type EntryPoint =
  | "issue"
  | "report"
  | "failure"
  | "schedule"
  | "dispatch"
  | "budgetDispatch"
  | "create"
  | "update"
  | "pause"
  | "resume"
  | "cancel";
interface EntryPointTrace {
  readonly modes: string[];
  readonly operations: string[];
  readonly publications: string[][];
}

interface EffectFixture {
  readonly path: string;
  readonly repository: DurableSpaceLedgerRepository;
  readonly context: Omit<DurableWorkEffectLeaseContext, "database" | "publishBoardCommit">;
  readonly lease: ExecutionLease;
  readonly invocation: WorkEffectInvocation;
  readonly request: ReportWorkEffectResultRequest;
}

function boardEventCases(envelopes: readonly EventEnvelope[]): string[] {
  return envelopes.map((envelope) =>
    envelope.event.case === "board"
      ? envelope.event.value.event.case ?? "undefined"
      : envelope.event.case ?? "undefined"
  );
}

function operationForSql(sql: string): string | undefined {
  if (sql.includes("INSERT INTO work_items(")) {
    return "insertWorkItemProjectionInsideTransaction";
  }
  if (sql.includes("INSERT INTO work_attempts(")) {
    return "insertWorkAttemptProjectionInsideTransaction";
  }
  if (sql.includes("UPDATE work_attempts")) {
    return "updateWorkAttemptProjectionInsideTransaction";
  }
  if (sql.includes("UPDATE work_schedules")) {
    return "updateWorkScheduleProjectionInsideTransaction";
  }
  if (sql.includes("UPDATE work_items")) {
    return "updateWorkItemProjectionInsideTransaction";
  }
  if (sql.includes("INSERT INTO board_events(")) {
    return "appendBoardEventInsideTransaction";
  }
  return undefined;
}

function instrumentDatabase(database: Database, trace: EntryPointTrace): void {
  const query = database.query.bind(database);
  database.query = ((sql: string) => {
    const operation = operationForSql(sql);
    if (operation !== undefined) trace.operations.push(operation);
    return query(sql);
  }) as typeof database.query;
  const transaction = database.transaction.bind(database);
  database.transaction = ((callback: () => unknown) => {
    const nativeTransaction = transaction(callback);
    const wrapped = ((...args: unknown[]) =>
      Reflect.apply(nativeTransaction, nativeTransaction, args)) as typeof nativeTransaction;
    wrapped.immediate = (...args: unknown[]) => {
      trace.modes.push("immediate");
      return Reflect.apply(nativeTransaction.immediate, nativeTransaction, args);
    };
    wrapped.deferred = (...args: unknown[]) => {
      trace.modes.push("deferred");
      return Reflect.apply(nativeTransaction.deferred, nativeTransaction, args);
    };
    wrapped.exclusive = (...args: unknown[]) =>
      Reflect.apply(nativeTransaction.exclusive, nativeTransaction, args);
    return wrapped;
  }) as typeof database.transaction;
}

function effectFixture(offset: number): EffectFixture {
  const path = databasePath();
  const repository = new DurableSpaceLedgerRepository(path, () => FIXED_DATE);
  const foundation = createTypedWorkFoundation(repository, offset);
  const actor = {
    principalUid: foundation.principalUid,
    participantUid: foundation.participantUid,
  };
  const request = manualWorkRequest(
    foundation,
    transportTestUid("idem", offset + 10),
  );
  request.workItem!.precheck = create(CommandSpecSchema, {
    command: "exit 1",
    workingDirectoryPath: "/tmp",
    timeoutMs: 1_000n,
  });
  const item = repository.createWorkItemFoundationIdempotent(
    request,
    transportTestUid("wrk", offset + 11),
    actor,
    actor,
    FIXED_DATE,
  ).response.workItem!;
  const workAttemptUid = transportTestUid("run", offset + 12);
  repository.beginInitialWorkAttemptFoundationIdempotent(
    create(StartWorkItemRequestSchema, {
      workItemUid: item.workItemUid,
      idempotencyKey: transportTestUid("idem", offset + 13),
      expectedRevisionCount: item.revisionCount,
    }),
    workAttemptUid,
    actor,
    FIXED_DATE,
  );
  const invocation = create(WorkEffectInvocationSchema, {
    phase: WorkEffectPhase.PRECHECK,
    command: item.precheck,
  });
  const executionLeaseUid = transportTestUid("exl", offset + 14);
  const lease = create(ExecutionLeaseSchema, {
    executionLeaseUid,
    workerRef: "fixture-worker",
    principalUid: actor.principalUid,
    participantUid: actor.participantUid,
    workItemUid: item.workItemUid,
    workAttemptUid,
    purpose: ExecutionLeasePurpose.WORK_PRECHECK,
    operationInputSha256: workEffectOperationInputSha256(
      invocation,
      repository.workStorageLimits(),
    ),
    nonce: new Uint8Array(32).fill(0x41),
    hostSignature: new Uint8Array([1]),
    issuedAt: create(TimestampSchema, {
      seconds: BigInt(Math.floor(FIXED_DATE.getTime() / 1_000)),
    }),
    expiresAt: create(TimestampSchema, {
      seconds: BigInt(Math.floor(FIXED_DATE.getTime() / 1_000) + 10),
    }),
  });
  return {
    path,
    repository,
    context: {
      clock: () => FIXED_DATE,
      workStorageLimits: repository.workStorageLimits(),
      boardEventMaxFrameBytes: repository.boardEventMaxFrameBytes(),
    },
    lease,
    invocation,
    request: create(ReportWorkEffectResultRequestSchema, {
      executionLeaseUid,
      workAttemptUid,
      phase: WorkEffectPhase.PRECHECK,
      result: create(CommandResultSchema, {
        exitCode: 1,
        durationMs: 4n,
      }),
      idempotencyKey: `complete:${executionLeaseUid}`,
    }),
  };
}

function traceEffectEntryPoint(
  entryPoint: Exclude<EntryPoint, "schedule">,
  offset: number,
): EntryPointTrace {
  const fixture = effectFixture(offset);
  if (entryPoint === "report") {
    fixture.repository.issueWorkEffectExecutionLease(fixture.lease, fixture.invocation);
    fixture.repository.consumeWorkEffectExecutionLease(
      create(ConsumeExecutionLeaseRequestSchema, {
        executionLeaseUid: fixture.lease.executionLeaseUid,
        workerRef: fixture.lease.workerRef,
        nonce: fixture.lease.nonce,
        hostSignature: fixture.lease.hostSignature,
      }),
    );
  } else if (entryPoint === "failure") {
    fixture.repository.issueWorkEffectExecutionLease(fixture.lease, fixture.invocation);
  }
  fixture.repository.close();
  const database = new Database(fixture.path, { strict: true });
  const trace: EntryPointTrace = { modes: [], operations: [], publications: [] };
  instrumentDatabase(database, trace);
  const context: DurableWorkEffectLeaseContext = {
    ...fixture.context,
    database,
    publishBoardCommit: (_spaceUid, envelopes) => {
      trace.publications.push(boardEventCases(envelopes));
    },
  };
  try {
    if (entryPoint === "issue") {
      issueWorkEffectExecutionLease(context, fixture.lease, fixture.invocation);
    } else if (entryPoint === "report") {
      reportWorkEffectResult(context, fixture.request);
    } else {
      recordWorkEffectExecutionFailure(
        context,
        fixture.lease.executionLeaseUid,
        "fixture failure",
      );
    }
    return trace;
  } finally {
    database.close(false);
  }
}

function traceScheduleEntryPoint(offset: number): EntryPointTrace {
  const path = databasePath();
  const repository = new DurableSpaceLedgerRepository(path, () => FIXED_DATE);
  const foundation = createTypedWorkFoundation(repository, offset);
  const actor = {
    principalUid: foundation.principalUid,
    participantUid: foundation.participantUid,
  };
  const item = repository.createWorkItemFoundationIdempotent(
    manualWorkRequest(foundation, transportTestUid("idem", offset + 10)),
    transportTestUid("wrk", offset + 11),
    actor,
    actor,
    FIXED_DATE,
  ).response.workItem!;
  const boardEventMaxFrameBytes = repository.boardEventMaxFrameBytes();
  repository.close();
  const database = new Database(path, { strict: true });
  const dueAt = new Date(FIXED_DATE.getTime() + 60_000);
  const schedule = create(ScheduleSchema, {
    scheduleUid: transportTestUid("job", offset + 12),
    workItemUid: item.workItemUid,
    spec: {
      expression: "* * * * *",
      timeZoneRef: "UTC",
      missedRunGraceMs: 60_000n,
    },
    state: ScheduleState.ACTIVE,
    nextRunAt: timestamp(dueAt),
    createdAt: timestamp(FIXED_DATE),
    updatedAt: timestamp(FIXED_DATE),
  });
  const setup = database.transaction(() => {
    const storedItem = readWorkItemProjection(database, item.workItemUid);
    storedItem.mode = WorkMode.SUPERVISED;
    storedItem.schedule = schedule;
    storedItem.revisionCount += 1n;
    storedItem.updatedAt = timestamp(FIXED_DATE);
    insertWorkScheduleProjectionInsideTransaction(database, schedule, item.spaceUid);
    updateWorkItemProjectionInsideTransaction(database, storedItem);
  });
  setup.immediate();
  const trace: EntryPointTrace = { modes: [], operations: [], publications: [] };
  instrumentDatabase(database, trace);
  const context: DurableWorkScheduleContext = {
    database,
    boardEventMaxFrameBytes,
    publishBoardCommit: (_spaceUid, envelopes) => {
      trace.publications.push(boardEventCases(envelopes));
    },
  };
  try {
    evaluateDueWorkSchedules(
      context,
      dueAt,
      () => transportTestUid("run", offset + 13),
      () => "autonomy_inactive",
    );
    return trace;
  } finally {
    database.close(false);
  }
}

function instrumentDatabasePrototype(
  trace: EntryPointTrace,
  captureDirectBoardCommit = false,
): () => void {
  const prototype = Database.prototype;
  const publicationPrototype = DurableLedgerPublication.prototype;
  const query = prototype.query;
  const transaction = prototype.transaction;
  const publishCommit = publicationPrototype.publishCommit;
  const publishBoardCommit = publicationPrototype.publishBoardCommit;
  prototype.query = function (this: Database, sql: string) {
    if (sql.includes("SELECT 1 FROM work_dispatch_bindings WHERE work_attempt_uid = ?")) {
      trace.modes.length = 0;
      trace.operations.length = 0;
      trace.publications.length = 0;
    }
    const operation = operationForSql(sql);
    if (operation !== undefined) trace.operations.push(operation);
    return Reflect.apply(query, this, [sql]);
  } as typeof prototype.query;
  prototype.transaction = function (this: Database, callback: () => unknown) {
    const nativeTransaction = Reflect.apply(transaction, this, [callback]);
    const wrapped = ((...args: unknown[]) =>
      Reflect.apply(nativeTransaction, nativeTransaction, args)) as typeof nativeTransaction;
    wrapped.immediate = (...args: unknown[]) => {
      trace.modes.push("immediate");
      return Reflect.apply(nativeTransaction.immediate, nativeTransaction, args);
    };
    wrapped.deferred = (...args: unknown[]) => {
      trace.modes.push("deferred");
      return Reflect.apply(nativeTransaction.deferred, nativeTransaction, args);
    };
    wrapped.exclusive = (...args: unknown[]) =>
      Reflect.apply(nativeTransaction.exclusive, nativeTransaction, args);
    return wrapped;
  } as typeof prototype.transaction;
  publicationPrototype.publishCommit = function (
    this: DurableLedgerPublication,
    spaceUid,
    envelopes,
    additionalBoardEnvelopes = [],
  ) {
    if (additionalBoardEnvelopes.length > 0) {
      trace.publications.push(boardEventCases(additionalBoardEnvelopes));
    }
    return Reflect.apply(publishCommit, this, [
      spaceUid,
      envelopes,
      additionalBoardEnvelopes,
    ]);
  };
  publicationPrototype.publishBoardCommit = function (
    this: DurableLedgerPublication,
    spaceUid,
    envelopes,
  ) {
    if (captureDirectBoardCommit) {
      trace.publications.push(boardEventCases(envelopes));
    }
    return Reflect.apply(publishBoardCommit, this, [spaceUid, envelopes]);
  };
  return () => {
    prototype.query = query;
    prototype.transaction = transaction;
    publicationPrototype.publishCommit = publishCommit;
    publicationPrototype.publishBoardCommit = publishBoardCommit;
  };
}

function traceDispatchEntryPoint(
  budgetAdmission: boolean,
  offset: number,
): EntryPointTrace {
  const scenario = budgetAdmission
    ? undefined
    : createPendingManualWorkScenario(databasePath(), offset);
  const trace: EntryPointTrace = { modes: [], operations: [], publications: [] };
  const restore = instrumentDatabasePrototype(trace);
  try {
    if (scenario !== undefined) {
      scenario.repository.bindPendingWorkAttemptDispatchIdempotent(
        scenario.workAttemptUid,
        scenario.allocation,
        scenario.actor,
      );
      scenario.repository.close();
      return trace;
    }
    const blocked = blockedWorkScenario(databasePath(), offset);
    blocked.value.close();
    return trace;
  } finally {
    restore();
    scenario?.repository.close();
  }
}

function traceFoundationEntryPoint(
  entryPoint: "create" | "update" | "pause" | "resume" | "cancel",
  offset: number,
): EntryPointTrace {
  const repository = new DurableSpaceLedgerRepository(databasePath(), () => FIXED_DATE);
  const foundation = createTypedWorkFoundation(repository, offset);
  const actor = {
    principalUid: foundation.principalUid,
    participantUid: foundation.participantUid,
  };
  const createRequest = manualWorkRequest(
    foundation,
    transportTestUid("idem", offset + 10),
  );
  let item = entryPoint === "create"
    ? undefined
    : repository.createWorkItemFoundationIdempotent(
      createRequest,
      transportTestUid("wrk", offset + 11),
      actor,
      actor,
      FIXED_DATE,
    ).response.workItem!;
  if (entryPoint === "resume") {
    item = repository.pauseWorkItemFoundationIdempotent(
      create(PauseWorkItemRequestSchema, {
        workItemUid: item!.workItemUid,
        idempotencyKey: transportTestUid("idem", offset + 12),
        expectedRevisionCount: item!.revisionCount,
      }),
      actor,
      FIXED_DATE,
    ).response.workItem!;
  }
  const trace: EntryPointTrace = { modes: [], operations: [], publications: [] };
  const restore = instrumentDatabasePrototype(trace, true);
  try {
    if (entryPoint === "create") {
      repository.createWorkItemFoundationIdempotent(
        create(CreateWorkItemRequestSchema, createRequest),
        transportTestUid("wrk", offset + 11),
        actor,
        actor,
        FIXED_DATE,
      );
    } else if (entryPoint === "update") {
      repository.updateWorkItemFoundationIdempotent(
        create(UpdateWorkItemRequestSchema, {
          workItemUid: item!.workItemUid,
          workItem: createRequest.workItem,
          idempotencyKey: transportTestUid("idem", offset + 12),
          expectedRevisionCount: item!.revisionCount,
        }),
        actor,
        FIXED_DATE,
      );
    } else if (entryPoint === "pause") {
      repository.pauseWorkItemFoundationIdempotent(
        create(PauseWorkItemRequestSchema, {
          workItemUid: item!.workItemUid,
          idempotencyKey: transportTestUid("idem", offset + 12),
          expectedRevisionCount: item!.revisionCount,
        }),
        actor,
        FIXED_DATE,
      );
    } else if (entryPoint === "resume") {
      repository.resumeWorkItemFoundationIdempotent(
        create(ResumeWorkItemRequestSchema, {
          workItemUid: item!.workItemUid,
          idempotencyKey: transportTestUid("idem", offset + 13),
          expectedRevisionCount: item!.revisionCount,
        }),
        actor,
        FIXED_DATE,
      );
    } else {
      repository.cancelWorkItemFoundationIdempotent(
        create(CancelWorkItemRequestSchema, {
          workItemUid: item!.workItemUid,
          idempotencyKey: transportTestUid("idem", offset + 12),
          expectedRevisionCount: item!.revisionCount,
        }),
        actor,
        FIXED_DATE,
      );
    }
    return trace;
  } finally {
    restore();
    repository.close();
  }
}

function traceWorkEntryPoints(): Record<EntryPoint, EntryPointTrace> {
  return {
    issue: traceEffectEntryPoint("issue", 20_000),
    report: traceEffectEntryPoint("report", 20_100),
    failure: traceEffectEntryPoint("failure", 20_200),
    schedule: traceScheduleEntryPoint(20_300),
    dispatch: traceDispatchEntryPoint(false, 20_400),
    budgetDispatch: traceDispatchEntryPoint(true, 20_500),
    create: traceFoundationEntryPoint("create", 20_600),
    update: traceFoundationEntryPoint("update", 20_700),
    pause: traceFoundationEntryPoint("pause", 20_800),
    resume: traceFoundationEntryPoint("resume", 20_900),
    cancel: traceFoundationEntryPoint("cancel", 21_000),
  };
}

test("uses immediate isolation for every extracted Work entry point", () => {
  const traces = traceWorkEntryPoints();
  expect({
    issue: traces.issue.modes,
    report: traces.report.modes,
    failure: traces.failure.modes,
    schedule: traces.schedule.modes,
    dispatch: traces.dispatch.modes,
    budgetDispatch: traces.budgetDispatch.modes,
    create: traces.create.modes,
    update: traces.update.modes,
    pause: traces.pause.modes,
    resume: traces.resume.modes,
    cancel: traces.cancel.modes,
  }).toEqual({
    issue: ["immediate"],
    report: ["immediate"],
    failure: ["immediate"],
    schedule: ["immediate"],
    dispatch: ["immediate"],
    budgetDispatch: ["immediate"],
    create: ["immediate"],
    update: ["immediate"],
    pause: ["immediate"],
    resume: ["immediate"],
    cancel: ["immediate"],
  });
});

test("keeps Work projection and Board append operations in exact order", () => {
  const traces = traceWorkEntryPoints();
  expect({
    issue: traces.issue.operations,
    report: traces.report.operations,
    failure: traces.failure.operations,
    schedule: traces.schedule.operations,
    dispatch: traces.dispatch.operations,
    budgetDispatch: traces.budgetDispatch.operations,
    create: traces.create.operations,
    update: traces.update.operations,
    pause: traces.pause.operations,
    resume: traces.resume.operations,
    cancel: traces.cancel.operations,
  }).toEqual({
    issue: [
      "updateWorkAttemptProjectionInsideTransaction",
      "appendBoardEventInsideTransaction",
    ],
    report: [
      "updateWorkAttemptProjectionInsideTransaction",
      "appendBoardEventInsideTransaction",
      "updateWorkItemProjectionInsideTransaction",
      "appendBoardEventInsideTransaction",
    ],
    failure: [
      "updateWorkAttemptProjectionInsideTransaction",
      "updateWorkItemProjectionInsideTransaction",
      "appendBoardEventInsideTransaction",
      "appendBoardEventInsideTransaction",
    ],
    schedule: [
      "insertWorkAttemptProjectionInsideTransaction",
      "updateWorkScheduleProjectionInsideTransaction",
      "updateWorkItemProjectionInsideTransaction",
      "appendBoardEventInsideTransaction",
      "appendBoardEventInsideTransaction",
      "appendBoardEventInsideTransaction",
    ],
    dispatch: [
      "updateWorkAttemptProjectionInsideTransaction",
      "appendBoardEventInsideTransaction",
    ],
    budgetDispatch: [
      "updateWorkAttemptProjectionInsideTransaction",
      "appendBoardEventInsideTransaction",
      "updateWorkItemProjectionInsideTransaction",
      "appendBoardEventInsideTransaction",
    ],
    create: [
      "insertWorkItemProjectionInsideTransaction",
      "appendBoardEventInsideTransaction",
    ],
    update: [
      "updateWorkItemProjectionInsideTransaction",
      "appendBoardEventInsideTransaction",
    ],
    pause: [
      "updateWorkItemProjectionInsideTransaction",
      "appendBoardEventInsideTransaction",
    ],
    resume: [
      "updateWorkItemProjectionInsideTransaction",
      "appendBoardEventInsideTransaction",
    ],
    cancel: [
      "updateWorkItemProjectionInsideTransaction",
      "appendBoardEventInsideTransaction",
    ],
  });
});

test("publishes Board envelope cases in exact commit order", () => {
  const traces = traceWorkEntryPoints();
  expect({
    issue: traces.issue.publications,
    report: traces.report.publications,
    failure: traces.failure.publications,
    schedule: traces.schedule.publications,
    dispatch: traces.dispatch.publications,
    budgetDispatch: traces.budgetDispatch.publications,
    create: traces.create.publications,
    update: traces.update.publications,
    pause: traces.pause.publications,
    resume: traces.resume.publications,
    cancel: traces.cancel.publications,
  }).toEqual({
    issue: [["workAttemptUpdated"]],
    report: [["workAttemptUpdated", "workItemUpdated"]],
    failure: [["workAttemptUpdated", "workItemUpdated"]],
    schedule: [["scheduleUpdated", "workAttemptCreated", "workItemUpdated"]],
    dispatch: [["workAttemptUpdated"]],
    budgetDispatch: [["workAttemptUpdated", "workItemUpdated"]],
    create: [["workItemCreated"]],
    update: [["workItemUpdated"]],
    pause: [["workItemUpdated"]],
    resume: [["workItemUpdated"]],
    cancel: [["workItemUpdated"]],
  });
});
