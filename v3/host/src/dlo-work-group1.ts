/**
 * Ledger operations extracted from DurableSpaceLedgerRepository. Readonly
 * constructor fields are threaded as explicit parameters. Behaviour unchanged.
 */

import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import type {
  DescMessage,
  MessageShape,
} from "@bufbuild/protobuf";
import {
  anyPack,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import {
  EvaluateGrantRequestSchema,
  EvaluateGrantResponseSchema,
  EvaluationDeniedSchema,
  GrantAuditEventSchema,
  GrantDenialSchema,
  GrantDecision,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";

import type {
  WorkAttempt,
  WorkItem,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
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
  CreateWorkItemResponseSchema,
  GetWorkAttemptResponseSchema,
  GetWorkItemResponseSchema,
  ListWorkAttemptsResponseSchema,
  ListWorkItemsResponseSchema,
  ListWorkSnapshotResponseSchema,
  UpdateWorkItemResponseSchema,
  PauseWorkItemResponseSchema,
  ResumeWorkItemResponseSchema,
  CancelWorkItemResponseSchema,
  StartWorkItemResponseSchema,
  WorkSnapshotRowSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";

import {
  type PrincipalAuthorizationHead,
} from "./principal-authorization-feed.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  protoJsonSuccessResponseFrameByteLength,
} from "./proto-json-frame-codec.ts";

import {
  MAXIMUM_WORK_PAGE_CURSOR_TOKEN,
} from "./work-page-cursor.ts";
import {
  encodeSequence,
  framedSha256,
  requireMessage,
  sha256,
  timestampDate,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
  DurableWorkResponseFrameCapacityError,
  DurableWorkCapacityError,
} from "./durable-space-ledger-errors.ts";
import {
  recordWorkStartRetryEvaluationEpochInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import {
  requireBoardEventFrameCapacity,
  appendBoardEventInsideTransaction,
} from "./durable-space-ledger-board.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  DurableEligibleManualWorkAttemptOutcome,
  DurableIdempotencyKey,
  DurablePrincipalAuthorizationSnapshot,
  DurableWorkActor,
  WorkStorageLimits,
} from "./durable-space-ledger.ts";
import {
  MAX_ASSIGNABLE_SEQUENCE,
  UTF8_ENCODER,
  ZERO_SEQUENCE,
} from "./durable-space-ledger.ts";
import {
  MAX_UINT64,
} from "./host-router.ts";

import {
  appendGrantAuditInsideTransaction,
} from "./dlo-grant.ts";

export function requireFoundationWorkItemLifecycleFrameCapacity(
  boardEventMaxFrameBytes: number | undefined,
  workItem: WorkItem): void {
  if (boardEventMaxFrameBytes === undefined) return;
  const maximumTimestamp = create(TimestampSchema, {
    seconds: 253_402_300_799n,
    nanos: 999_999_999,
  });
  const states = [
    WorkItemState.ACTIVE,
    WorkItemState.PAUSED,
    WorkItemState.RUNNING,
    WorkItemState.COMPLETED,
    WorkItemState.CANCELLED,
  ] as const;
  for (const state of states) {
    const candidate = clone(WorkItemSchema, workItem);
    candidate.state = state;
    candidate.updatedAt = clone(TimestampSchema, maximumTimestamp);
    candidate.revisionCount = MAX_UINT64;
    if (workItem.lastAttemptUid !== undefined) {
      candidate.lastAttemptUid = workItem.lastAttemptUid;
    } else {
      candidate.lastAttemptUid =
        "run_018f0000000070008000000000000000";
    }
    if (state === WorkItemState.CANCELLED) {
      candidate.cancelReason = WorkCancelReason.USER_REQUESTED;
      candidate.terminalAt = clone(TimestampSchema, maximumTimestamp);
    } else if (state === WorkItemState.COMPLETED) {
      candidate.cancelReason = undefined;
      candidate.terminalAt = clone(TimestampSchema, maximumTimestamp);
    } else {
      candidate.cancelReason = undefined;
      candidate.terminalAt = undefined;
    }
    requireFoundationWorkItemResponseFrameCapacity(boardEventMaxFrameBytes, candidate);
    requireBoardEventFrameCapacity(boardEventMaxFrameBytes, create(EventEnvelopeSchema, {
      stream: {
        scopeUid: candidate.spaceUid,
        kind: StreamKind.BOARD_EVENTS,
      },
      seq: MAX_ASSIGNABLE_SEQUENCE,
      emittedAt: clone(TimestampSchema, maximumTimestamp),
      participantUid: "prt_018f0000000070008000000000000000",
      event: {
        case: "board",
        value: create(BoardEventSchema, {
          event: {
            case: "workItemUpdated",
            value: create(WorkItemUpdatedSchema, {
              workItem: candidate,
              actor: create(WorkEventActorSchema, {
                principalUid:
                  "pri_018f0000000070008000000000000000",
                participantUid:
                  "prt_018f0000000070008000000000000000",
                clientUid:
                  "cli_018f0000000070008000000000000000",
              }),
            }),
          },
        }),
      },
    }));
  }
}

export function requireWorkScheduleCapacityInsideTransaction(
  database: Database,
  workStorageLimits: WorkStorageLimits,
  spaceUid: string): void {
  const row = database.query(
    "SELECT COUNT(*) AS count FROM work_schedules WHERE space_uid = ?").get(spaceUid) as { count: number };
  if (row.count >= workStorageLimits.maxSchedulesPerSpace) {
    throw new DurableWorkCapacityError(
      "max_schedules_per_space",
      workStorageLimits.maxSchedulesPerSpace,
      spaceUid);
  }
}

export function requireWorkResponseFrameCapacity<Desc extends DescMessage>(
  boardEventMaxFrameBytes: number | undefined,
  schema: Desc,
  payload: MessageShape<Desc>): void {
  const maximum = boardEventMaxFrameBytes;
  if (maximum === undefined) return;
  const actual = protoJsonSuccessResponseFrameByteLength(schema, payload);
  if (actual > maximum) {
    throw new DurableWorkResponseFrameCapacityError(
      schema.typeName,
      actual,
      maximum);
  }
}

export function appendWorkAttemptSystemBoardEventInsideTransaction(
  database: Database,
  boardEventMaxFrameBytes: number | undefined,
  workAttempt: WorkAttempt,
  emittedAt: Date = timestampDate(
    requireMessage(workAttempt.updatedAt, "WorkAttempt.updated_at"),
    "WorkAttempt.updated_at")): EventEnvelope {
  return appendBoardEventInsideTransaction(database, boardEventMaxFrameBytes, 
    workAttempt.spaceUid,
    create(BoardEventSchema, {
      event: {
        case: "workAttemptUpdated",
        value: create(WorkAttemptUpdatedSchema, {
          workAttempt,
          actor: create(WorkEventActorSchema, { hostSystem: true }),
        }),
      },
    }),
    undefined,
    emittedAt);
}

export function requireFoundationWorkAttemptResponseFrameCapacity(
  boardEventMaxFrameBytes: number | undefined,
  workAttempt: WorkAttempt): void {
  const candidates = [workAttempt];
  if (workAttempt.state === WorkAttemptState.PENDING) {
    const maximumTimestamp = create(TimestampSchema, {
      seconds: 253_402_300_799n,
      nanos: 999_999_999,
    });
    const dispatched = clone(WorkAttemptSchema, workAttempt);
    dispatched.state = WorkAttemptState.DISPATCHED;
    dispatched.dispatchUid =
      "dsp_018f0000000070008000000000000000";
    dispatched.updatedAt = clone(TimestampSchema, maximumTimestamp);
    candidates.push(dispatched);
    const cancelled = clone(WorkAttemptSchema, workAttempt);
    cancelled.state = WorkAttemptState.CANCELLED;
    cancelled.cancelReason = WorkCancelReason.WORK_ITEM_CANCELLED;
    cancelled.updatedAt = clone(TimestampSchema, maximumTimestamp);
    cancelled.terminalAt = clone(TimestampSchema, maximumTimestamp);
    candidates.push(cancelled);
    requireBoardEventFrameCapacity(boardEventMaxFrameBytes, create(EventEnvelopeSchema, {
      stream: {
        scopeUid: dispatched.spaceUid,
        kind: StreamKind.BOARD_EVENTS,
      },
      seq: MAX_ASSIGNABLE_SEQUENCE,
      emittedAt: clone(TimestampSchema, maximumTimestamp),
      participantUid:
        "prt_018f0000000070008000000000000000",
      event: {
        case: "board",
        value: create(BoardEventSchema, {
          event: {
            case: "workAttemptUpdated",
            value: create(WorkAttemptUpdatedSchema, {
              workAttempt: dispatched,
              actor: create(WorkEventActorSchema, {
                principalUid:
                  "pri_018f0000000070008000000000000000",
                participantUid:
                  "prt_018f0000000070008000000000000000",
                clientUid:
                  "cli_018f0000000070008000000000000000",
              }),
            }),
          },
        }),
      },
    }));
  }
  const dispatchedCandidate = candidates.find((candidate) =>
    candidate.state === WorkAttemptState.DISPATCHED
  );
  if (dispatchedCandidate !== undefined) {
    const maximumTimestamp = create(TimestampSchema, {
      seconds: 253_402_300_799n,
      nanos: 999_999_999,
    });
    for (const state of [
      WorkAttemptState.SUCCEEDED,
      WorkAttemptState.FAILED,
      WorkAttemptState.CANCELLED,
    ] as const) {
      const terminal = clone(WorkAttemptSchema, dispatchedCandidate);
      terminal.state = state;
      terminal.updatedAt = clone(TimestampSchema, maximumTimestamp);
      terminal.terminalAt = clone(TimestampSchema, maximumTimestamp);
      terminal.cancelReason = state === WorkAttemptState.CANCELLED
        ? WorkCancelReason.DISPATCH_CANCELLED
        : undefined;
      candidates.push(terminal);
      requireBoardEventFrameCapacity(boardEventMaxFrameBytes, create(EventEnvelopeSchema, {
        stream: {
          scopeUid: terminal.spaceUid,
          kind: StreamKind.BOARD_EVENTS,
        },
        seq: MAX_ASSIGNABLE_SEQUENCE,
        emittedAt: clone(TimestampSchema, maximumTimestamp),
        event: {
          case: "board",
          value: create(BoardEventSchema, {
            event: {
              case: "workAttemptUpdated",
              value: create(WorkAttemptUpdatedSchema, {
                workAttempt: terminal,
                actor: create(WorkEventActorSchema, {
                  hostSystem: true,
                }),
              }),
            },
          }),
        },
      }));
    }
  }
  for (const candidate of candidates) {
    requireWorkResponseFrameCapacity(boardEventMaxFrameBytes, 
      StartWorkItemResponseSchema,
      create(StartWorkItemResponseSchema, { workAttempt: candidate }));
    requireWorkResponseFrameCapacity(boardEventMaxFrameBytes, 
      GetWorkAttemptResponseSchema,
      create(GetWorkAttemptResponseSchema, { workAttempt: candidate }));
    requireWorkResponseFrameCapacity(boardEventMaxFrameBytes, 
      ListWorkAttemptsResponseSchema,
      create(ListWorkAttemptsResponseSchema, {
        workAttempts: [candidate],
        nextCursor: MAXIMUM_WORK_PAGE_CURSOR_TOKEN,
      }));
    requireWorkResponseFrameCapacity(boardEventMaxFrameBytes, 
      ListWorkSnapshotResponseSchema,
      create(ListWorkSnapshotResponseSchema, {
        rows: [
          create(WorkSnapshotRowSchema, {
            row: { case: "workAttempt", value: candidate },
          }),
        ],
        nextCursor: MAXIMUM_WORK_PAGE_CURSOR_TOKEN,
        asOfSeq: MAX_UINT64,
      }));
  }
}

export function recordWorkStartDenialInsideTransaction(
  database: Database,
  grantAuditEventMaxFrameBytes: number | undefined,
  input: {
  readonly idempotency: DurableIdempotencyKey;
  readonly requestBytes: Uint8Array;
  readonly workItem: WorkItem;
  readonly actor: DurableWorkActor;
  readonly evaluatedAt: MessageShape<typeof TimestampSchema>;
  readonly at: Date;
  readonly evaluatorRevisionSha256: Uint8Array;
  readonly grantAuditAsOf: bigint;
  readonly grantSetSha256: Uint8Array;
  readonly principalAuthorizationHead: PrincipalAuthorizationHead;
  readonly actorPrincipal: DurablePrincipalAuthorizationSnapshot;
  readonly actorContext: MessageShape<typeof EvaluateGrantRequestSchema>;
  readonly actorResponse: MessageShape<typeof EvaluateGrantResponseSchema>;
  readonly precedingGrantAuditEnvelopes: readonly EventEnvelope[];
  readonly execution?: {
    readonly principal: DurablePrincipalAuthorizationSnapshot;
    readonly context: MessageShape<typeof EvaluateGrantRequestSchema>;
    readonly response: MessageShape<typeof EvaluateGrantResponseSchema>;
  };
  readonly retry?: {
    readonly actionSha256: Uint8Array;
    readonly evaluationIndex: number;
    readonly actorOnceAuthorizationSha256?: Uint8Array;
    readonly executionOnceAuthorizationSha256?: Uint8Array;
  };
}): Extract<DurableEligibleManualWorkAttemptOutcome, {
  readonly case: "denied";
}> {
  const decisiveContext = input.execution?.context ?? input.actorContext;
  const decisiveResponse = input.execution?.response ?? input.actorResponse;
  if (
    decisiveResponse.decision !== GrantDecision.DENY ||
    (
      input.execution !== undefined &&
      input.actorResponse.decision !== GrantDecision.ALLOW &&
      !(
        input.retry?.actorOnceAuthorizationSha256 !== undefined &&
        input.actorResponse.decision === GrantDecision.PROMPT
      )
    )
  ) {
    throw new DurableLedgerInvariantError(
      "Work Start denial evidence is not sequentially decisive");
  }
  const audit = appendGrantAuditInsideTransaction(database, grantAuditEventMaxFrameBytes, 
    input.principalAuthorizationHead.hostUid,
    create(GrantAuditEventSchema, {
      kind: {
        case: "evaluationDenied",
        value: create(EvaluationDeniedSchema, {
          context: decisiveContext,
          denyCause: decisiveResponse.denyCause,
        }),
      },
    }),
    input.actor.principalUid,
    input.actor.participantUid,
    input.at);
  const denial = create(GrantDenialSchema, {
    capability: decisiveContext.capability,
    requestedLevel: decisiveContext.level,
    decision: GrantDecision.DENY,
    denyCause: decisiveResponse.denyCause,
  });
  const error = create(ErrorSchema, {
    code: ErrorCode.PERMISSION_DENIED,
    message: "grant denied",
    retryable: false,
    details: [anyPack(GrantDenialSchema, denial)],
  });
  const boardHead = database.query(
    "SELECT last_seq FROM board_stream_heads WHERE space_uid = ?").get(input.workItem.spaceUid) as { last_seq: SQLiteBlob } | null;
  if (boardHead === null) {
    throw new DurableLedgerInvariantError(
      "Work Start denial lacks a Board high-water");
  }
  const requestSha256 = sha256(input.requestBytes);
  const preWorkItemBytes = canonicalProtoBytes(
    WorkItemSchema,
    input.workItem);
  const preWorkItemSha256 = sha256(preWorkItemBytes);
  const actorContextBytes = canonicalProtoBytes(
    EvaluateGrantRequestSchema,
    input.actorContext);
  const actorContextSha256 = sha256(actorContextBytes);
  const actorResponseBytes = canonicalProtoBytes(
    EvaluateGrantResponseSchema,
    input.actorResponse);
  const actorResponseSha256 = sha256(actorResponseBytes);
  const executionContextBytes = input.execution === undefined
    ? undefined
    : canonicalProtoBytes(
      EvaluateGrantRequestSchema,
      input.execution.context);
  const executionContextSha256 = executionContextBytes === undefined
    ? undefined
    : sha256(executionContextBytes);
  const executionResponseBytes = input.execution === undefined
    ? undefined
    : canonicalProtoBytes(
      EvaluateGrantResponseSchema,
      input.execution.response);
  const executionResponseSha256 = executionResponseBytes === undefined
    ? undefined
    : sha256(executionResponseBytes);
  const evaluatedAtBytes = canonicalProtoBytes(
    TimestampSchema,
    input.evaluatedAt);
  const grantAuditAsOfSeq = encodeSequence(input.grantAuditAsOf);
  const principalAuthorizationAsOfSeq = encodeSequence(
    BigInt(input.principalAuthorizationHead.lastSeq));
  const actorPrincipalSourceSeq = encodeSequence(
    BigInt(input.actorPrincipal.sourceSeq));
  const executionPrincipalSourceSeq = input.execution === undefined
    ? undefined
    : encodeSequence(BigInt(input.execution.principal.sourceSeq));
  const denialBytes = canonicalProtoBytes(GrantDenialSchema, denial);
  const denialSha256 = sha256(denialBytes);
  const errorBytes = canonicalProtoBytes(ErrorSchema, error);
  const errorSha256 = sha256(errorBytes);
  const denialAuditSeq = encodeSequence(audit.seq);
  if (input.retry !== undefined) {
    const retryStages = input.execution === undefined
      ? [{
        subjectKind: 1 as const,
        principal: input.actorPrincipal,
        context: input.actorContext,
        response: input.actorResponse,
        ...(input.retry.actorOnceAuthorizationSha256 === undefined
          ? {}
          : {
            onceAuthorizationSha256:
              input.retry.actorOnceAuthorizationSha256,
          }),
      }]
      : [{
        subjectKind: 1 as const,
        principal: input.actorPrincipal,
        context: input.actorContext,
        response: input.actorResponse,
        ...(input.retry.actorOnceAuthorizationSha256 === undefined
          ? {}
          : {
            onceAuthorizationSha256:
              input.retry.actorOnceAuthorizationSha256,
          }),
      }, {
        subjectKind: 2 as const,
        principal: input.execution.principal,
        context: input.execution.context,
        response: input.execution.response,
        ...(input.retry.executionOnceAuthorizationSha256 === undefined
          ? {}
          : {
            onceAuthorizationSha256:
              input.retry.executionOnceAuthorizationSha256,
          }),
      }] as const;
    recordWorkStartRetryEvaluationEpochInsideTransaction(database, {
      idempotency: input.idempotency,
      actionSha256: input.retry.actionSha256,
      evaluationIndex: input.retry.evaluationIndex,
      evaluatedAtBytes,
      evaluatorRevisionSha256: input.evaluatorRevisionSha256,
      grantAuditAsOfSeq,
      grantSetSha256: input.grantSetSha256,
      principalAuthorizationHead: input.principalAuthorizationHead,
      stages: retryStages,
    });
  }
  const evidenceVersion = input.retry === undefined ? 1 : 2;
  const rowSha256 = framedSha256(
    input.retry === undefined
      ? "spaces.v1/work-start-denial-row/v1"
      : "spaces.v1/work-start-denial-row/v2",
    [
      ...(input.retry === undefined ? [] : [Uint8Array.of(2)]),
      UTF8_ENCODER.encode(input.idempotency.principalUid),
      UTF8_ENCODER.encode(input.idempotency.method),
      UTF8_ENCODER.encode(input.idempotency.key),
      UTF8_ENCODER.encode(input.workItem.workItemUid),
      UTF8_ENCODER.encode(input.workItem.spaceUid),
      requestSha256,
      preWorkItemSha256,
      boardHead.last_seq,
      actorContextSha256,
      actorResponseSha256,
      executionContextSha256 ?? new Uint8Array(),
      executionResponseSha256 ?? new Uint8Array(),
      evaluatedAtBytes,
      input.evaluatorRevisionSha256,
      grantAuditAsOfSeq,
      input.grantSetSha256,
      UTF8_ENCODER.encode(input.principalAuthorizationHead.hostUid),
      principalAuthorizationAsOfSeq,
      input.principalAuthorizationHead.lastDigestSha256,
      actorPrincipalSourceSeq,
      input.actorPrincipal.sourceDigestSha256,
      executionPrincipalSourceSeq ?? ZERO_SEQUENCE,
      input.execution?.principal.sourceDigestSha256 ?? new Uint8Array(),
      Uint8Array.of(input.execution === undefined ? 1 : 2),
      denialSha256,
      errorSha256,
      denialAuditSeq,
      ...(input.retry === undefined
        ? []
        : [
          input.retry.actionSha256,
          input.retry.actorOnceAuthorizationSha256 ??
            new Uint8Array(),
          input.retry.executionOnceAuthorizationSha256 ??
            new Uint8Array(),
        ]),
    ]);
  database.query(
    `INSERT INTO work_start_denials(
       principal_uid, method, idempotency_key, work_item_uid, space_uid,
       request, request_sha256, pre_work_item, pre_work_item_sha256,
       board_as_of_seq,
       actor_context, actor_context_sha256,
       actor_response, actor_response_sha256,
       execution_context, execution_context_sha256,
       execution_response, execution_response_sha256,
       evaluated_at, evaluator_revision_sha256,
       grant_audit_as_of_seq, grant_set_sha256,
       principal_authorization_host_uid,
       principal_authorization_as_of_seq,
       principal_authorization_as_of_digest,
       actor_principal_source_seq, actor_principal_source_digest,
       execution_principal_source_seq, execution_principal_source_digest,
       denied_subject_kind,
       denial, denial_sha256, error, error_sha256,
       denial_audit_seq, evidence_version, prompt_action_sha256,
       actor_once_authorization_sha256,
       execution_once_authorization_sha256, row_sha256
     ) VALUES (
       ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
       ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     )`).run(
    input.idempotency.principalUid,
    input.idempotency.method,
    input.idempotency.key,
    input.workItem.workItemUid,
    input.workItem.spaceUid,
    input.requestBytes,
    requestSha256,
    preWorkItemBytes,
    preWorkItemSha256,
    boardHead.last_seq,
    actorContextBytes,
    actorContextSha256,
    actorResponseBytes,
    actorResponseSha256,
    executionContextBytes ?? null,
    executionContextSha256 ?? null,
    executionResponseBytes ?? null,
    executionResponseSha256 ?? null,
    evaluatedAtBytes,
    input.evaluatorRevisionSha256,
    grantAuditAsOfSeq,
    input.grantSetSha256,
    input.principalAuthorizationHead.hostUid,
    input.principalAuthorizationHead.lastSeq,
    input.principalAuthorizationHead.lastDigestSha256,
    input.actorPrincipal.sourceSeq,
    input.actorPrincipal.sourceDigestSha256,
    input.execution?.principal.sourceSeq ?? null,
    input.execution?.principal.sourceDigestSha256 ?? null,
    input.execution === undefined ? 1 : 2,
    denialBytes,
    denialSha256,
    errorBytes,
    errorSha256,
    denialAuditSeq,
    evidenceVersion,
    input.retry?.actionSha256 ?? null,
    input.retry?.actorOnceAuthorizationSha256 ?? null,
    input.retry?.executionOnceAuthorizationSha256 ?? null,
    rowSha256);
  if (input.retry !== undefined) {
    database.query(
      `UPDATE grant_once_authorizations
       SET state = 3, retired_terminal_kind = 1,
           retired_terminal_sha256 = ?
       WHERE owner_principal_uid = ? AND owner_method = ?
         AND owner_idempotency_key = ? AND state = 1`).run(
      rowSha256,
      input.idempotency.principalUid,
      input.idempotency.method,
      input.idempotency.key);
  }
  return {
    case: "denied",
    error,
    denial,
    replayed: false,
    grantAuditEnvelopes: [
      ...input.precedingGrantAuditEnvelopes,
      audit,
    ],
  };
}

export function requireFoundationWorkItemResponseFrameCapacity(
  boardEventMaxFrameBytes: number | undefined,
  workItem: WorkItem): void {
  requireWorkResponseFrameCapacity(boardEventMaxFrameBytes, 
    CreateWorkItemResponseSchema,
    create(CreateWorkItemResponseSchema, { workItem }));
  requireWorkResponseFrameCapacity(boardEventMaxFrameBytes, 
    GetWorkItemResponseSchema,
    create(GetWorkItemResponseSchema, { workItem }));
  requireWorkResponseFrameCapacity(boardEventMaxFrameBytes, 
    UpdateWorkItemResponseSchema,
    create(UpdateWorkItemResponseSchema, { workItem }));
  requireWorkResponseFrameCapacity(boardEventMaxFrameBytes, 
    PauseWorkItemResponseSchema,
    create(PauseWorkItemResponseSchema, { workItem }));
  requireWorkResponseFrameCapacity(boardEventMaxFrameBytes, 
    ResumeWorkItemResponseSchema,
    create(ResumeWorkItemResponseSchema, { workItem }));
  requireWorkResponseFrameCapacity(boardEventMaxFrameBytes, 
    CancelWorkItemResponseSchema,
    create(CancelWorkItemResponseSchema, { workItem }));
  requireWorkResponseFrameCapacity(boardEventMaxFrameBytes, 
    ListWorkItemsResponseSchema,
    create(ListWorkItemsResponseSchema, {
      workItems: [workItem],
      nextCursor: MAXIMUM_WORK_PAGE_CURSOR_TOKEN,
    }));
  requireWorkResponseFrameCapacity(boardEventMaxFrameBytes, 
    ListWorkSnapshotResponseSchema,
    create(ListWorkSnapshotResponseSchema, {
      rows: [
        create(WorkSnapshotRowSchema, {
          row: { case: "workItem", value: workItem },
        }),
      ],
      nextCursor: MAXIMUM_WORK_PAGE_CURSOR_TOKEN,
      asOfSeq: MAX_UINT64,
    }));
}

export function requireWorkItemCapacityInsideTransaction(
  database: Database,
  workStorageLimits: WorkStorageLimits,
  spaceUid: string): void {
  const row = database.query(
    "SELECT COUNT(*) AS count FROM work_items WHERE space_uid = ?").get(spaceUid) as { count: number };
  if (row.count >= workStorageLimits.maxWorkItemsPerSpace) {
    throw new DurableWorkCapacityError(
      "max_work_items_per_space",
      workStorageLimits.maxWorkItemsPerSpace,
      spaceUid);
  }
}

export function requireActiveWorkAttemptCapacityInsideTransaction(
  database: Database,
  workStorageLimits: WorkStorageLimits,
  spaceUid: string): void {
  const row = database.query(
    `SELECT COUNT(*) AS count
     FROM work_attempts
     WHERE space_uid = ? AND state IN (?, ?, ?, ?, ?)`).get(
    spaceUid,
    WorkAttemptState.PENDING,
    WorkAttemptState.PRECHECKING,
    WorkAttemptState.DISPATCHED,
    WorkAttemptState.BLOCKED,
    WorkAttemptState.VERIFYING) as { count: number };
  if (row.count >= workStorageLimits.maxActiveAttemptsPerSpace) {
    throw new DurableWorkCapacityError(
      "max_active_attempts_per_space",
      workStorageLimits.maxActiveAttemptsPerSpace,
      spaceUid);
  }
}

export function appendWorkItemSystemBoardEventInsideTransaction(
  database: Database,
  boardEventMaxFrameBytes: number | undefined,
  workItem: WorkItem,
  emittedAt: Date = timestampDate(
    requireMessage(workItem.updatedAt, "WorkItem.updated_at"),
    "WorkItem.updated_at")): EventEnvelope {
  return appendBoardEventInsideTransaction(database, boardEventMaxFrameBytes, 
    workItem.spaceUid,
    create(BoardEventSchema, {
      event: {
        case: "workItemUpdated",
        value: create(WorkItemUpdatedSchema, {
          workItem,
          actor: create(WorkEventActorSchema, { hostSystem: true }),
        }),
      },
    }),
    undefined,
    emittedAt);
}
