/**
 * Support functions extracted from durable-space-ledger.ts (Task 1).
 *
 * Pure move: these were already free functions outside the repository class.
 * No behaviour change. Immutable split provenance: 60a32ef.
 */

import {
  Database,
} from "bun:sqlite";
import {
  clone,
  equals,
} from "@bufbuild/protobuf";

import {
  ContentPartSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  HarnessFailureDetailSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  CompleteExecutionLeaseRequest,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";

import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";

import type {
  WorkAttempt,
  WorkItem,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  ScheduleSchema,
  ScheduleState,
  WorkAttemptSchema,
  WorkAttemptState,
  WorkAttemptTrigger,
  WorkCancelReason,
  WorkItemSchema,
  WorkItemState,
  WorkMode,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import type {
  CreateWorkItemRequest,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";

import {
  validateWorkSchedule,
} from "./work-schedule.ts";

import {
  DurableLedgerInvariantError,
  MAXIMUM_WORKER_BODY_BYTES,
  MAXIMUM_WORK_PAGE_SIZE,
  WorkStorageLimits,
} from "./durable-space-ledger.ts";
import {
  compareTimestamps,
  decodeStoredCanonical,
  requireTypedUID,
  requireUID,
  timestampScalar,
} from "./durable-ledger-support-misc.ts";

export function validateExecutionLeaseWorkerGenerationSealSchema(
  database: Database,
): void {
  const schemaSql = (type: "table" | "trigger", name: string) =>
    (database.query(
      "SELECT sql FROM sqlite_schema WHERE type = ? AND name = ?",
    ).get(type, name) as { sql: string } | null)?.sql
      .replace(/\s+/g, " ")
      .toLowerCase();
  const generationTableSql = schemaSql(
    "table",
    "execution_lease_worker_generations",
  );
  if (
    generationTableSql === undefined ||
    !generationTableSql.includes("installed_codex_seal blob") ||
    !generationTableSql.includes("length(installed_codex_seal) = 60") ||
    !generationTableSql.includes("installed_codex_seal_sha256 blob") ||
    !generationTableSql.includes(
      "(installed_codex_seal is null) = (installed_codex_seal_sha256 is null)",
    ) ||
    !generationTableSql.includes(
      "length(installed_codex_seal_sha256) = 32",
    )
  ) {
    throw new DurableLedgerInvariantError(
      "schema v80 Worker generation Codex seal columns are invalid",
    );
  }
  const immutableTriggerSql = schemaSql(
    "trigger",
    "execution_lease_worker_generation_codex_seal_immutable",
  );
  const deleteTriggerSql = schemaSql(
    "trigger",
    "execution_lease_worker_generation_codex_seal_delete",
  );
  if (
    immutableTriggerSql === undefined ||
    !immutableTriggerSql.includes(
      "before update of installed_codex_seal, installed_codex_seal_sha256 on execution_lease_worker_generations",
    ) ||
    !immutableTriggerSql.includes(
      "raise(abort, 'worker generation codex seal is immutable')",
    ) ||
    deleteTriggerSql === undefined ||
    !deleteTriggerSql.includes(
      "before delete on execution_lease_worker_generations when old.installed_codex_seal is not null",
    ) ||
    !deleteTriggerSql.includes(
      "raise(abort, 'worker generation codex seal is immutable')",
    )
  ) {
    throw new DurableLedgerInvariantError(
      "schema v80 Worker generation Codex seal trigger is invalid",
    );
  }
}

export function validateOrdinaryWorkerFailureCompletion(
  request: CompleteExecutionLeaseRequest,
): void {
  const completion = request.agentTurn;
  if (
    completion === undefined ||
    completion.terminalStatus !== TurnStatus.FAILED
  ) {
    return;
  }
  const error = completion.error;
  if (error === undefined || error.retryAfter !== undefined ||
    error.details.length !== 1 || request.finalLeaseCumulativeUsage === undefined) {
    throw new DurableLedgerInvariantError(
      "ordinary Worker failure completion lacks one structured harness detail",
    );
  }
  const any = error.details[0]!;
  if (any.typeUrl !== "type.googleapis.com/spaces.v1.HarnessFailureDetail") {
    throw new DurableLedgerInvariantError("ordinary Worker failure detail type is invalid");
  }
  const detail = decodeStoredCanonical(
    HarnessFailureDetailSchema,
    any.value,
    "ordinary Worker failure detail is not canonical",
  );
  const mappings = {
    harness_not_installed: [ErrorCode.CAPABILITY_UNAVAILABLE, "Codex is unavailable", false],
    harness_capability_missing: [
      ErrorCode.CAPABILITY_UNAVAILABLE,
      "Codex capability is unavailable",
      false,
    ],
    provider_process_spawn_failed: [
      ErrorCode.UNAVAILABLE,
      "Execution harness process could not start",
      true,
    ],
    provider_process_exited: [
      ErrorCode.UNAVAILABLE,
      "Execution harness process exited",
      true,
    ],
    provider_unresponsive: [
      ErrorCode.DEADLINE_EXCEEDED,
      "Execution harness did not respond in time",
      true,
    ],
    provider_protocol_violation: [
      ErrorCode.FAILED_PRECONDITION,
      "Execution harness violated its protocol",
      false,
    ],
    harness_compatibility_mismatch: [
      ErrorCode.UNSUPPORTED_VERSION,
      "Codex version is unsupported",
      false,
    ],
    server_request_declined: [
      ErrorCode.CAPABILITY_UNAVAILABLE,
      "Execution harness request was declined",
      false,
    ],
    wall_deadline_exceeded: [
      ErrorCode.DEADLINE_EXCEEDED,
      "Execution wall deadline was exceeded",
      false,
    ],
    execution_cancelled: [ErrorCode.CANCELLED, "Execution was cancelled", false],
    output_limit_exceeded: [
      ErrorCode.RESOURCE_EXHAUSTED,
      "Execution output limit was exceeded",
      false,
    ],
    context_limit_exceeded: [
      ErrorCode.RESOURCE_EXHAUSTED,
      "Execution context limit was exceeded",
      false,
    ],
    token_limit_exceeded: [
      ErrorCode.RESOURCE_EXHAUSTED,
      "Execution token limit was reached",
      false,
    ],
    cleanup_failed: [ErrorCode.INTERNAL, "Execution harness cleanup failed", false],
    provider_session_not_found: [
      ErrorCode.NOT_FOUND,
      "Provider session was not found",
      false,
    ],
    provider_session_resume_rejected: [
      ErrorCode.FAILED_PRECONDITION,
      "Provider session could not be resumed",
      false,
    ],
  } as const;
  const mapping = mappings[detail.failureReasonRef as keyof typeof mappings];
  const expectedResourceLimit = detail.failureReasonRef === "output_limit_exceeded"
    ? "maximum_output_bytes"
    : detail.failureReasonRef === "context_limit_exceeded"
    ? "maximum_context_bytes"
    : detail.failureReasonRef === "token_limit_exceeded"
    ? "maximum_token_count"
    : undefined;
  const validPhase = (() => {
    switch (detail.failureReasonRef) {
      case "harness_not_installed":
      case "harness_capability_missing":
        return detail.executionPhaseRef === "discovery";
      case "provider_process_spawn_failed":
        return detail.executionPhaseRef === "spawn";
      case "harness_compatibility_mismatch":
        return detail.executionPhaseRef === "discovery" ||
          detail.executionPhaseRef === "initialize";
      case "server_request_declined":
      case "token_limit_exceeded":
        return detail.executionPhaseRef === "turn";
      case "context_limit_exceeded":
      case "provider_session_not_found":
      case "provider_session_resume_rejected":
        return detail.executionPhaseRef === "session";
      case "cleanup_failed":
        return detail.executionPhaseRef === "cleanup";
      case "wall_deadline_exceeded":
      case "execution_cancelled":
        return false; // Host-owned interruption completion, never ordinary Worker completion.
      default:
        return detail.executionPhaseRef === "initialize" ||
          detail.executionPhaseRef === "session" ||
          detail.executionPhaseRef === "turn" ||
          detail.executionPhaseRef === "completion";
    }
  })();
  if (
    mapping === undefined || error.code !== mapping[0] ||
    error.message !== mapping[1] || error.retryable !== mapping[2] ||
    detail.harnessRef.length === 0 || detail.agentSessionUid.length === 0 ||
    !validPhase || detail.resourceLimitRef !== expectedResourceLimit ||
    (detail.childExitCode !== undefined &&
      (detail.failureReasonRef !== "provider_process_exited" ||
        detail.childExitCode === 0)) ||
    detail.interruptionReasonRef !== undefined
  ) {
    throw new DurableLedgerInvariantError("ordinary Worker failure mapping is invalid");
  }
}

export function validateWorkItemDraft(
  draft: NonNullable<CreateWorkItemRequest["workItem"]>,
  limits: WorkStorageLimits,
  at: Date,
): void {
  requireTypedUID(draft.spaceUid, "spc", "WorkItem.space_uid");
  requireTypedUID(draft.threadUid, "thr", "WorkItem.thread_uid");
  if (draft.title.trim().length === 0) {
    throw new DurableLedgerInvariantError("WorkItem.title must not be empty");
  }
  if (
    draft.promptParts.length === 0 ||
    draft.promptParts.some((part) => part.part.case === undefined)
  ) {
    throw new DurableLedgerInvariantError(
      "WorkItem.prompt_parts must contain typed content",
    );
  }
  if (
    draft.targetParticipantUids.length === 0 ||
    new Set(draft.targetParticipantUids).size !==
      draft.targetParticipantUids.length
  ) {
    throw new DurableLedgerInvariantError(
      "WorkItem targets must be nonempty and duplicate-free",
    );
  }
  for (const targetParticipantUid of draft.targetParticipantUids) {
    requireTypedUID(
      targetParticipantUid,
      "prt",
      "WorkItem.target_participant_uid",
    );
  }
  if (
    draft.mode !== WorkMode.MANUAL &&
    draft.mode !== WorkMode.SUPERVISED &&
    draft.mode !== WorkMode.AUTONOMOUS
  ) {
    throw new DurableLedgerInvariantError(
      "WorkItem.mode is invalid",
    );
  }
  if (draft.mode === WorkMode.MANUAL && draft.schedule !== undefined) {
    throw new DurableLedgerInvariantError(
      "manual WorkItem cannot own a Schedule",
    );
  }
  if (
    (draft.mode === WorkMode.AUTONOMOUS || draft.schedule !== undefined) &&
    draft.autonomySessionUid === undefined
  ) {
    throw new DurableLedgerInvariantError(
      "autonomous or scheduled WorkItem requires an AutonomySession",
    );
  }
  if (draft.autonomySessionUid !== undefined) {
    requireTypedUID(
      draft.autonomySessionUid,
      "aut",
      "WorkItem.autonomy_session_uid",
    );
  }
  if (draft.budgetUid !== undefined) {
    requireTypedUID(draft.budgetUid, "bgt", "WorkItem.budget_uid");
  }
  if (draft.originTurnUid !== undefined) {
    requireTypedUID(draft.originTurnUid, "trn", "WorkItem.origin_turn_uid");
  }
  if (draft.originDispatchUid !== undefined) {
    requireTypedUID(
      draft.originDispatchUid,
      "dsp",
      "WorkItem.origin_dispatch_uid",
    );
  }
  if (draft.schedule !== undefined) {
    validateWorkSchedule(
      draft.schedule,
      at,
      limits.maxMissedRunGraceMilliseconds,
    );
  }
  const commands = [
    ...(draft.precheck === undefined ? [] : [draft.precheck]),
    ...(draft.verification?.commands ?? []),
  ];
  if (
    draft.verification !== undefined &&
    (
      draft.verification.commands.length === 0 ||
      draft.verification.commands.length > limits.maxVerificationCommands
    )
  ) {
    throw new DurableLedgerInvariantError(
      "WorkItem verification command count is invalid",
    );
  }
  for (const command of commands) {
    if (
      command.command.length === 0 ||
      command.command.includes("\0") ||
      command.workingDirectoryPath === undefined ||
      !command.workingDirectoryPath.startsWith("/") ||
      command.timeoutMs < 1n ||
      command.timeoutMs > BigInt(limits.maxCommandTimeoutMilliseconds)
    ) {
      throw new DurableLedgerInvariantError("WorkItem command is invalid");
    }
  }
}

export function validateWorkPageLimit(limit: number, maximum: number): void {
  if (
    !Number.isSafeInteger(limit) ||
    limit <= 0 ||
    limit > maximum
  ) {
    throw new DurableLedgerInvariantError("Work page limit is invalid");
  }
}

export function validateStoredFoundationWorkItem(
  item: WorkItem,
): void {
  requireTypedUID(item.workItemUid, "wrk", "WorkItem.work_item_uid");
  requireTypedUID(item.spaceUid, "spc", "WorkItem.space_uid");
  requireTypedUID(item.threadUid, "thr", "WorkItem.thread_uid");
  requireUID(item.createdByPrincipalUid, "WorkItem.created_by_principal_uid");
  requireTypedUID(
    item.createdByParticipantUid,
    "prt",
    "WorkItem.created_by_participant_uid",
  );
  if (
    item.title.trim().length === 0 ||
    item.promptParts.length === 0 ||
    item.promptParts.some((part) => part.part.case === undefined) ||
    item.targetParticipantUids.length === 0 ||
    new Set(item.targetParticipantUids).size !==
      item.targetParticipantUids.length ||
    ![WorkMode.MANUAL, WorkMode.SUPERVISED, WorkMode.AUTONOMOUS]
      .includes(item.mode) ||
    (item.mode === WorkMode.MANUAL && item.schedule !== undefined) ||
    (
      (item.mode === WorkMode.AUTONOMOUS || item.schedule !== undefined) &&
      item.autonomySessionUid === undefined
    ) ||
    item.createdAt === undefined ||
    item.updatedAt === undefined
  ) {
    throw new DurableLedgerInvariantError(
      "stored foundation WorkItem shape is invalid",
    );
  }
  for (const targetParticipantUid of item.targetParticipantUids) {
    requireTypedUID(
      targetParticipantUid,
      "prt",
      "WorkItem.target_participant_uid",
    );
  }
  requireTypedUID(
    item.executionPrincipalUid,
    "pri",
    "WorkItem.execution_principal_uid",
  );
  requireTypedUID(
    item.executionParticipantUid,
    "prt",
    "WorkItem.execution_participant_uid",
  );
  if (item.autonomySessionUid !== undefined) {
    requireTypedUID(
      item.autonomySessionUid,
      "aut",
      "WorkItem.autonomy_session_uid",
    );
  } else if (
    item.executionPrincipalUid !== item.createdByPrincipalUid ||
    item.executionParticipantUid !== item.createdByParticipantUid
  ) {
    throw new DurableLedgerInvariantError(
      "nondelegated WorkItem execution identity is invalid",
    );
  }
  if (item.schedule !== undefined) {
    requireTypedUID(
      item.schedule.scheduleUid,
      "job",
      "Schedule.schedule_uid",
    );
    if (
      item.schedule.workItemUid !== item.workItemUid ||
      item.schedule.spec === undefined ||
      item.schedule.createdAt === undefined ||
      item.schedule.updatedAt === undefined ||
      ![
        ScheduleState.ACTIVE,
        ScheduleState.PAUSED,
        ScheduleState.STOPPED,
      ].includes(item.schedule.state)
    ) {
      throw new DurableLedgerInvariantError(
        "stored Work Schedule shape is invalid",
      );
    }
  }
  timestampScalar(item.createdAt, "WorkItem.created_at");
  timestampScalar(item.updatedAt, "WorkItem.updated_at");
  if (
    item.revisionCount < 1n ||
    compareTimestamps(item.updatedAt, item.createdAt) < 0 ||
    (
      item.state !== WorkItemState.ACTIVE &&
      item.state !== WorkItemState.PAUSED &&
      item.state !== WorkItemState.RUNNING &&
      item.state !== WorkItemState.BLOCKED &&
      item.state !== WorkItemState.COMPLETED &&
      item.state !== WorkItemState.CANCELLED
    ) ||
    (
      (
        item.state === WorkItemState.RUNNING ||
        item.state === WorkItemState.BLOCKED
      ) &&
      item.lastAttemptUid === undefined
    ) ||
    (
      item.state === WorkItemState.CANCELLED
        ? item.cancelReason !== WorkCancelReason.USER_REQUESTED ||
          item.terminalAt === undefined ||
          compareTimestamps(item.terminalAt, item.updatedAt) !== 0
        : item.state === WorkItemState.COMPLETED
        ? item.cancelReason !== undefined ||
          item.terminalAt === undefined ||
          compareTimestamps(item.terminalAt, item.updatedAt) !== 0
        : item.cancelReason !== undefined || item.terminalAt !== undefined
    )
  ) {
    throw new DurableLedgerInvariantError(
      "stored foundation WorkItem transition is invalid",
    );
  }
}

export function validateFoundationWorkItemTransition(
  prior: WorkItem,
  next: WorkItem,
):
  | "started"
  | "attemptBlocked"
  | "attemptResumed"
  | "attemptFinished"
  | "attemptCancelled"
  | "attemptSkipped"
  | "verificationStarted"
  | "scheduleAdvanced"
  | "control"
  | "updated" {
  validateStoredFoundationWorkItem(next);
  const transition = prior.state === WorkItemState.ACTIVE &&
      next.state === WorkItemState.RUNNING
    ? "started"
    : prior.state === WorkItemState.RUNNING &&
        next.state === WorkItemState.BLOCKED
    ? "attemptBlocked"
    : prior.state === WorkItemState.BLOCKED &&
        next.state === WorkItemState.RUNNING
    ? "attemptResumed"
    : (
        prior.state === WorkItemState.RUNNING ||
        prior.state === WorkItemState.BLOCKED
      ) &&
        (
          next.state === WorkItemState.ACTIVE ||
          next.state === WorkItemState.COMPLETED
        )
    ? "attemptFinished"
    : prior.state === WorkItemState.RUNNING &&
        next.state === WorkItemState.CANCELLED
    ? "attemptCancelled"
    : (
        (
          prior.state === WorkItemState.ACTIVE &&
          (
            next.state === WorkItemState.PAUSED ||
            next.state === WorkItemState.CANCELLED
          )
        ) ||
        (
          prior.state === WorkItemState.PAUSED &&
          (
            next.state === WorkItemState.ACTIVE ||
            next.state === WorkItemState.CANCELLED
          )
        )
    )
    ? "control"
    : (
        prior.state === WorkItemState.ACTIVE &&
        next.state === WorkItemState.ACTIVE &&
        next.lastAttemptUid !== undefined &&
        next.lastAttemptUid !== prior.lastAttemptUid
      )
    ? "attemptSkipped"
    : (
        prior.state === WorkItemState.RUNNING &&
        next.state === WorkItemState.RUNNING &&
        prior.verification !== undefined &&
        prior.lastAttemptUid === next.lastAttemptUid
      )
    ? "verificationStarted"
    : (
        prior.state === next.state &&
        (prior.state === WorkItemState.RUNNING ||
          prior.state === WorkItemState.BLOCKED) &&
        prior.lastAttemptUid === next.lastAttemptUid
      )
    ? "scheduleAdvanced"
    : (
        prior.state === next.state &&
        (
          next.state === WorkItemState.ACTIVE ||
          next.state === WorkItemState.PAUSED
        )
      )
    ? "updated"
    : undefined;
  if (
    transition === undefined ||
    next.revisionCount !== prior.revisionCount + 1n ||
    compareTimestamps(next.updatedAt!, prior.updatedAt!) < 0
  ) {
    throw new DurableLedgerInvariantError(
      "stored foundation WorkItem transition is invalid",
    );
  }
  const expected = clone(WorkItemSchema, prior);
  expected.state = next.state;
  if (transition === "updated") {
    expected.title = next.title;
    expected.promptParts = next.promptParts.map((part) =>
      clone(ContentPartSchema, part)
    );
    expected.targetParticipantUids = [...next.targetParticipantUids];
    expected.mode = next.mode;
    expected.precheck = next.precheck;
    expected.verification = next.verification;
  }
  if (transition === "started") {
    if (
      next.lastAttemptUid === undefined ||
      next.lastAttemptUid === prior.lastAttemptUid
    ) {
      throw new DurableLedgerInvariantError(
        "WorkItem start attempt backlink is invalid",
      );
    }
    expected.lastAttemptUid = next.lastAttemptUid;
  }
  if (transition === "attemptSkipped") {
    expected.lastAttemptUid = next.lastAttemptUid;
  }
  expected.updatedAt = next.updatedAt;
  expected.revisionCount = next.revisionCount;
  if (
    prior.schedule !== undefined &&
    next.schedule !== undefined &&
    prior.schedule.scheduleUid === next.schedule.scheduleUid
  ) {
    expected.schedule = clone(ScheduleSchema, next.schedule);
  } else if (
    transition === "updated" &&
    prior.schedule === undefined &&
    next.schedule !== undefined
  ) {
    expected.schedule = clone(ScheduleSchema, next.schedule);
  }
  if (next.state === WorkItemState.CANCELLED) {
    expected.cancelReason = next.cancelReason;
    expected.terminalAt = next.terminalAt;
  } else if (next.state === WorkItemState.COMPLETED) {
    expected.terminalAt = next.terminalAt;
  }
  if (!equals(WorkItemSchema, expected, next)) {
    throw new DurableLedgerInvariantError(
      "WorkItem transition changed immutable foundation fields",
    );
  }
  return transition;
}

export function validateStoredFoundationWorkAttempt(
  attempt: WorkAttempt,
): void {
  requireTypedUID(
    attempt.workAttemptUid,
    "run",
    "WorkAttempt.work_attempt_uid",
  );
  requireTypedUID(attempt.workItemUid, "wrk", "WorkAttempt.work_item_uid");
  requireTypedUID(attempt.spaceUid, "spc", "WorkAttempt.space_uid");
  if (
    ![
      WorkAttemptTrigger.MANUAL,
      WorkAttemptTrigger.SCHEDULED,
      WorkAttemptTrigger.MISSED_WITHIN_GRACE,
    ].includes(attempt.trigger) ||
    (
      attempt.trigger === WorkAttemptTrigger.MANUAL
        ? attempt.scheduledAt !== undefined || attempt.scheduleUid !== undefined
        : attempt.scheduledAt === undefined || attempt.scheduleUid === undefined
    ) ||
    attempt.createdAt === undefined ||
    attempt.updatedAt === undefined
  ) {
    throw new DurableLedgerInvariantError(
      "stored foundation WorkAttempt shape is invalid",
    );
  }
  timestampScalar(attempt.createdAt, "WorkAttempt.created_at");
  timestampScalar(attempt.updatedAt, "WorkAttempt.updated_at");
  if (
    (
      attempt.state !== WorkAttemptState.PENDING &&
      attempt.state !== WorkAttemptState.PRECHECKING &&
      attempt.state !== WorkAttemptState.DISPATCHED &&
      attempt.state !== WorkAttemptState.BLOCKED &&
      attempt.state !== WorkAttemptState.VERIFYING &&
      attempt.state !== WorkAttemptState.SUCCEEDED &&
      attempt.state !== WorkAttemptState.FAILED &&
      attempt.state !== WorkAttemptState.SKIPPED &&
      attempt.state !== WorkAttemptState.CANCELLED
    ) ||
    (
      attempt.state === WorkAttemptState.PENDING
        ? attempt.dispatchUid !== undefined ||
          attempt.terminalAt !== undefined ||
          attempt.cancelReason !== undefined ||
          compareTimestamps(attempt.createdAt, attempt.updatedAt) !== 0
        : attempt.state === WorkAttemptState.SKIPPED
        ? attempt.dispatchUid !== undefined ||
          attempt.skipReason === undefined ||
          attempt.terminalAt === undefined ||
          attempt.cancelReason !== undefined ||
          attempt.terminalError !== undefined ||
          compareTimestamps(attempt.terminalAt, attempt.updatedAt) !== 0
        : (
            attempt.state === WorkAttemptState.DISPATCHED ||
            attempt.state === WorkAttemptState.BLOCKED ||
            attempt.state === WorkAttemptState.PRECHECKING ||
            attempt.state === WorkAttemptState.VERIFYING
          )
        ? (
            attempt.state === WorkAttemptState.PRECHECKING
              ? attempt.dispatchUid !== undefined
              : attempt.dispatchUid === undefined
          ) ||
          attempt.terminalAt !== undefined ||
          attempt.cancelReason !== undefined ||
          compareTimestamps(attempt.updatedAt, attempt.createdAt) < 0
        : attempt.terminalAt === undefined ||
          compareTimestamps(attempt.terminalAt, attempt.updatedAt) !== 0 ||
          compareTimestamps(attempt.updatedAt, attempt.createdAt) < 0 ||
          (
            attempt.state === WorkAttemptState.CANCELLED
              ? (
                attempt.dispatchUid === undefined
                  ? attempt.cancelReason !==
                    WorkCancelReason.WORK_ITEM_CANCELLED
                  : attempt.cancelReason !== WorkCancelReason.DISPATCH_CANCELLED &&
                    attempt.cancelReason !== WorkCancelReason.WORK_ITEM_CANCELLED
              )
              : (
                attempt.dispatchUid === undefined &&
                !(
                  attempt.state === WorkAttemptState.FAILED &&
                  attempt.precheckResult !== undefined
                )
              ) ||
                attempt.cancelReason !== undefined
          )
    )
  ) {
    throw new DurableLedgerInvariantError(
      "stored foundation WorkAttempt transition shape is invalid",
    );
  }
  if (attempt.scheduleUid !== undefined) {
    requireTypedUID(attempt.scheduleUid, "job", "WorkAttempt.schedule_uid");
  }
  if (attempt.autonomySessionUid !== undefined) {
    requireTypedUID(
      attempt.autonomySessionUid,
      "aut",
      "WorkAttempt.autonomy_session_uid",
    );
  }
  if (attempt.dispatchUid !== undefined) {
    requireTypedUID(
      attempt.dispatchUid!,
      "dsp",
      "WorkAttempt.dispatch_uid",
    );
  }
}

export function validateFoundationWorkAttemptTransition(
  prior: WorkAttempt,
  next: WorkAttempt,
):
  | "prechecking"
  | "precheckContinued"
  | "dispatched"
  | "blocked"
  | "resumed"
  | "verifying"
  | "verificationProgress"
  | "itemCancelled"
  | "terminal" {
  validateStoredFoundationWorkAttempt(next);
  const expected = clone(WorkAttemptSchema, prior);
  const transition = prior.state === WorkAttemptState.PENDING &&
      next.state === WorkAttemptState.PRECHECKING
    ? "prechecking"
    : prior.state === WorkAttemptState.PRECHECKING &&
        next.state === WorkAttemptState.PENDING
    ? "precheckContinued"
    : prior.state === WorkAttemptState.PENDING &&
      next.state === WorkAttemptState.DISPATCHED
    ? "dispatched"
    : (
        prior.state === WorkAttemptState.PENDING ||
        prior.state === WorkAttemptState.DISPATCHED
      ) &&
        next.state === WorkAttemptState.BLOCKED
    ? "blocked"
    : prior.state === WorkAttemptState.BLOCKED &&
        next.state === WorkAttemptState.DISPATCHED
    ? "resumed"
    : prior.state === WorkAttemptState.DISPATCHED &&
        next.state === WorkAttemptState.VERIFYING
    ? "verifying"
    : prior.state === WorkAttemptState.VERIFYING &&
        next.state === WorkAttemptState.VERIFYING
    ? "verificationProgress"
    : (
        prior.state === WorkAttemptState.PENDING ||
        prior.state === WorkAttemptState.PRECHECKING ||
        prior.state === WorkAttemptState.VERIFYING
      ) &&
        next.state === WorkAttemptState.CANCELLED
    ? "itemCancelled"
    : (
        (
          prior.state === WorkAttemptState.DISPATCHED ||
          prior.state === WorkAttemptState.BLOCKED ||
          prior.state === WorkAttemptState.PRECHECKING ||
          prior.state === WorkAttemptState.VERIFYING
        ) &&
        (
          next.state === WorkAttemptState.SUCCEEDED ||
          next.state === WorkAttemptState.FAILED ||
          next.state === WorkAttemptState.SKIPPED ||
          next.state === WorkAttemptState.CANCELLED
        )
      )
    ? "terminal"
    : undefined;
  if (transition === "prechecking") {
    expected.state = WorkAttemptState.PRECHECKING;
  } else if (transition === "precheckContinued") {
    expected.state = WorkAttemptState.PENDING;
    expected.precheckResult = next.precheckResult;
  } else if (transition === "dispatched") {
    expected.state = WorkAttemptState.DISPATCHED;
    expected.dispatchUid = next.dispatchUid;
  } else if (transition === "blocked") {
    expected.state = WorkAttemptState.BLOCKED;
    if (prior.state === WorkAttemptState.PENDING) {
      expected.dispatchUid = next.dispatchUid;
    }
  } else if (transition === "resumed") {
    expected.state = WorkAttemptState.DISPATCHED;
  } else if (transition === "verifying") {
    expected.state = WorkAttemptState.VERIFYING;
  } else if (transition === "verificationProgress") {
    expected.verificationResult = next.verificationResult;
  } else if (transition === "itemCancelled") {
    expected.state = WorkAttemptState.CANCELLED;
    expected.cancelReason = WorkCancelReason.WORK_ITEM_CANCELLED;
    expected.terminalAt = next.terminalAt;
  } else if (transition === "terminal") {
    expected.state = next.state;
    expected.cancelReason = next.cancelReason;
    expected.terminalAt = next.terminalAt;
    expected.skipReason = next.skipReason;
    expected.terminalError = next.terminalError;
    expected.precheckResult = next.precheckResult;
    expected.verificationResult = next.verificationResult;
  }
  expected.updatedAt = next.updatedAt;
  if (
    transition === undefined ||
    !equals(WorkAttemptSchema, expected, next)
  ) {
    throw new DurableLedgerInvariantError(
      "WorkAttempt transition changed immutable foundation fields",
    );
  }
  return transition;
}

export function validateWorkStorageLimits(
  limits: WorkStorageLimits,
): WorkStorageLimits {
  const values = [
    limits.maxPageSize,
    limits.maxWorkItemsPerSpace,
    limits.maxActiveAttemptsPerSpace,
    limits.maxSchedulesPerSpace,
    limits.maxCommandTimeoutMilliseconds,
    limits.maxVerificationCommands,
    limits.maxCommandResultBytes,
    limits.maxMissedRunGraceMilliseconds,
  ];
  if (
    values.some((value) => !Number.isSafeInteger(value) || value <= 0) ||
    limits.maxPageSize > MAXIMUM_WORK_PAGE_SIZE ||
    limits.maxActiveAttemptsPerSpace > limits.maxWorkItemsPerSpace ||
    limits.maxSchedulesPerSpace > limits.maxWorkItemsPerSpace ||
    limits.maxCommandResultBytes > MAXIMUM_WORKER_BODY_BYTES
  ) {
    throw new DurableLedgerInvariantError(
      "Work storage limits are invalid",
    );
  }
  return Object.freeze({ ...limits });
}
