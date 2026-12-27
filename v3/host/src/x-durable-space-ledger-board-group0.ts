import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
  equals,
} from "@bufbuild/protobuf";

import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import type {
  Dispatch,
  SpaceLedgerEvent,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerCommitMode,
  AskKind,
  AskSchema,
  AskState,
  DispatchStatus,
  DispatchSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  BoardEventSchema,
  WorkAttemptSchema,
  WorkAttemptState,
  WorkAttemptUpdatedSchema,
  WorkCancelReason,
  WorkEventActorSchema,
  WorkItemSchema,
  WorkItemState,
  WorkItemUpdatedSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  WorkDispatchCancellationIntentRow,
  encodeSequence,
  requireMessage,
  requireUID,
  sha256,
  terminalDispatch,
  terminalDispatchSnapshot,
  timestampDate,
  workDispatchStateFloorRowSha256,
  workDispatchStateTransitionRowSha256,
  workDispatchTerminalBindingRowSha256,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readRequired,
} from "./durable-space-ledger-kernel.ts";
import {
  readLedgerEnvelopeAt,
  readWorkItemProjection,
  updateWorkItemProjectionInsideTransaction,
  updateWorkAttemptProjectionInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import {
  SQLiteBlob,
} from "./durable-space-ledger.ts";

import {
  appendBoardEventInsideTransaction,
} from "./x-durable-space-ledger-board-group1.ts";

export function insertWorkDispatchStateFloorInsideTransaction(
  database: Database,
  binding: {
    readonly work_attempt_uid: string;
    readonly work_item_uid: string;
    readonly space_uid: string;
    readonly dispatch_uid: string;
  },
  conversationFloorSeq: SQLiteBlob,
  dispatchStatus: DispatchStatus,
  workAttemptState: WorkAttemptState,
  workItemState: WorkItemState,
  ignoreExisting = false,
): void {
  const rowSha256 = workDispatchStateFloorRowSha256({
    workAttemptUid: binding.work_attempt_uid,
    workItemUid: binding.work_item_uid,
    spaceUid: binding.space_uid,
    dispatchUid: binding.dispatch_uid,
    conversationFloorSeq,
    dispatchStatus,
    workAttemptState,
    workItemState,
  });
  database.query(
    `INSERT ${ignoreExisting ? "OR IGNORE " : ""}INTO work_dispatch_state_floors(
       work_attempt_uid, work_item_uid, space_uid, dispatch_uid,
       conversation_floor_seq, dispatch_status, work_attempt_state,
       work_item_state, row_sha256
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    binding.work_attempt_uid,
    binding.work_item_uid,
    binding.space_uid,
    binding.dispatch_uid,
    conversationFloorSeq,
    dispatchStatus,
    workAttemptState,
    workItemState,
    rowSha256,
  );
}

export function projectBoundWorkDispatchStateInsideTransaction(
  database: Database,
  boardEventMaxFrameBytes: number | undefined,
  event: SpaceLedgerEvent,
  envelope: EventEnvelope,
  envelopeSha256: Uint8Array,
  migration: boolean,
  priorDispatch?: Dispatch,
): void {
  if (
    event.event.case !== "dispatchStatusChanged" ||
    (
      event.event.value.status !== DispatchStatus.BLOCKED &&
      event.event.value.status !== DispatchStatus.RUNNING
    )
  ) {
    return;
  }
  const snapshot = event.event.value;
  const binding = database.query(
    `SELECT work_attempt_uid, work_item_uid, space_uid
     FROM work_dispatch_bindings WHERE dispatch_uid = ?`,
  ).get(snapshot.dispatchUid) as {
    work_attempt_uid: string;
    work_item_uid: string;
    space_uid: string;
  } | null;
  if (binding === null) return;
  if (
    envelope.stream?.scopeUid !== binding.space_uid ||
    envelope.stream.kind !== StreamKind.SPACE_LEDGER ||
    envelope.emittedAt === undefined
  ) {
    throw new DurableLedgerInvariantError(
      "Work Dispatch state event has the wrong stream identity",
    );
  }
  const dispatch = readRequired(database, 
    "dispatches",
    "dispatch_uid",
    snapshot.dispatchUid,
    DispatchSchema,
  );
  const attempt = readRequired(database, 
    "work_attempts",
    "work_attempt_uid",
    binding.work_attempt_uid,
    WorkAttemptSchema,
  );
  const item = readWorkItemProjection(database, binding.work_item_uid);
  const blocking = snapshot.status === DispatchStatus.BLOCKED;
  if (
    dispatch.status !== snapshot.status ||
    dispatch.askUid !== snapshot.askUid ||
    attempt.dispatchUid !== dispatch.dispatchUid ||
    attempt.workAttemptUid !== item.lastAttemptUid ||
    attempt.workItemUid !== item.workItemUid ||
    item.spaceUid !== binding.space_uid
  ) {
    throw new DurableLedgerInvariantError(
      "Work Dispatch state projection lost its active owner",
    );
  }
  if (
    blocking
      ? attempt.state !== WorkAttemptState.DISPATCHED ||
        item.state !== WorkItemState.RUNNING
      : attempt.state !== WorkAttemptState.BLOCKED ||
        item.state !== WorkItemState.BLOCKED
  ) {
    throw new DurableLedgerInvariantError(
      "Work Dispatch state transition is not alternating",
    );
  }
  let askUid: string;
  let askEvidenceEnvelope: EventEnvelope;
  let overrideAllowanceSetSha256: Uint8Array | undefined;
  if (blocking) {
    if (snapshot.askUid === undefined) {
      throw new DurableLedgerInvariantError(
        "blocked Work Dispatch.ask_uid must be present",
      );
    }
    requireUID(snapshot.askUid, "blocked Work Dispatch.ask_uid");
    askUid = snapshot.askUid;
    const ask = readRequired(database, "asks", "ask_uid", askUid, AskSchema);
    if (
      ask.state !== AskState.PENDING ||
      ask.kind !== AskKind.BUDGET ||
      ask.commitMode !== AnswerCommitMode.FORK_RESUME ||
      ask.detail.case !== "budget" ||
      ask.detail.value.dispatchUid !== dispatch.dispatchUid ||
      ask.detail.value.exceeded?.dispatchUid !== dispatch.dispatchUid ||
      ask.detail.value.exceeded.askUid !== askUid ||
      ask.dispatchUid !== dispatch.dispatchUid ||
      ask.spaceUid !== binding.space_uid ||
      ask.raisedSeq === 0n ||
      (!migration && priorDispatch?.status !== DispatchStatus.RUNNING)
    ) {
      throw new DurableLedgerInvariantError(
        "blocked Work Dispatch lost its resumable pending Budget Ask evidence",
      );
    }
    askEvidenceEnvelope = readLedgerEnvelopeAt(database, 
      binding.space_uid,
      ask.raisedSeq,
    );
    if (
      askEvidenceEnvelope.event.case !== "ledger" ||
      askEvidenceEnvelope.event.value.event.case !== "askRaised" ||
      askEvidenceEnvelope.event.value.event.value.ask?.askUid !== askUid
    ) {
      throw new DurableLedgerInvariantError(
        "blocked Work Dispatch Ask evidence is invalid",
      );
    }
  } else {
    const priorTransition = database.query(
      `SELECT ask_uid FROM work_dispatch_state_transitions
       WHERE work_attempt_uid = ? ORDER BY ordinal DESC LIMIT 1`,
    ).get(binding.work_attempt_uid) as { ask_uid: string } | null;
    const priorAskUid = priorTransition?.ask_uid ?? priorDispatch?.askUid;
    if (priorAskUid === undefined) {
      throw new DurableLedgerInvariantError(
        "resumed Work Dispatch has no blocking transition",
      );
    }
    requireUID(
      priorAskUid,
      "resumed Work Dispatch.ask_uid",
    );
    askUid = priorAskUid;
    askEvidenceEnvelope = readLedgerEnvelopeAt(database, 
      binding.space_uid,
      envelope.seq - 1n,
    );
    const resolution = askEvidenceEnvelope.event.case === "ledger" &&
        askEvidenceEnvelope.event.value.event.case === "askResolved"
      ? askEvidenceEnvelope.event.value.event.value
      : undefined;
    const answer = resolution?.resolution?.outcome.case === "answer"
      ? resolution.resolution.outcome.value
      : undefined;
    const overrideRows = database.query(
      `SELECT DISTINCT allowance_set_sha256
       FROM budget_dispatch_overrides
       WHERE ask_uid = ? AND dispatch_uid = ?`,
    ).all(askUid, dispatch.dispatchUid) as Array<{
      allowance_set_sha256: SQLiteBlob;
    }>;
    if (
      priorDispatch?.status !== DispatchStatus.BLOCKED ||
      priorDispatch.askUid !== askUid ||
      resolution?.askUid !== askUid ||
      resolution.state !== AskState.ANSWERED ||
      answer?.selectedOptionKey === undefined ||
      answer.selectedOptionKey === "deny" ||
      answer.committedMode !== AnswerCommitMode.FORK_RESUME ||
      answer.detail.case !== "budget" ||
      answer.detail.value.dispatchUid !== dispatch.dispatchUid ||
      overrideRows.length !== 1 ||
      !equals(
        TimestampSchema,
        requireMessage(
          askEvidenceEnvelope.emittedAt,
          "Ask resolution emitted_at",
        ),
        envelope.emittedAt,
      )
    ) {
      throw new DurableLedgerInvariantError(
        "resumed Work Dispatch lacks an allowed owning Ask",
      );
    }
    overrideAllowanceSetSha256 =
      overrideRows[0]!.allowance_set_sha256;
  }
  const priorAttemptState = attempt.state;
  const priorItemState = item.state;
  attempt.state = blocking
    ? WorkAttemptState.BLOCKED
    : WorkAttemptState.DISPATCHED;
  attempt.updatedAt = clone(TimestampSchema, envelope.emittedAt);
  updateWorkAttemptProjectionInsideTransaction(database, 
    attempt,
    priorAttemptState,
  );
  item.state = blocking ? WorkItemState.BLOCKED : WorkItemState.RUNNING;
  item.updatedAt = clone(TimestampSchema, envelope.emittedAt);
  item.revisionCount += 1n;
  updateWorkItemProjectionInsideTransaction(database, item);

  const projectedAt = timestampDate(
    envelope.emittedAt,
    "Work Dispatch state emitted_at",
  );
  const actor = create(WorkEventActorSchema, { hostSystem: true });
  const attemptEnvelope = appendBoardEventInsideTransaction(database, boardEventMaxFrameBytes, 
    binding.space_uid,
    create(BoardEventSchema, {
      event: {
        case: "workAttemptUpdated",
        value: create(WorkAttemptUpdatedSchema, {
          workAttempt: attempt,
          actor,
        }),
      },
    }),
    undefined,
    projectedAt,
  );
  const itemEnvelope = appendBoardEventInsideTransaction(database, boardEventMaxFrameBytes, 
    binding.space_uid,
    create(BoardEventSchema, {
      event: {
        case: "workItemUpdated",
        value: create(WorkItemUpdatedSchema, {
          workItem: item,
          actor,
        }),
      },
    }),
    undefined,
    projectedAt,
  );
  if (itemEnvelope.seq !== attemptEnvelope.seq + 1n) {
    throw new DurableLedgerInvariantError(
      "Work Dispatch state Board pair is not adjacent",
    );
  }
  const ordinal = (
    database.query(
      `SELECT COALESCE(MAX(ordinal), 0) AS ordinal
       FROM work_dispatch_state_transitions WHERE work_attempt_uid = ?`,
    ).get(binding.work_attempt_uid) as { ordinal: number }
  ).ordinal + 1;
  const attemptBytes = canonicalProtoBytes(WorkAttemptSchema, attempt);
  const itemBytes = canonicalProtoBytes(WorkItemSchema, item);
  const projectedAtBytes = canonicalProtoBytes(
    TimestampSchema,
    envelope.emittedAt,
  );
  const input = {
    workAttemptUid: attempt.workAttemptUid,
    ordinal,
    workItemUid: item.workItemUid,
    spaceUid: binding.space_uid,
    dispatchUid: dispatch.dispatchUid,
    askUid,
    ...(overrideAllowanceSetSha256 === undefined
      ? {}
      : { overrideAllowanceSetSha256 }),
    fromDispatchStatus: blocking
      ? DispatchStatus.RUNNING
      : DispatchStatus.BLOCKED,
    toDispatchStatus: dispatch.status,
    fromAttemptState: priorAttemptState,
    toAttemptState: attempt.state,
    fromItemState: priorItemState,
    toItemState: item.state,
    conversationSeq: encodeSequence(envelope.seq),
    conversationEnvelopeSha256: envelopeSha256,
    askEvidenceSeq: encodeSequence(askEvidenceEnvelope.seq),
    askEvidenceEnvelopeSha256: sha256(canonicalProtoBytes(
      EventEnvelopeSchema,
      askEvidenceEnvelope,
    )),
    attemptBoardSeq: encodeSequence(attemptEnvelope.seq),
    itemBoardSeq: encodeSequence(itemEnvelope.seq),
    workAttemptSha256: sha256(attemptBytes),
    workItemSha256: sha256(itemBytes),
    projectedAt: projectedAtBytes,
  };
  database.query(
    `INSERT INTO work_dispatch_state_transitions(
       work_attempt_uid, ordinal, work_item_uid, space_uid, dispatch_uid,
       ask_uid, from_dispatch_status, to_dispatch_status,
       override_allowance_set_sha256,
       from_attempt_state, to_attempt_state, from_item_state, to_item_state,
       conversation_seq, conversation_envelope_sha256,
       ask_evidence_seq, ask_evidence_envelope_sha256,
       attempt_board_seq, item_board_seq,
       work_attempt, work_attempt_sha256, work_item, work_item_sha256,
       projected_at, row_sha256
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.workAttemptUid,
    input.ordinal,
    input.workItemUid,
    input.spaceUid,
    input.dispatchUid,
    input.askUid,
    input.fromDispatchStatus,
    input.toDispatchStatus,
    input.overrideAllowanceSetSha256 ?? null,
    input.fromAttemptState,
    input.toAttemptState,
    input.fromItemState,
    input.toItemState,
    input.conversationSeq,
    input.conversationEnvelopeSha256,
    input.askEvidenceSeq,
    input.askEvidenceEnvelopeSha256,
    input.attemptBoardSeq,
    input.itemBoardSeq,
    attemptBytes,
    input.workAttemptSha256,
    itemBytes,
    input.workItemSha256,
    input.projectedAt,
    workDispatchStateTransitionRowSha256(input),
  );
}

export function projectBoundWorkDispatchTerminalInsideTransaction(
  database: Database,
  boardEventMaxFrameBytes: number | undefined,
  event: SpaceLedgerEvent,
  envelope: EventEnvelope,
  envelopeSha256: Uint8Array,
): void {
  const snapshot = terminalDispatchSnapshot(event);
  if (
    snapshot === undefined ||
    !terminalDispatch(snapshot.status)
  ) {
    return;
  }
  const binding = database.query(
    `SELECT work_attempt_uid, work_item_uid, space_uid
     FROM work_dispatch_bindings WHERE dispatch_uid = ?`,
  ).get(snapshot.dispatchUid) as {
    work_attempt_uid: string;
    work_item_uid: string;
    space_uid: string;
  } | null;
  if (binding === null) return;
  if (
    envelope.stream?.scopeUid !== binding.space_uid ||
    envelope.stream.kind !== StreamKind.SPACE_LEDGER
  ) {
    throw new DurableLedgerInvariantError(
      "Work Dispatch terminal event has the wrong stream scope",
    );
  }
  const existing = database.query(
    `SELECT 1 FROM work_dispatch_terminal_bindings
     WHERE work_attempt_uid = ? OR dispatch_uid = ?`,
  ).get(binding.work_attempt_uid, snapshot.dispatchUid);
  if (existing !== null) {
    throw new DurableLedgerInvariantError(
      "Work Dispatch terminal outcome is already bound",
    );
  }
  const dispatch = readRequired(database, 
    "dispatches",
    "dispatch_uid",
    snapshot.dispatchUid,
    DispatchSchema,
  );
  const projectedAt = requireMessage(
    dispatch.completedAt,
    "terminal Work Dispatch.completed_at",
  );
  if (
    dispatch.status !== snapshot.status ||
    !equals(TimestampSchema, projectedAt, requireMessage(
      snapshot.completedAt,
      "terminal DispatchStatusChanged.completed_at",
    ))
  ) {
    throw new DurableLedgerInvariantError(
      "Work Dispatch terminal projection lost its aggregate",
    );
  }
  const attempt = readRequired(database, 
    "work_attempts",
    "work_attempt_uid",
    binding.work_attempt_uid,
    WorkAttemptSchema,
  );
  const item = readWorkItemProjection(database, binding.work_item_uid);
  if (
    (
      attempt.state !== WorkAttemptState.DISPATCHED &&
      attempt.state !== WorkAttemptState.BLOCKED
    ) ||
    attempt.dispatchUid !== dispatch.dispatchUid ||
    attempt.workItemUid !== item.workItemUid ||
    item.spaceUid !== binding.space_uid ||
    item.state !== (
      attempt.state === WorkAttemptState.BLOCKED
        ? WorkItemState.BLOCKED
        : WorkItemState.RUNNING
    ) ||
    item.lastAttemptUid !== attempt.workAttemptUid
  ) {
    throw new DurableLedgerInvariantError(
      "Work Dispatch terminal projection lost its active owner",
    );
  }
  if (
    dispatch.status === DispatchStatus.COMPLETED &&
    attempt.state === WorkAttemptState.BLOCKED
  ) {
    throw new DurableLedgerInvariantError(
      "blocked Work Dispatch must resume before completing",
    );
  }
  const cancellationIntent = database.query(
    `SELECT space_uid, actor_principal_uid, actor_participant_uid,
            accepted_at, target_set_sha256, row_sha256
     FROM work_dispatch_cancellation_intents WHERE dispatch_uid = ?`,
  ).get(dispatch.dispatchUid) as WorkDispatchCancellationIntentRow | null;
  const outcome = dispatch.status === DispatchStatus.COMPLETED
    ? item.verification === undefined
      ? WorkAttemptState.SUCCEEDED
      : WorkAttemptState.VERIFYING
    : cancellationIntent === null
    ? WorkAttemptState.FAILED
    : WorkAttemptState.CANCELLED;

  const priorAttemptState = attempt.state;
  attempt.state = outcome;
  attempt.updatedAt = clone(TimestampSchema, projectedAt);
  attempt.terminalAt = outcome === WorkAttemptState.VERIFYING
    ? undefined
    : clone(TimestampSchema, projectedAt);
  attempt.cancelReason = outcome === WorkAttemptState.CANCELLED
    ? WorkCancelReason.DISPATCH_CANCELLED
    : undefined;
  updateWorkAttemptProjectionInsideTransaction(database, 
    attempt,
    priorAttemptState,
  );

  item.state = outcome === WorkAttemptState.VERIFYING
    ? WorkItemState.RUNNING
    : outcome === WorkAttemptState.SUCCEEDED
    ? WorkItemState.COMPLETED
    : WorkItemState.ACTIVE;
  item.updatedAt = clone(TimestampSchema, projectedAt);
  item.revisionCount += 1n;
  item.terminalAt = outcome === WorkAttemptState.SUCCEEDED
    ? clone(TimestampSchema, projectedAt)
    : undefined;
  item.cancelReason = undefined;
  updateWorkItemProjectionInsideTransaction(database, item);

  const projectedAtDate = timestampDate(
    projectedAt,
    "terminal Work Dispatch.completed_at",
  );
  const systemActor = create(WorkEventActorSchema, {
    hostSystem: true,
  });
  const attemptEnvelope = appendBoardEventInsideTransaction(database, boardEventMaxFrameBytes, 
    binding.space_uid,
    create(BoardEventSchema, {
      event: {
        case: "workAttemptUpdated",
        value: create(WorkAttemptUpdatedSchema, {
          workAttempt: attempt,
          actor: systemActor,
        }),
      },
    }),
    undefined,
    projectedAtDate,
  );
  const itemEnvelope = appendBoardEventInsideTransaction(database, boardEventMaxFrameBytes, 
    binding.space_uid,
    create(BoardEventSchema, {
      event: {
        case: "workItemUpdated",
        value: create(WorkItemUpdatedSchema, {
          workItem: item,
          actor: systemActor,
        }),
      },
    }),
    undefined,
    projectedAtDate,
  );
  if (itemEnvelope.seq !== attemptEnvelope.seq + 1n) {
    throw new DurableLedgerInvariantError(
      "Work Dispatch terminal Board pair is not adjacent",
    );
  }
  const attemptBytes = canonicalProtoBytes(WorkAttemptSchema, attempt);
  const itemBytes = canonicalProtoBytes(WorkItemSchema, item);
  const projectedAtBytes = canonicalProtoBytes(
    TimestampSchema,
    projectedAt,
  );
  const cancellationIntentSha256 =
    outcome === WorkAttemptState.CANCELLED
      ? cancellationIntent?.row_sha256
      : undefined;
  const rowSha256 = workDispatchTerminalBindingRowSha256({
    workAttemptUid: attempt.workAttemptUid,
    workItemUid: item.workItemUid,
    spaceUid: binding.space_uid,
    dispatchUid: dispatch.dispatchUid,
    outcome,
    conversationSeq: encodeSequence(envelope.seq),
    conversationEnvelopeSha256: envelopeSha256,
    attemptBoardSeq: encodeSequence(attemptEnvelope.seq),
    itemBoardSeq: encodeSequence(itemEnvelope.seq),
    ...(cancellationIntentSha256 === undefined
      ? {}
      : { cancellationIntentSha256 }),
    workAttemptSha256: sha256(attemptBytes),
    workItemSha256: sha256(itemBytes),
    projectedAt: projectedAtBytes,
  });
  database.query(
    `INSERT INTO work_dispatch_terminal_bindings(
       work_attempt_uid, work_item_uid, space_uid, dispatch_uid, outcome,
       conversation_seq, conversation_envelope_sha256,
       attempt_board_seq, item_board_seq, cancellation_intent_sha256,
       work_attempt, work_attempt_sha256, work_item, work_item_sha256,
       projected_at, row_sha256
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    attempt.workAttemptUid,
    item.workItemUid,
    binding.space_uid,
    dispatch.dispatchUid,
    outcome,
    encodeSequence(envelope.seq),
    envelopeSha256,
    encodeSequence(attemptEnvelope.seq),
    encodeSequence(itemEnvelope.seq),
    cancellationIntentSha256 ?? null,
    attemptBytes,
    sha256(attemptBytes),
    itemBytes,
    sha256(itemBytes),
    projectedAtBytes,
    rowSha256,
  );
}
