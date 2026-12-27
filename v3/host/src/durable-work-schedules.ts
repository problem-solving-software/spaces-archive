import { clone, create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import type { Database } from "bun:sqlite";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  BoardEventSchema,
  ScheduleSchema,
  ScheduleState,
  ScheduleUpdatedSchema,
  WorkAttemptCreatedSchema,
  WorkAttemptSchema,
  WorkAttemptState,
  WorkAttemptTrigger,
  WorkEventActorSchema,
  WorkItemSchema,
  WorkItemState,
  WorkItemUpdatedSchema,
  WorkSkipReason,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import type {
  Schedule,
  WorkAttempt,
  WorkItem,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import { appendBoardEventInsideTransaction } from "./durable-space-ledger-board.ts";
import {
  decodeStoredCanonical,
  requireMessage,
  requireTypedUID,
  timestamp,
  timestampDate,
  timestampScalar,
} from "./durable-space-ledger-support.ts";
import {
  insertWorkAttemptProjectionInsideTransaction,
  readWorkItemProjection,
  updateWorkItemProjectionInsideTransaction,
  updateWorkScheduleProjectionInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import type {
  DurableScheduledWorkEligibility,
  DurableScheduledWorkEvaluationResult,
  SQLiteBlob,
} from "./durable-space-ledger.ts";
import {
  classifyLatestDueWorkOccurrence,
  nextWorkScheduleOccurrence,
  workCronOccurrences,
} from "./work-schedule.ts";

export interface DurableWorkScheduleContext {
  readonly database: Database;
  readonly boardEventMaxFrameBytes: number | undefined;
  readonly publishBoardCommit: (
    spaceUid: string,
    envelopes: readonly EventEnvelope[],
  ) => void;
}

export function evaluateDueWorkSchedules(
  ctx: DurableWorkScheduleContext,
  now: Date,
  allocateWorkAttemptUid: () => string,
  eligibility: (
    workItem: WorkItem,
    schedule: Schedule,
  ) => DurableScheduledWorkEligibility,
): DurableScheduledWorkEvaluationResult {
  timestampScalar(timestamp(now), "Work schedule evaluation time");
  const rows = ctx.database.query(
    `SELECT schedule_uid
     FROM work_schedules
     WHERE state = ? AND next_run_seconds IS NOT NULL AND (
       next_run_seconds < ? OR
       (next_run_seconds = ? AND next_run_nanos <= ?)
     )
     ORDER BY next_run_seconds, next_run_nanos, schedule_uid`,
  ).all(
    ScheduleState.ACTIVE,
    Math.floor(now.getTime() / 1_000),
    Math.floor(now.getTime() / 1_000),
    (now.getTime() % 1_000) * 1_000_000,
  ) as Array<{ schedule_uid: string }>;
  const attempts: WorkAttempt[] = [];
  const dispatchableAttemptUids: string[] = [];
  const published: EventEnvelope[] = [];
  for (const row of rows) {
    const transaction = ctx.database.transaction(() => {
      const stored = ctx.database.query(
        `SELECT space_uid, message FROM work_schedules
         WHERE schedule_uid = ?`,
      ).get(row.schedule_uid) as {
        space_uid: string;
        message: SQLiteBlob;
      } | null;
      if (stored === null) return undefined;
      const schedule = decodeStoredCanonical(
        ScheduleSchema,
        stored.message,
        "stored due Work Schedule is invalid",
      );
      if (
        schedule.state !== ScheduleState.ACTIVE ||
        schedule.nextRunAt === undefined ||
        timestampDate(schedule.nextRunAt, "Schedule.next_run_at").getTime() >
          now.getTime()
      ) return undefined;
      const workItem = readWorkItemProjection(ctx.database, schedule.workItemUid);
      const spec = requireMessage(schedule.spec, "Schedule.spec");
      const firstDue = timestampDate(schedule.nextRunAt, "Schedule.next_run_at");
      const after = schedule.lastEvaluatedAt === undefined
        ? new Date(firstDue.getTime() - 60_000)
        : timestampDate(schedule.lastEvaluatedAt, "Schedule.last_evaluated_at");
      const due = workCronOccurrences(
        spec.expression,
        spec.timeZoneRef,
        after,
        576_001,
        now,
      );
      const decision = classifyLatestDueWorkOccurrence(
        due,
        now,
        spec.missedRunGraceMs,
      );
      if (decision.kind === "none") return undefined;
      const scheduledAt = timestamp(decision.scheduledAt);
      const alreadyClaimed = ctx.database.query(
        `SELECT 1 FROM work_schedule_occurrence_claims
         WHERE schedule_uid = ? AND scheduled_seconds = ?
           AND scheduled_nanos = ?`,
      ).get(
        schedule.scheduleUid,
        Number(scheduledAt.seconds),
        scheduledAt.nanos,
      );
      if (alreadyClaimed !== null) return undefined;
      const workAttemptUid = allocateWorkAttemptUid();
      requireTypedUID(workAttemptUid, "run", "work_attempt_uid");
      const activeAttempt = ctx.database.query(
        `SELECT 1 FROM work_attempts
         WHERE work_item_uid = ? AND state IN (1, 2, 3, 4, 5)
         LIMIT 1`,
      ).get(workItem.workItemUid) !== null;
      const eligibilityDecision = decision.kind === "skip"
        ? undefined
        : activeAttempt
        ? "overlap"
        : eligibility(
          clone(WorkItemSchema, workItem),
          clone(ScheduleSchema, schedule),
        );
      const skipReason = decision.kind === "skip"
        ? WorkSkipReason.MISSED_GRACE
        : eligibilityDecision === "overlap"
        ? WorkSkipReason.OVERLAP_ACTIVE
        : eligibilityDecision === "autonomy_inactive"
        ? WorkSkipReason.AUTONOMY_INACTIVE
        : eligibilityDecision === "policy_denied"
        ? WorkSkipReason.POLICY_DENIED
        : eligibilityDecision === "worker_unavailable"
        ? WorkSkipReason.WORKER_UNAVAILABLE
        : undefined;
      const changedAt = timestamp(now);
      const attempt = create(WorkAttemptSchema, {
        workAttemptUid,
        workItemUid: workItem.workItemUid,
        spaceUid: workItem.spaceUid,
        trigger: decision.scheduledAt.getTime() === now.getTime()
          ? WorkAttemptTrigger.SCHEDULED
          : WorkAttemptTrigger.MISSED_WITHIN_GRACE,
        state: skipReason === undefined
          ? WorkAttemptState.PENDING
          : WorkAttemptState.SKIPPED,
        scheduledAt,
        scheduleUid: schedule.scheduleUid,
        autonomySessionUid: workItem.autonomySessionUid,
        skipReason,
        createdAt: changedAt,
        updatedAt: clone(TimestampSchema, changedAt),
        ...(skipReason === undefined
          ? {}
          : { terminalAt: clone(TimestampSchema, changedAt) }),
        priorAutonomySessionUids: workItem.priorAutonomySessionUids,
      });
      insertWorkAttemptProjectionInsideTransaction(ctx.database, attempt);
      ctx.database.query(
        `INSERT INTO work_schedule_occurrence_claims(
           schedule_uid, scheduled_seconds, scheduled_nanos,
           work_attempt_uid, claimed_at
         ) VALUES (?, ?, ?, ?, ?)`,
      ).run(
        schedule.scheduleUid,
        Number(scheduledAt.seconds),
        scheduledAt.nanos,
        attempt.workAttemptUid,
        canonicalProtoBytes(TimestampSchema, changedAt),
      );
      schedule.lastEvaluatedAt = clone(TimestampSchema, changedAt);
      const next = nextWorkScheduleOccurrence(
        spec.expression,
        spec.timeZoneRef,
        now,
      );
      if (next === undefined) {
        throw new DurableLedgerInvariantError(
          "Work Schedule has no next occurrence within 400 days",
        );
      }
      schedule.nextRunAt = timestamp(next);
      schedule.updatedAt = clone(TimestampSchema, changedAt);
      updateWorkScheduleProjectionInsideTransaction(ctx.database, schedule);
      workItem.schedule = clone(ScheduleSchema, schedule);
      if (skipReason === undefined) {
        workItem.state = WorkItemState.RUNNING;
        workItem.lastAttemptUid = attempt.workAttemptUid;
      } else if (!activeAttempt) {
        workItem.lastAttemptUid = attempt.workAttemptUid;
      }
      workItem.updatedAt = clone(TimestampSchema, changedAt);
      workItem.revisionCount += 1n;
      updateWorkItemProjectionInsideTransaction(ctx.database, workItem);
      const actor = create(WorkEventActorSchema, { hostSystem: true });
      const envelopes = [
        appendBoardEventInsideTransaction(
          ctx.database,
          ctx.boardEventMaxFrameBytes,
          workItem.spaceUid,
          create(BoardEventSchema, {
            event: {
              case: "scheduleUpdated",
              value: create(ScheduleUpdatedSchema, { schedule, actor }),
            },
          }),
          undefined,
          now,
        ),
        appendBoardEventInsideTransaction(
          ctx.database,
          ctx.boardEventMaxFrameBytes,
          workItem.spaceUid,
          create(BoardEventSchema, {
            event: {
              case: "workAttemptCreated",
              value: create(WorkAttemptCreatedSchema, {
                workAttempt: attempt,
                actor,
              }),
            },
          }),
          undefined,
          now,
        ),
        appendBoardEventInsideTransaction(
          ctx.database,
          ctx.boardEventMaxFrameBytes,
          workItem.spaceUid,
          create(BoardEventSchema, {
            event: {
              case: "workItemUpdated",
              value: create(WorkItemUpdatedSchema, { workItem, actor }),
            },
          }),
          undefined,
          now,
        ),
      ];
      return { attempt, envelopes, dispatchable: skipReason === undefined };
    });
    const result = transaction.immediate();
    if (result === undefined) continue;
    attempts.push(result.attempt);
    if (result.dispatchable) {
      dispatchableAttemptUids.push(result.attempt.workAttemptUid);
    }
    published.push(...result.envelopes);
    ctx.publishBoardCommit(result.attempt.spaceUid, result.envelopes);
  }
  return {
    attempts,
    dispatchableAttemptUids,
    boardEnvelopes: published,
  };
}
