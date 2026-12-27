import { create, toJsonString } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  CancelWorkItemRequestSchema,
  CancelWorkItemResponseSchema,
  ContentPartSchema,
  CreateWorkItemRequestSchema,
  CreateWorkItemResponseSchema,
  CronScheduleSpecSchema,
  GetWorkItemRequestSchema,
  GetWorkItemResponseSchema,
  ListWorkSnapshotRequestSchema,
  ListWorkSnapshotResponseSchema,
  StartWorkItemRequestSchema,
  StartWorkItemResponseSchema,
  TextPartSchema,
  WorkAttemptState,
  WorkAttemptTrigger,
  WorkItemDraftSchema,
  WorkItemState,
  WorkMode,
  WorkSkipReason,
  type WorkAttempt,
  type WorkItem,
  type WorkSnapshotRow,
} from "@spaceskit/protocol";

import { ConversationConnection } from "./conversation-client.ts";
import type {
  ConversationCommand,
  WorkModeOption,
  WorkStatusOption,
} from "./conversation-command-types.ts";
import { idempotencyKey, protoJson } from "./conversation-command-helpers.ts";

export async function createWorkItem(
  connection: ConversationConnection,
  command: Extract<ConversationCommand, { case: "workCreate" }>,
  output: (line: string) => void,
): Promise<void> {
  const response = await connection.request(
    "spaces.v1.WorkService.CreateWorkItem",
    CreateWorkItemRequestSchema,
    create(CreateWorkItemRequestSchema, {
      idempotencyKey: idempotencyKey("work"),
      workItem: create(WorkItemDraftSchema, {
        spaceUid: command.spaceUid,
        threadUid: command.threadUid,
        title: command.title,
        promptParts: [create(ContentPartSchema, {
          part: { case: "text", value: create(TextPartSchema, { text: command.prompt }) },
        })],
        targetParticipantUids: [...command.targetParticipantUids],
        mode: workMode(command.mode),
        ...(command.autonomySessionUid === undefined
          ? {}
          : { autonomySessionUid: command.autonomySessionUid }),
        ...(command.scheduleExpression === undefined ? {} : {
          schedule: create(CronScheduleSpecSchema, {
            expression: command.scheduleExpression,
            timeZoneRef: command.timeZoneRef!,
            missedRunGraceMs: command.missedRunGraceMs!,
          }),
        }),
      }),
    }),
    CreateWorkItemResponseSchema,
  );
  if (command.json) output(protoJson(CreateWorkItemResponseSchema, response));
  else if (response.workItem !== undefined) printWorkItem(response.workItem, undefined, output);
}

export async function listWork(
  connection: ConversationConnection,
  command: Extract<ConversationCommand, { case: "workList" }>,
  output: (line: string) => void,
): Promise<void> {
  const rows: WorkSnapshotRow[] = [];
  let cursor: string | undefined;
  let asOfSeq: bigint | undefined;
  do {
    const response = await connection.request(
      "spaces.v1.WorkService.ListWorkSnapshot",
      ListWorkSnapshotRequestSchema,
      create(ListWorkSnapshotRequestSchema, {
        spaceUid: command.spaceUid,
        ...(cursor === undefined ? {} : { cursor }),
      }),
      ListWorkSnapshotResponseSchema,
    );
    if (asOfSeq !== undefined && response.asOfSeq !== asOfSeq) {
      throw new Error(`Work snapshot boundary changed from ${asOfSeq} to ${response.asOfSeq}`);
    }
    asOfSeq = response.asOfSeq;
    rows.push(...response.rows);
    cursor = response.nextCursor;
  } while (cursor !== undefined);

  const acceptedItemUids = new Set(rows.flatMap((row) => {
    if (row.row.case !== "workItem") return [];
    const item = row.row.value;
    if (
      command.statuses.length > 0 &&
      !command.statuses.some((status) => status === workItemState(item.state))
    ) return [];
    return [item.workItemUid];
  }));
  const filteredRows = rows.filter((row) =>
    row.row.case === "workItem"
      ? acceptedItemUids.has(row.row.value.workItemUid)
      : row.row.case === "workAttempt" && acceptedItemUids.has(row.row.value.workItemUid)
  );
  const result = create(ListWorkSnapshotResponseSchema, {
    rows: filteredRows,
    asOfSeq: asOfSeq ?? 0n,
  });
  if (command.json) {
    output(protoJson(ListWorkSnapshotResponseSchema, result));
    return;
  }
  const attempts = new Map(filteredRows.flatMap((row) =>
    row.row.case === "workAttempt"
      ? [[row.row.value.workAttemptUid, row.row.value] as const]
      : []
  ));
  for (const row of filteredRows) {
    if (row.row.case !== "workItem") continue;
    const lastAttempt = row.row.value.lastAttemptUid === undefined
      ? undefined
      : attempts.get(row.row.value.lastAttemptUid);
    printWorkItem(row.row.value, lastAttempt, output);
  }
}

export async function showWorkItem(
  connection: ConversationConnection,
  command: Extract<ConversationCommand, { case: "workShow" }>,
  output: (line: string) => void,
): Promise<void> {
  const response = await connection.request(
    "spaces.v1.WorkService.GetWorkItem",
    GetWorkItemRequestSchema,
    create(GetWorkItemRequestSchema, { workItemUid: command.workItemUid }),
    GetWorkItemResponseSchema,
  );
  if (command.json) output(protoJson(GetWorkItemResponseSchema, response));
  else if (response.workItem !== undefined) printWorkItem(response.workItem, undefined, output);
}

export async function startWorkItem(
  connection: ConversationConnection,
  command: Extract<ConversationCommand, { case: "workStart" }>,
  output: (line: string) => void,
): Promise<void> {
  const response = await connection.request(
    "spaces.v1.WorkService.StartWorkItem",
    StartWorkItemRequestSchema,
    create(StartWorkItemRequestSchema, {
      workItemUid: command.workItemUid,
      idempotencyKey: `spaces-cli-work-start/${command.workItemUid}/${command.expectedRevisionCount}`,
      expectedRevisionCount: command.expectedRevisionCount,
    }),
    StartWorkItemResponseSchema,
  );
  if (command.json) output(protoJson(StartWorkItemResponseSchema, response));
  else if (response.workAttempt !== undefined) printWorkAttempt(response.workAttempt, output);
}

export async function cancelWorkItem(
  connection: ConversationConnection,
  command: Extract<ConversationCommand, { case: "workCancel" }>,
  output: (line: string) => void,
): Promise<void> {
  const response = await connection.request(
    "spaces.v1.WorkService.CancelWorkItem",
    CancelWorkItemRequestSchema,
    create(CancelWorkItemRequestSchema, {
      workItemUid: command.workItemUid,
      idempotencyKey: idempotencyKey("work-cancel"),
      expectedRevisionCount: command.expectedRevisionCount,
    }),
    CancelWorkItemResponseSchema,
  );
  if (command.json) output(protoJson(CancelWorkItemResponseSchema, response));
  else if (response.workItem !== undefined) printWorkItem(response.workItem, undefined, output);
}

function printWorkItem(
  item: WorkItem,
  lastAttempt: WorkAttempt | undefined,
  output: (line: string) => void,
): void {
  output(formatWorkItem(item, lastAttempt));
}

export function formatWorkItem(
  item: WorkItem,
  lastAttempt: WorkAttempt | undefined,
): string {
  const schedule = item.schedule;
  const nextRun = schedule?.nextRunAt === undefined
    ? "none"
    : timestampText(schedule.nextRunAt);
  const attempt = lastAttempt === undefined
    ? "none"
    : `${workAttemptState(lastAttempt.state)}/${workAttemptTrigger(lastAttempt.trigger)}` +
      (lastAttempt.skipReason === undefined ? "" : `/${workSkipReason(lastAttempt.skipReason)}`);
  return `${item.workItemUid}\t${item.title}\t${workItemState(item.state)}\t${workModeName(item.mode)}` +
    `\trev ${item.revisionCount}\tnext ${nextRun}\tlast ${attempt}`;
}

function printWorkAttempt(attempt: WorkAttempt, output: (line: string) => void): void {
  output(
    `${attempt.workAttemptUid}\t${workAttemptState(attempt.state)}` +
    `\t${workAttemptTrigger(attempt.trigger)}\tdispatch ${attempt.dispatchUid ?? "none"}`,
  );
}


function workMode(mode: WorkModeOption): WorkMode {
  switch (mode) {
    case "manual": return WorkMode.MANUAL;
    case "supervised": return WorkMode.SUPERVISED;
    case "autonomous": return WorkMode.AUTONOMOUS;
  }
}

function workModeName(mode: WorkMode): string {
  switch (mode) {
    case WorkMode.MANUAL: return "manual";
    case WorkMode.SUPERVISED: return "supervised";
    case WorkMode.AUTONOMOUS: return "autonomous";
    default: return "unspecified";
  }
}

function workItemState(state: WorkItemState): WorkStatusOption | "unspecified" {
  switch (state) {
    case WorkItemState.ACTIVE: return "active";
    case WorkItemState.PAUSED: return "paused";
    case WorkItemState.RUNNING: return "running";
    case WorkItemState.BLOCKED: return "blocked";
    case WorkItemState.COMPLETED: return "completed";
    case WorkItemState.CANCELLED: return "cancelled";
    default: return "unspecified";
  }
}

function workAttemptState(state: WorkAttemptState): string {
  switch (state) {
    case WorkAttemptState.PENDING: return "pending";
    case WorkAttemptState.PRECHECKING: return "prechecking";
    case WorkAttemptState.DISPATCHED: return "dispatched";
    case WorkAttemptState.BLOCKED: return "blocked";
    case WorkAttemptState.VERIFYING: return "verifying";
    case WorkAttemptState.SUCCEEDED: return "succeeded";
    case WorkAttemptState.FAILED: return "failed";
    case WorkAttemptState.SKIPPED: return "skipped";
    case WorkAttemptState.CANCELLED: return "cancelled";
    default: return "unspecified";
  }
}

function workAttemptTrigger(trigger: WorkAttemptTrigger): string {
  switch (trigger) {
    case WorkAttemptTrigger.MANUAL: return "manual";
    case WorkAttemptTrigger.SCHEDULED: return "scheduled";
    case WorkAttemptTrigger.MISSED_WITHIN_GRACE: return "missed-within-grace";
    default: return "unspecified";
  }
}

function workSkipReason(reason: WorkSkipReason): string {
  switch (reason) {
    case WorkSkipReason.PRECHECK_NONZERO: return "precheck-nonzero";
    case WorkSkipReason.PRECHECK_TIMEOUT: return "precheck-timeout";
    case WorkSkipReason.MISSED_GRACE: return "missed-grace";
    case WorkSkipReason.OVERLAP_ACTIVE: return "overlap-active";
    case WorkSkipReason.AUTONOMY_INACTIVE: return "autonomy-inactive";
    case WorkSkipReason.POLICY_DENIED: return "policy-denied";
    case WorkSkipReason.WORKER_UNAVAILABLE: return "worker-unavailable";
    default: return "unspecified";
  }
}

function timestampText(
  value: NonNullable<NonNullable<WorkItem["schedule"]>["nextRunAt"]>,
): string {
  return JSON.parse(toJsonString(TimestampSchema, value)) as string;
}
