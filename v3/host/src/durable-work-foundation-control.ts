import { clone, create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import type { Database } from "bun:sqlite";
import { ExecutionLeaseState } from
  "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type { EventEnvelope } from
  "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  BoardEventSchema,
  ScheduleState,
  ScheduleUpdatedSchema,
  WorkAttemptSchema,
  WorkAttemptState,
  WorkAttemptUpdatedSchema,
  WorkCancelReason,
  WorkEventActorSchema,
  WorkItemState,
  WorkItemUpdatedSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import type { WorkAttempt } from
  "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import type {
  CancelWorkItemResponse,
  PauseWorkItemResponse,
  ResumeWorkItemResponse,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  CancelWorkItemRequestSchema,
  CancelWorkItemResponseSchema,
  PauseWorkItemRequestSchema,
  PauseWorkItemResponseSchema,
  ResumeWorkItemRequestSchema,
  ResumeWorkItemResponseSchema,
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
  requireFoundationWorkAttemptResponseFrameCapacity,
  requireFoundationWorkItemResponseFrameCapacity,
} from "./durable-ledger-ops.ts";
import { appendBoardEventInsideTransaction } from
  "./durable-space-ledger-board.ts";
import {
  bytesEqual,
  decodeStoredCanonical,
  normalizeSQLiteError,
  requireMessage,
  requireText,
  requireTypedUID,
  requireUID,
  timestamp,
  validateStoredFoundationWorkAttempt,
  validateStoredFoundationWorkItem,
} from "./durable-space-ledger-support.ts";
import {
  readWorkItemProjection,
  updateWorkAttemptProjectionInsideTransaction,
  updateWorkItemProjectionInsideTransaction,
  updateWorkScheduleProjectionInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import type {
  DurableIdempotencyKey,
  DurableWorkActor,
  DurableWorkItemControlInput,
  DurableWorkItemControlResult,
  WorkStorageLimits,
} from "./durable-space-ledger.ts";
import { validateWorkSchedule } from "./work-schedule.ts";

export interface DurableWorkFoundationControlContext {
  readonly database: Database;
  readonly workStorageLimits: WorkStorageLimits;
  readonly boardEventMaxFrameBytes: number | undefined;
  readonly publishBoardCommit: (
    spaceUid: string,
    envelopes: readonly EventEnvelope[],
  ) => void;
}

export function controlManualWorkItemFoundationIdempotent(
  ctx: DurableWorkFoundationControlContext,
  input: DurableWorkItemControlInput,
  actor: DurableWorkActor,
  at: Date): DurableWorkItemControlResult<
  PauseWorkItemResponse | ResumeWorkItemResponse | CancelWorkItemResponse
> {
  const request = input.request;
  requireTypedUID(request.workItemUid, "wrk", "work_item_uid");
  requireUID(request.idempotencyKey, "WorkItem control idempotency_key");
  requireUID(actor.principalUid, "Work actor principal_uid");
  requireUID(actor.participantUid, "Work actor participant_uid");
  if (request.expectedRevisionCount === 0n) {
    throw new DurableLedgerInvariantError(
      "WorkItem control expected_revision_count must be positive");
  }
  const requestBytes = input.action === "pause"
    ? canonicalProtoBytes(PauseWorkItemRequestSchema, input.request)
    : input.action === "resume"
    ? canonicalProtoBytes(ResumeWorkItemRequestSchema, input.request)
    : canonicalProtoBytes(CancelWorkItemRequestSchema, input.request);
  const method = `spaces.v1.WorkService/${
    input.action === "pause"
      ? "PauseWorkItem"
      : input.action === "resume"
      ? "ResumeWorkItem"
      : "CancelWorkItem"
  }/${request.workItemUid}`;
  const resultType = input.action === "pause"
    ? PauseWorkItemResponseSchema.typeName
    : input.action === "resume"
    ? ResumeWorkItemResponseSchema.typeName
    : CancelWorkItemResponseSchema.typeName;
  const idempotency: DurableIdempotencyKey = {
    principalUid: actor.principalUid,
    method,
    key: request.idempotencyKey,
    requestBytes,
  };
  const transaction = ctx.database.transaction(() => {
    const existing = idempotencyRow(ctx.database, idempotency);
    if (existing !== null) {
      if (!bytesEqual(existing.request, requestBytes)) {
        throw new DurableLedgerInvariantError(
          "WorkItem control idempotency key conflicts");
      }
      if (existing.result_type !== resultType) {
        throw new DurableLedgerInvariantError(
          "stored WorkItem control result type is invalid");
      }
      const response = input.action === "pause"
        ? decodeStoredCanonical(
          PauseWorkItemResponseSchema,
          existing.result,
          "stored PauseWorkItem response is invalid")
        : input.action === "resume"
        ? decodeStoredCanonical(
          ResumeWorkItemResponseSchema,
          existing.result,
          "stored ResumeWorkItem response is invalid")
        : decodeStoredCanonical(
          CancelWorkItemResponseSchema,
          existing.result,
          "stored CancelWorkItem response is invalid");
      const responseItem = requireMessage(
        response.workItem,
        "stored WorkItem control response.work_item");
      const replayAttempt = input.action === "cancel" &&
          responseItem.lastAttemptUid !== undefined
        ? readRequired(ctx.database,
          "work_attempts",
          "work_attempt_uid",
          responseItem.lastAttemptUid,
          WorkAttemptSchema)
        : undefined;
      return {
        response,
        ...(replayAttempt === undefined ? {} : {
          workAttempt: replayAttempt,
        }),
        replayed: true as const,
        boardEnvelopes: [] as readonly EventEnvelope[],
      };
    }
    const workItem = readWorkItemProjection(ctx.database, request.workItemUid);
    validateStoredFoundationWorkItem(workItem);
    requireMutableSpace(ctx.database, workItem.spaceUid);
    const actorParticipant = requireParticipant(ctx.database,
      workItem.spaceUid,
      actor.participantUid);
    if (
      actorParticipant.principalUid !== actor.principalUid ||
      actorParticipant.deactivatedAt !== undefined
    ) {
      throw new DurableLedgerInvariantError(
        "WorkItem control actor is not active and principal-bound");
    }
    if (
      workItem.revisionCount !== request.expectedRevisionCount ||
      (
        input.action === "pause"
          ? workItem.state !== WorkItemState.ACTIVE
          : input.action === "resume"
          ? workItem.state !== WorkItemState.PAUSED
          : (
            workItem.state !== WorkItemState.ACTIVE &&
            workItem.state !== WorkItemState.PAUSED &&
            workItem.state !== WorkItemState.RUNNING &&
            workItem.state !== WorkItemState.BLOCKED
          )
      )
    ) {
      throw new DurableLedgerInvariantError(
        "WorkItem control transition conflicts with current state or revision");
    }
    const changedAt = timestamp(at);
    const eventActor = create(WorkEventActorSchema, {
      principalUid: actor.principalUid,
      participantUid: actor.participantUid,
      clientUid: actor.clientUid,
    });
    const boardEnvelopes: EventEnvelope[] = [];
    let workAttempt: WorkAttempt | undefined;
    if (
      input.action === "cancel" &&
      workItem.state === WorkItemState.RUNNING
    ) {
      const attemptUid = requireText(
        workItem.lastAttemptUid,
        "running WorkItem.last_attempt_uid");
      workAttempt = readRequired(ctx.database,
        "work_attempts",
        "work_attempt_uid",
        attemptUid,
        WorkAttemptSchema);
      validateStoredFoundationWorkAttempt(workAttempt);
      if (
        workAttempt.workItemUid !== workItem.workItemUid ||
        workAttempt.spaceUid !== workItem.spaceUid ||
        ![
          WorkAttemptState.PENDING,
          WorkAttemptState.PRECHECKING,
          WorkAttemptState.VERIFYING,
        ].includes(workAttempt.state) ||
        (
          workAttempt.state === WorkAttemptState.VERIFYING
            ? workAttempt.dispatchUid === undefined
            : workAttempt.dispatchUid !== undefined
        )
      ) {
        throw new DurableLedgerInvariantError(
          "running WorkItem is not owned by a cancellable pending attempt");
      }
      const priorAttemptState = workAttempt.state;
      workAttempt.state = WorkAttemptState.CANCELLED;
      workAttempt.cancelReason = WorkCancelReason.WORK_ITEM_CANCELLED;
      workAttempt.updatedAt = clone(TimestampSchema, changedAt);
      workAttempt.terminalAt = clone(TimestampSchema, changedAt);
      requireFoundationWorkAttemptResponseFrameCapacity(ctx.boardEventMaxFrameBytes, workAttempt);
      updateWorkAttemptProjectionInsideTransaction(ctx.database,
        workAttempt,
        priorAttemptState);
      if (
        priorAttemptState === WorkAttemptState.PRECHECKING ||
        priorAttemptState === WorkAttemptState.VERIFYING
      ) {
        const revoked = ctx.database.query(
          `UPDATE work_effect_leases SET state = ?
           WHERE work_attempt_uid = ? AND state IN (?, ?)`).run(
          ExecutionLeaseState.REVOKED,
          workAttempt.workAttemptUid,
          ExecutionLeaseState.ISSUED,
          ExecutionLeaseState.CONSUMED);
        if (revoked.changes !== 1) {
          throw new DurableLedgerInvariantError(
            "active Work effect cancellation lost its lease");
        }
      }
      boardEnvelopes.push(appendBoardEventInsideTransaction(ctx.database, ctx.boardEventMaxFrameBytes,
        workItem.spaceUid,
        create(BoardEventSchema, {
          event: {
            case: "workAttemptUpdated",
            value: create(WorkAttemptUpdatedSchema, {
              workAttempt,
              actor: eventActor,
            }),
          },
        }),
        actor.participantUid,
        at));
    }
    workItem.state = input.action === "pause"
      ? WorkItemState.PAUSED
      : input.action === "resume"
      ? WorkItemState.ACTIVE
      : WorkItemState.CANCELLED;
    workItem.updatedAt = clone(TimestampSchema, changedAt);
    workItem.revisionCount += 1n;
    if (input.action === "cancel") {
      workItem.cancelReason = WorkCancelReason.USER_REQUESTED;
      workItem.terminalAt = clone(TimestampSchema, changedAt);
    }
    if (workItem.schedule !== undefined) {
      workItem.schedule.state = input.action === "pause"
        ? ScheduleState.PAUSED
        : input.action === "resume"
        ? ScheduleState.ACTIVE
        : ScheduleState.STOPPED;
      workItem.schedule.updatedAt = clone(TimestampSchema, changedAt);
      workItem.schedule.nextRunAt = input.action === "resume"
        ? timestamp(validateWorkSchedule(
          requireMessage(workItem.schedule.spec, "Schedule.spec"),
          at,
          ctx.workStorageLimits.maxMissedRunGraceMilliseconds).nextRunAt)
        : undefined;
      if (input.action === "resume") {
        workItem.schedule.lastEvaluatedAt = clone(
          TimestampSchema,
          changedAt);
      }
      updateWorkScheduleProjectionInsideTransaction(ctx.database,
        workItem.schedule);
      boardEnvelopes.push(appendBoardEventInsideTransaction(ctx.database, ctx.boardEventMaxFrameBytes,
        workItem.spaceUid,
        create(BoardEventSchema, {
          event: {
            case: "scheduleUpdated",
            value: create(ScheduleUpdatedSchema, {
              schedule: workItem.schedule,
              actor: eventActor,
            }),
          },
        }),
        actor.participantUid,
        at));
    }
    requireFoundationWorkItemResponseFrameCapacity(ctx.boardEventMaxFrameBytes, workItem);
    updateWorkItemProjectionInsideTransaction(ctx.database, workItem);
    boardEnvelopes.push(appendBoardEventInsideTransaction(ctx.database, ctx.boardEventMaxFrameBytes,
      workItem.spaceUid,
      create(BoardEventSchema, {
        event: {
          case: "workItemUpdated",
          value: create(WorkItemUpdatedSchema, {
            workItem,
            actor: eventActor,
          }),
        },
      }),
      actor.participantUid,
      at));
    const response = input.action === "pause"
      ? create(PauseWorkItemResponseSchema, { workItem })
      : input.action === "resume"
      ? create(ResumeWorkItemResponseSchema, { workItem })
      : create(CancelWorkItemResponseSchema, { workItem });
    const responseBytes = input.action === "pause"
      ? canonicalProtoBytes(PauseWorkItemResponseSchema, response)
      : input.action === "resume"
      ? canonicalProtoBytes(ResumeWorkItemResponseSchema, response)
      : canonicalProtoBytes(CancelWorkItemResponseSchema, response);
    insertIdempotencyResult(ctx.database, idempotency, resultType, responseBytes);
    return {
      response,
      ...(workAttempt === undefined ? {} : { workAttempt }),
      replayed: false as const,
      boardEnvelopes,
    };
  });
  try {
    const result = transaction.immediate();
    const workItem = requireMessage(
      result.response.workItem,
      "WorkItem control response.work_item");
    ctx.publishBoardCommit(workItem.spaceUid, result.boardEnvelopes);
    return result;
  } catch (error) {
    throw normalizeSQLiteError(error);
  }
}
