/**
 * Validator and projection helpers extracted from
 * DurableSpaceLedgerRepository (Task 4c).
 *
 * Each was a #private method whose only dependency was #database, with no reference
 * to any other class member. Converted to module-level functions of
 * (database, ...args) so sibling domain modules can call them; ECMAScript #private
 * members cannot cross module boundaries. Behaviour unchanged.
 */

import {
  Database,
} from "bun:sqlite";
import {
  clone,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";


import {
  AskSchema,
  AskState,
  EvaluateGrantRequestSchema,
  EvaluateGrantResponseSchema,
  GrantDenialSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";


import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import {
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";


import type {
  Schedule,
  WorkAttempt,
  WorkItem,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  ScheduleSchema,
  WorkAttemptSchema,
  WorkAttemptState,
  WorkItemSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";

import {
  type PrincipalAuthorizationHead,
} from "./principal-authorization-feed.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";


import {
  bytesEqual,
  decodeStoredCanonical,
  encodeSequence,
  framedSha256,
  sha256,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import {
  DurableEligibleManualWorkAttemptOutcome,
  DurableIdempotencyKey,
  DurablePrincipalAuthorizationSnapshot,
  SQLiteBlob,
  UTF8_ENCODER,
  ZERO_SEQUENCE,
} from "./durable-space-ledger.ts";

export function replayWorkStartPromptInsideTransaction(
  database: Database,
  idempotency: DurableIdempotencyKey,
  requestBytes: Uint8Array,
): Extract<DurableEligibleManualWorkAttemptOutcome, {
  readonly case: "prompted";
}> | undefined {
  const rows = database.query(
    `SELECT action.request, evaluation.ask_uid,
            evaluation.denial, evaluation.error
     FROM work_start_prompt_actions AS action
     JOIN work_start_prompt_evaluations AS evaluation
       ON evaluation.owner_principal_uid = action.owner_principal_uid
      AND evaluation.method = action.method
      AND evaluation.idempotency_key = action.idempotency_key
     JOIN grant_prompt_asks AS prompt
       ON prompt.ask_uid = evaluation.ask_uid
     WHERE action.owner_principal_uid = ?
       AND action.method = ?
       AND action.idempotency_key = ?
       AND prompt.resolved_space_seq IS NULL
     ORDER BY evaluation.evaluation_index DESC
     LIMIT 2`,
  ).all(
    idempotency.principalUid,
    idempotency.method,
    idempotency.key,
  ) as Array<{
    request: SQLiteBlob;
    ask_uid: string;
    denial: SQLiteBlob;
    error: SQLiteBlob;
  }>;
  if (rows.length === 0) return undefined;
  if (rows.length !== 1) {
    throw new DurableLedgerInvariantError(
      "Work prompt action has multiple pending Asks",
    );
  }
  const row = rows[0]!;
  if (!bytesEqual(row.request, requestBytes)) {
    throw new DurableLedgerInvariantError(
      "WorkAttempt idempotency key conflicts",
    );
  }
  const ask = readRequired(database, "asks", "ask_uid", row.ask_uid, AskSchema);
  if (ask.state !== AskState.PENDING) {
    throw new DurableLedgerInvariantError(
      "pending Work prompt projection is terminal",
    );
  }
  return {
    case: "prompted",
    ask,
    error: decodeStoredCanonical(
      ErrorSchema,
      row.error,
      "stored Work Start prompt Error is invalid",
    ),
    denial: decodeStoredCanonical(
      GrantDenialSchema,
      row.denial,
      "stored Work Start prompt GrantDenial is invalid",
    ),
    replayed: true,
    spaceLedgerEnvelopes: [],
    grantAuditEnvelopes: [],
  };
}

export function recordWorkStartRetryEvaluationEpochInsideTransaction(
  database: Database,
  input: {
  readonly idempotency: DurableIdempotencyKey;
  readonly actionSha256: Uint8Array;
  readonly evaluationIndex: number;
  readonly evaluatedAtBytes: Uint8Array;
  readonly evaluatorRevisionSha256: Uint8Array;
  readonly grantAuditAsOfSeq: Uint8Array;
  readonly grantSetSha256: Uint8Array;
  readonly principalAuthorizationHead: PrincipalAuthorizationHead;
  readonly stages: readonly {
    readonly subjectKind: 1;
    readonly principal: DurablePrincipalAuthorizationSnapshot;
    readonly context: MessageShape<typeof EvaluateGrantRequestSchema>;
    readonly response: MessageShape<typeof EvaluateGrantResponseSchema>;
    readonly onceAuthorizationSha256?: Uint8Array;
  }[] | readonly [{
    readonly subjectKind: 1;
    readonly principal: DurablePrincipalAuthorizationSnapshot;
    readonly context: MessageShape<typeof EvaluateGrantRequestSchema>;
    readonly response: MessageShape<typeof EvaluateGrantResponseSchema>;
    readonly onceAuthorizationSha256?: Uint8Array;
  }, {
    readonly subjectKind: 2;
    readonly principal: DurablePrincipalAuthorizationSnapshot;
    readonly context: MessageShape<typeof EvaluateGrantRequestSchema>;
    readonly response: MessageShape<typeof EvaluateGrantResponseSchema>;
    readonly onceAuthorizationSha256?: Uint8Array;
  }];
}): void {
  for (const [index, stage] of input.stages.entries()) {
    const ordinal = index + 1;
    const contextBytes = canonicalProtoBytes(
      EvaluateGrantRequestSchema,
      stage.context,
    );
    const responseBytes = canonicalProtoBytes(
      EvaluateGrantResponseSchema,
      stage.response,
    );
    const contextSha256 = sha256(contextBytes);
    const responseSha256 = sha256(responseBytes);
    const evaluationSha256 = framedSha256(
      "spaces.v1/work-start-prompt-evaluation/2",
      [
        input.actionSha256,
        encodeSequence(BigInt(input.evaluationIndex)),
        Uint8Array.of(ordinal),
        Uint8Array.of(stage.subjectKind),
        contextSha256,
        responseSha256,
        input.evaluatedAtBytes,
        input.evaluatorRevisionSha256,
        input.grantAuditAsOfSeq,
        input.grantSetSha256,
        UTF8_ENCODER.encode(input.principalAuthorizationHead.hostUid),
        encodeSequence(
          BigInt(input.principalAuthorizationHead.lastSeq),
        ),
        input.principalAuthorizationHead.lastDigestSha256,
        encodeSequence(BigInt(stage.principal.sourceSeq)),
        stage.principal.sourceDigestSha256,
        new Uint8Array(),
        ZERO_SEQUENCE,
        new Uint8Array(),
        new Uint8Array(),
        stage.onceAuthorizationSha256 ?? new Uint8Array(),
      ],
    );
    database.query(
      `INSERT INTO work_start_prompt_evaluations(
         owner_principal_uid, method, idempotency_key,
         evaluation_index, ordinal, subject_kind, ask_uid,
         context, context_sha256, response, response_sha256,
         evaluated_at, evaluator_revision_sha256,
         grant_audit_as_of_seq, grant_set_sha256,
         principal_authorization_host_uid,
         principal_authorization_as_of_seq,
         principal_authorization_as_of_digest,
         subject_principal_source_seq,
         subject_principal_source_digest,
         evaluation_audit_seq, once_authorization_sha256,
         evaluation_sha256,
         denial, denial_sha256, error, error_sha256
       ) VALUES (
         ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
         NULL, ?, ?, NULL, NULL, NULL, NULL
       )`,
    ).run(
      input.idempotency.principalUid,
      input.idempotency.method,
      input.idempotency.key,
      input.evaluationIndex,
      ordinal,
      stage.subjectKind,
      contextBytes,
      contextSha256,
      responseBytes,
      responseSha256,
      input.evaluatedAtBytes,
      input.evaluatorRevisionSha256,
      input.grantAuditAsOfSeq,
      input.grantSetSha256,
      input.principalAuthorizationHead.hostUid,
      input.principalAuthorizationHead.lastSeq,
      input.principalAuthorizationHead.lastDigestSha256,
      stage.principal.sourceSeq,
      stage.principal.sourceDigestSha256,
      stage.onceAuthorizationSha256 ?? null,
      evaluationSha256,
    );
  }
}

export function workItemAtBoardSequence(
  database: Database,
  spaceUid: string,
  workItemUid: string,
  sequence: bigint,
): WorkItem | undefined {
  const rows = database.query(
    `SELECT envelope FROM board_events
     WHERE space_uid = ? AND seq <= ? ORDER BY seq`,
  ).all(spaceUid, encodeSequence(sequence)) as Array<{
    envelope: SQLiteBlob;
  }>;
  let workItem: WorkItem | undefined;
  for (const row of rows) {
    const envelope = decodeStoredCanonical(
      EventEnvelopeSchema,
      row.envelope,
      "stored Work Dispatch Board history is invalid",
    );
    if (envelope.event.case !== "board") continue;
    const event = envelope.event.value.event;
    if (
      event.case !== "workItemCreated" &&
      event.case !== "workItemUpdated"
    ) {
      continue;
    }
    const candidate = event.value.workItem;
    if (candidate?.workItemUid === workItemUid) {
      workItem = clone(WorkItemSchema, candidate);
    }
  }
  return workItem;
}

export function insertWorkItemProjectionInsideTransaction(
  database: Database,
  workItem: WorkItem): void {
  const bytes = canonicalProtoBytes(WorkItemSchema, workItem);
  database.query(
    `INSERT INTO work_items(
       work_item_uid, space_uid, thread_uid, state, mode,
       autonomy_session_uid, budget_uid, revision_count, last_attempt_uid,
       message, message_sha256
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    workItem.workItemUid,
    workItem.spaceUid,
    workItem.threadUid,
    workItem.state,
    workItem.mode,
    workItem.autonomySessionUid ?? null,
    workItem.budgetUid ?? null,
    Number(workItem.revisionCount),
    workItem.lastAttemptUid ?? null,
    bytes,
    sha256(bytes),
  );
}

export function insertWorkScheduleProjectionInsideTransaction(
  database: Database,
  schedule: Schedule,
  spaceUid: string,
): void {
  const bytes = canonicalProtoBytes(ScheduleSchema, schedule);
  database.query(
    `INSERT INTO work_schedules(
       schedule_uid, work_item_uid, space_uid, state,
       next_run_seconds, next_run_nanos,
       last_evaluated_seconds, last_evaluated_nanos,
       message, message_sha256
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    schedule.scheduleUid,
    schedule.workItemUid,
    spaceUid,
    schedule.state,
    schedule.nextRunAt === undefined
      ? null
      : Number(schedule.nextRunAt.seconds),
    schedule.nextRunAt?.nanos ?? null,
    schedule.lastEvaluatedAt === undefined
      ? null
      : Number(schedule.lastEvaluatedAt.seconds),
    schedule.lastEvaluatedAt?.nanos ?? null,
    bytes,
    sha256(bytes),
  );
}

export function updateWorkScheduleProjectionInsideTransaction(
  database: Database,
  schedule: Schedule): void {
  const bytes = canonicalProtoBytes(ScheduleSchema, schedule);
  const changed = database.query(
    `UPDATE work_schedules
     SET state = ?, next_run_seconds = ?, next_run_nanos = ?,
         last_evaluated_seconds = ?, last_evaluated_nanos = ?,
         message = ?, message_sha256 = ?
     WHERE schedule_uid = ? AND work_item_uid = ?`,
  ).run(
    schedule.state,
    schedule.nextRunAt === undefined
      ? null
      : Number(schedule.nextRunAt.seconds),
    schedule.nextRunAt?.nanos ?? null,
    schedule.lastEvaluatedAt === undefined
      ? null
      : Number(schedule.lastEvaluatedAt.seconds),
    schedule.lastEvaluatedAt?.nanos ?? null,
    bytes,
    sha256(bytes),
    schedule.scheduleUid,
    schedule.workItemUid,
  );
  if (changed.changes !== 1) {
    throw new DurableLedgerInvariantError(
      "Work Schedule projection changed concurrently",
    );
  }
}

export function readWorkItemProjection(
  database: Database,
  workItemUid: string): WorkItem {
  return readRequired(database, 
    "work_items",
    "work_item_uid",
    workItemUid,
    WorkItemSchema,
  );
}

export function updateWorkItemProjectionInsideTransaction(
  database: Database,
  workItem: WorkItem): void {
  const bytes = canonicalProtoBytes(WorkItemSchema, workItem);
  const changed = database.query(
    `UPDATE work_items
     SET state = ?, mode = ?, autonomy_session_uid = ?, budget_uid = ?,
         revision_count = ?, last_attempt_uid = ?,
         message = ?, message_sha256 = ?
     WHERE work_item_uid = ? AND revision_count = ?`,
  ).run(
    workItem.state,
    workItem.mode,
    workItem.autonomySessionUid ?? null,
    workItem.budgetUid ?? null,
    Number(workItem.revisionCount),
    workItem.lastAttemptUid ?? null,
    bytes,
    sha256(bytes),
    workItem.workItemUid,
    Number(workItem.revisionCount - 1n),
  );
  if (changed.changes !== 1) {
    throw new DurableLedgerInvariantError(
      "WorkItem revision changed concurrently",
    );
  }
}

export function insertWorkAttemptProjectionInsideTransaction(
  database: Database,
  workAttempt: WorkAttempt,
): void {
  const bytes = canonicalProtoBytes(WorkAttemptSchema, workAttempt);
  database.query(
    `INSERT INTO work_attempts(
       work_attempt_uid, work_item_uid, space_uid, trigger, state,
       autonomy_session_uid, dispatch_uid, message, message_sha256
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    workAttempt.workAttemptUid,
    workAttempt.workItemUid,
    workAttempt.spaceUid,
    workAttempt.trigger,
    workAttempt.state,
    workAttempt.autonomySessionUid ?? null,
    workAttempt.dispatchUid ?? null,
    bytes,
    sha256(bytes),
  );
}

export function updateWorkAttemptProjectionInsideTransaction(
  database: Database,
  workAttempt: WorkAttempt,
  expectedState: WorkAttemptState,
): void {
  const bytes = canonicalProtoBytes(WorkAttemptSchema, workAttempt);
  const changed = database.query(
    `UPDATE work_attempts
     SET state = ?, autonomy_session_uid = ?, dispatch_uid = ?,
         message = ?, message_sha256 = ?
     WHERE work_attempt_uid = ? AND state = ?`,
  ).run(
    workAttempt.state,
    workAttempt.autonomySessionUid ?? null,
    workAttempt.dispatchUid ?? null,
    bytes,
    sha256(bytes),
    workAttempt.workAttemptUid,
    expectedState,
  );
  if (changed.changes !== 1) {
    throw new DurableLedgerInvariantError(
      "WorkAttempt state changed concurrently",
    );
  }
}
