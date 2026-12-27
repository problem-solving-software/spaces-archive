import { clone, create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import type { Database } from "bun:sqlite";
import {
  AutonomyState,
  ContentPartSchema,
  ThreadSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { AutonomySession } from
  "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type { EventEnvelope } from
  "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { ParticipantKind } from
  "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  BoardEventSchema,
  ScheduleSchema,
  ScheduleState,
  WorkEventActorSchema,
  WorkItemCreatedSchema,
  WorkItemSchema,
  WorkItemState,
  WorkItemUpdatedSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import type {
  CreateWorkItemRequest,
  UpdateWorkItemRequest,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  CreateWorkItemRequestSchema,
  CreateWorkItemResponseSchema,
  UpdateWorkItemRequestSchema,
  UpdateWorkItemResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import {
  idempotencyRow,
  insertIdempotencyResult,
  readRequired,
  requireMutableSpace,
  requireParticipant,
} from "./durable-space-ledger-kernel.ts";
import {
  requireFoundationWorkItemLifecycleFrameCapacity,
  requireWorkItemCapacityInsideTransaction,
  requireWorkScheduleCapacityInsideTransaction,
} from "./durable-ledger-ops.ts";
import { appendBoardEventInsideTransaction } from
  "./durable-space-ledger-board.ts";
import {
  bytesEqual,
  compareTimestamps,
  decodeStoredCanonical,
  normalizeSQLiteError,
  requireMessage,
  requireSpace,
  requireTypedUID,
  requireUID,
  timestamp,
  validateWorkItemDraft,
} from "./durable-space-ledger-support.ts";
import {
  insertWorkItemProjectionInsideTransaction,
  insertWorkScheduleProjectionInsideTransaction,
  readWorkItemProjection,
  updateWorkItemProjectionInsideTransaction,
  updateWorkScheduleProjectionInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import type {
  DurableIdempotencyKey,
  DurableWorkActor,
  DurableWorkExecutionIdentity,
  DurableWorkItemCreationResult,
  DurableWorkItemUpdateResult,
  WorkStorageLimits,
} from "./durable-space-ledger.ts";
import { validateWorkSchedule } from "./work-schedule.ts";

export interface DurableWorkFoundationContext {
  readonly database: Database;
  readonly workStorageLimits: WorkStorageLimits;
  readonly boardEventMaxFrameBytes: number | undefined;
  readonly findAutonomySession: (autonomySessionUid: string) =>
    AutonomySession | undefined;
  readonly publishBoardCommit: (
    spaceUid: string,
    envelopes: readonly EventEnvelope[],
  ) => void;
}

export function createWorkItemFoundationIdempotent(
  ctx: DurableWorkFoundationContext,
  request: CreateWorkItemRequest,
  workItemUid: string,
  actor: DurableWorkActor,
  execution: DurableWorkExecutionIdentity,
  at: Date,
  scheduleUid?: string): DurableWorkItemCreationResult {
  requireTypedUID(workItemUid, "wrk", "work_item_uid");
  requireUID(actor.principalUid, "Work actor principal_uid");
  requireUID(actor.participantUid, "Work actor participant_uid");
  requireUID(request.idempotencyKey, "WorkItem idempotency_key");
  const draft = requireMessage(
    request.workItem,
    "CreateWorkItemRequest.work_item");
  const requestBytes = canonicalProtoBytes(
    CreateWorkItemRequestSchema,
    request);
  const idempotency: DurableIdempotencyKey = {
    principalUid: actor.principalUid,
    method: "spaces.v1.WorkService/CreateWorkItem",
    key: request.idempotencyKey,
    requestBytes,
  };
  const transaction = ctx.database.transaction(() => {
    const existing = idempotencyRow(ctx.database, idempotency);
    if (existing !== null) {
      if (!bytesEqual(existing.request, requestBytes)) {
        throw new DurableLedgerInvariantError(
          "WorkItem idempotency key conflicts");
      }
      if (existing.result_type !== CreateWorkItemResponseSchema.typeName) {
        throw new DurableLedgerInvariantError(
          "stored WorkItem creation result type is invalid");
      }
      return {
        response: decodeStoredCanonical(
          CreateWorkItemResponseSchema,
          existing.result,
          "stored WorkItem creation response is invalid"),
        replayed: true as const,
        boardEnvelopes: [] as readonly EventEnvelope[],
      };
    }
    requireMutableSpace(ctx.database, draft.spaceUid);
    const thread = readRequired(ctx.database,
      "threads",
      "thread_uid",
      draft.threadUid,
      ThreadSchema);
    requireSpace(thread.spaceUid, draft.spaceUid, "WorkItem Thread");
    const actorParticipant = requireParticipant(ctx.database,
      draft.spaceUid,
      actor.participantUid);
    if (
      actorParticipant.principalUid !== actor.principalUid ||
      actorParticipant.deactivatedAt !== undefined
    ) {
      throw new DurableLedgerInvariantError(
        "WorkItem actor identity is not active and principal-bound");
    }
    const executionParticipant = requireParticipant(ctx.database,
      draft.spaceUid,
      execution.participantUid);
    if (
      executionParticipant.principalUid !== execution.principalUid ||
      executionParticipant.deactivatedAt !== undefined
    ) {
      throw new DurableLedgerInvariantError(
        "WorkItem execution identity is not active and principal-bound");
    }
    validateWorkItemDraft(draft, ctx.workStorageLimits, at);
    for (const targetParticipantUid of draft.targetParticipantUids) {
      const target = requireParticipant(ctx.database,
        draft.spaceUid,
        targetParticipantUid);
      if (
        target.kind !== ParticipantKind.HOSTED_AGENT ||
        target.deactivatedAt !== undefined
      ) {
        throw new DurableLedgerInvariantError(
          "WorkItem target must be an active hosted agent");
      }
    }
    if (
      draft.autonomySessionUid === undefined &&
      (
        execution.principalUid !== actor.principalUid ||
        execution.participantUid !== actor.participantUid
      )
    ) {
      throw new DurableLedgerInvariantError(
        "manual WorkItem execution identity must equal its creator");
    }
    if (draft.schedule !== undefined && scheduleUid === undefined) {
      throw new DurableLedgerInvariantError(
        "scheduled WorkItem requires a schedule_uid allocation");
    }
    if (scheduleUid !== undefined) {
      requireTypedUID(scheduleUid, "job", "schedule_uid");
    }
    if (draft.autonomySessionUid !== undefined) {
      const session = ctx.findAutonomySession(draft.autonomySessionUid);
      if (
        session === undefined ||
        session.state !== AutonomyState.ACTIVE ||
        session.spaceUid !== draft.spaceUid ||
        (
          session.threadUid !== undefined &&
          session.threadUid !== draft.threadUid
        ) ||
        session.delegatePrincipalUid !== execution.principalUid ||
        session.delegateParticipantUid !== execution.participantUid
      ) {
        throw new DurableLedgerInvariantError(
          "WorkItem AutonomySession is inactive or outside its scope");
      }
    }
    requireWorkItemCapacityInsideTransaction(ctx.database, ctx.workStorageLimits, draft.spaceUid);
    if (draft.schedule !== undefined) {
      requireWorkScheduleCapacityInsideTransaction(ctx.database, ctx.workStorageLimits, draft.spaceUid);
    }
    const createdAt = timestamp(at);
    const schedule = draft.schedule === undefined
      ? undefined
      : create(ScheduleSchema, {
        scheduleUid: scheduleUid!,
        workItemUid,
        spec: draft.schedule,
        state: ScheduleState.ACTIVE,
        nextRunAt: timestamp(validateWorkSchedule(
          draft.schedule,
          at,
          ctx.workStorageLimits.maxMissedRunGraceMilliseconds).nextRunAt),
        createdAt,
        updatedAt: clone(TimestampSchema, createdAt),
      });
    const workItem = create(WorkItemSchema, {
      workItemUid,
      spaceUid: draft.spaceUid,
      threadUid: draft.threadUid,
      title: draft.title,
      promptParts: draft.promptParts,
      targetParticipantUids: draft.targetParticipantUids,
      mode: draft.mode,
      state: WorkItemState.ACTIVE,
      precheck: draft.precheck,
      verification: draft.verification,
      schedule,
      autonomySessionUid: draft.autonomySessionUid,
      budgetUid: draft.budgetUid,
      createdByPrincipalUid: actor.principalUid,
      createdByParticipantUid: actor.participantUid,
      createdByClientUid: actor.clientUid,
      originTurnUid: draft.originTurnUid,
      originDispatchUid: draft.originDispatchUid,
      createdAt,
      updatedAt: clone(TimestampSchema, createdAt),
      revisionCount: 1n,
      executionPrincipalUid: execution.principalUid,
      executionParticipantUid: execution.participantUid,
    });
    requireFoundationWorkItemLifecycleFrameCapacity(ctx.boardEventMaxFrameBytes, workItem);
    insertWorkItemProjectionInsideTransaction(ctx.database, workItem);
    if (schedule !== undefined) {
      insertWorkScheduleProjectionInsideTransaction(ctx.database,
        schedule,
        workItem.spaceUid);
    }
    const envelope = appendBoardEventInsideTransaction(ctx.database, ctx.boardEventMaxFrameBytes,
      workItem.spaceUid,
      create(BoardEventSchema, {
        event: {
          case: "workItemCreated",
          value: create(WorkItemCreatedSchema, {
            workItem,
            actor: create(WorkEventActorSchema, {
              principalUid: actor.principalUid,
              participantUid: actor.participantUid,
              clientUid: actor.clientUid,
            }),
          }),
        },
      }),
      actor.participantUid,
      at);
    const response = create(CreateWorkItemResponseSchema, { workItem });
    insertIdempotencyResult(ctx.database,
      idempotency,
      CreateWorkItemResponseSchema.typeName,
      canonicalProtoBytes(CreateWorkItemResponseSchema, response));
    return {
      response,
      replayed: false as const,
      boardEnvelopes: [envelope] as readonly EventEnvelope[],
    };
  });
  try {
    const result = transaction.immediate();
    const spaceUid = requireMessage(
      result.response.workItem,
      "CreateWorkItemResponse.work_item").spaceUid;
    ctx.publishBoardCommit(spaceUid, result.boardEnvelopes);
    return result;
  } catch (error) {
    throw normalizeSQLiteError(error);
  }
}

export function updateWorkItemFoundationIdempotent(
  ctx: DurableWorkFoundationContext,
  request: UpdateWorkItemRequest,
  actor: DurableWorkActor,
  at: Date,
  scheduleUid?: string): DurableWorkItemUpdateResult {
  requireTypedUID(request.workItemUid, "wrk", "work_item_uid");
  requireUID(request.idempotencyKey, "WorkItem idempotency_key");
  requireUID(actor.principalUid, "Work actor principal_uid");
  requireUID(actor.participantUid, "Work actor participant_uid");
  if (request.expectedRevisionCount < 1n) {
    throw new DurableLedgerInvariantError(
      "WorkItem update expected_revision_count must be positive");
  }
  const draft = requireMessage(
    request.workItem,
    "UpdateWorkItemRequest.work_item");
  const requestBytes = canonicalProtoBytes(
    UpdateWorkItemRequestSchema,
    request);
  const idempotency: DurableIdempotencyKey = {
    principalUid: actor.principalUid,
    method: `spaces.v1.WorkService/UpdateWorkItem/${request.workItemUid}`,
    key: request.idempotencyKey,
    requestBytes,
  };
  const transaction = ctx.database.transaction(() => {
    const existing = idempotencyRow(ctx.database, idempotency);
    if (existing !== null) {
      if (!bytesEqual(existing.request, requestBytes)) {
        throw new DurableLedgerInvariantError(
          "WorkItem update idempotency key conflicts");
      }
      if (existing.result_type !== UpdateWorkItemResponseSchema.typeName) {
        throw new DurableLedgerInvariantError(
          "stored WorkItem update result type is invalid");
      }
      return {
        response: decodeStoredCanonical(
          UpdateWorkItemResponseSchema,
          existing.result,
          "stored WorkItem update response is invalid"),
        replayed: true as const,
        boardEnvelopes: [] as readonly EventEnvelope[],
      };
    }
    const workItem = readWorkItemProjection(ctx.database, request.workItemUid);
    requireMutableSpace(ctx.database, workItem.spaceUid);
    const actorParticipant = requireParticipant(ctx.database,
      workItem.spaceUid,
      actor.participantUid);
    if (
      actorParticipant.principalUid !== actor.principalUid ||
      actorParticipant.deactivatedAt !== undefined
    ) {
      throw new DurableLedgerInvariantError(
        "WorkItem update actor is not active and principal-bound");
    }
    validateWorkItemDraft(draft, ctx.workStorageLimits, at);
    if (
      draft.spaceUid !== workItem.spaceUid ||
      draft.threadUid !== workItem.threadUid
    ) {
      throw new DurableLedgerInvariantError(
        "WorkItem update cannot change immutable scope");
    }
    if (
      (
        workItem.state !== WorkItemState.ACTIVE &&
        workItem.state !== WorkItemState.PAUSED
      ) ||
      workItem.revisionCount !== request.expectedRevisionCount
    ) {
      throw new DurableLedgerInvariantError(
        "WorkItem update conflicts with current state or revision");
    }
    const updatedAt = timestamp(at);
    if (compareTimestamps(updatedAt, workItem.updatedAt!) < 0) {
      throw new DurableLedgerInvariantError(
        "WorkItem update trusted time regressed");
    }
    for (const targetParticipantUid of draft.targetParticipantUids) {
      const target = requireParticipant(ctx.database,
        workItem.spaceUid,
        targetParticipantUid);
      if (
        target.kind !== ParticipantKind.HOSTED_AGENT ||
        target.deactivatedAt !== undefined
      ) {
        throw new DurableLedgerInvariantError(
          "WorkItem update target must be an active hosted agent");
      }
    }
    if (
      draft.autonomySessionUid !== workItem.autonomySessionUid ||
      draft.budgetUid !== workItem.budgetUid ||
      draft.originTurnUid !== workItem.originTurnUid ||
      draft.originDispatchUid !== workItem.originDispatchUid
    ) {
      throw new DurableLedgerInvariantError(
        "WorkItem update cannot change provenance or authority bindings");
    }
    if (
      draft.schedule !== undefined &&
      workItem.schedule === undefined &&
      scheduleUid === undefined
    ) {
      throw new DurableLedgerInvariantError(
        "new Work Schedule requires a schedule_uid allocation");
    }
    workItem.title = draft.title;
    workItem.promptParts = draft.promptParts.map((part) =>
      clone(ContentPartSchema, part)
    );
    workItem.targetParticipantUids = [...draft.targetParticipantUids];
    workItem.mode = draft.mode;
    workItem.precheck = draft.precheck;
    workItem.verification = draft.verification;
    const priorSchedule = workItem.schedule;
    if (draft.schedule === undefined) {
      if (priorSchedule !== undefined) {
        throw new DurableLedgerInvariantError(
          "Work Schedule removal requires cancelling the WorkItem");
      }
    } else if (priorSchedule === undefined) {
      requireWorkScheduleCapacityInsideTransaction(ctx.database, ctx.workStorageLimits, workItem.spaceUid);
      const createdAt = clone(TimestampSchema, updatedAt);
      workItem.schedule = create(ScheduleSchema, {
        scheduleUid: scheduleUid!,
        workItemUid: workItem.workItemUid,
        spec: draft.schedule,
        state: workItem.state === WorkItemState.PAUSED
          ? ScheduleState.PAUSED
          : ScheduleState.ACTIVE,
        ...(workItem.state === WorkItemState.PAUSED
          ? {}
          : {
            nextRunAt: timestamp(validateWorkSchedule(
              draft.schedule,
              at,
              ctx.workStorageLimits.maxMissedRunGraceMilliseconds).nextRunAt),
          }),
        createdAt,
        updatedAt: clone(TimestampSchema, updatedAt),
      });
      insertWorkScheduleProjectionInsideTransaction(ctx.database,
        workItem.schedule,
        workItem.spaceUid);
    } else {
      priorSchedule.spec = draft.schedule;
      priorSchedule.updatedAt = clone(TimestampSchema, updatedAt);
      priorSchedule.lastEvaluatedAt = undefined;
      priorSchedule.nextRunAt = priorSchedule.state === ScheduleState.ACTIVE
        ? timestamp(validateWorkSchedule(
          draft.schedule,
          at,
          ctx.workStorageLimits.maxMissedRunGraceMilliseconds).nextRunAt)
        : undefined;
      updateWorkScheduleProjectionInsideTransaction(ctx.database, priorSchedule);
    }
    workItem.updatedAt = updatedAt;
    workItem.revisionCount += 1n;
    requireFoundationWorkItemLifecycleFrameCapacity(ctx.boardEventMaxFrameBytes, workItem);
    updateWorkItemProjectionInsideTransaction(ctx.database, workItem);
    const envelope = appendBoardEventInsideTransaction(ctx.database, ctx.boardEventMaxFrameBytes,
      workItem.spaceUid,
      create(BoardEventSchema, {
        event: {
          case: "workItemUpdated",
          value: create(WorkItemUpdatedSchema, {
            workItem,
            actor: create(WorkEventActorSchema, {
              principalUid: actor.principalUid,
              participantUid: actor.participantUid,
              clientUid: actor.clientUid,
            }),
          }),
        },
      }),
      actor.participantUid,
      at);
    const response = create(UpdateWorkItemResponseSchema, { workItem });
    insertIdempotencyResult(ctx.database,
      idempotency,
      UpdateWorkItemResponseSchema.typeName,
      canonicalProtoBytes(UpdateWorkItemResponseSchema, response));
    return {
      response,
      replayed: false as const,
      boardEnvelopes: [envelope] as readonly EventEnvelope[],
    };
  });
  try {
    const result = transaction.immediate();
    const spaceUid = requireMessage(
      result.response.workItem,
      "UpdateWorkItemResponse.work_item").spaceUid;
    ctx.publishBoardCommit(spaceUid, result.boardEnvelopes);
    return result;
  } catch (error) {
    throw normalizeSQLiteError(error);
  }
}
