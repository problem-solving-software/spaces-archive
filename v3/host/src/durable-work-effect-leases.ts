import { clone, create, equals } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import type { Database } from "bun:sqlite";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type { ExecutionLease } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  CommandSpecSchema,
  VerificationResultSchema,
  WorkAttemptSchema,
  WorkAttemptState,
  WorkItemState,
  WorkSkipReason,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import type { WorkAttempt } from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  ReportWorkEffectResultRequestSchema,
  ReportWorkEffectResultResponseSchema,
  WorkEffectInvocationSchema,
  WorkEffectPhase,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import type {
  ReportWorkEffectResultRequest,
  ReportWorkEffectResultResponse,
  WorkEffectInvocation,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  appendWorkAttemptSystemBoardEventInsideTransaction,
  appendWorkItemSystemBoardEventInsideTransaction,
} from "./dlo-work-group1.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import { readRequired } from "./durable-space-ledger-kernel.ts";
import {
  bytesEqual,
  compareTimestamps,
  decodeStoredCanonical,
  timestamp,
} from "./durable-space-ledger-support.ts";
import {
  readWorkItemProjection,
  updateWorkAttemptProjectionInsideTransaction,
  updateWorkItemProjectionInsideTransaction,
} from "./durable-space-ledger-validators.ts";
import type { SQLiteBlob, WorkStorageLimits } from "./durable-space-ledger.ts";
import {
  classifyPrecheckResult,
  classifyVerificationProgress,
  validateWorkEffectInvocation,
  workEffectOperationInputSha256,
} from "./work-effect-kernel.ts";

export interface DurableWorkEffectLeaseContext {
  readonly database: Database;
  readonly clock: () => Date;
  readonly workStorageLimits: WorkStorageLimits;
  readonly boardEventMaxFrameBytes: number | undefined;
  readonly publishBoardCommit: (
    spaceUid: string,
    envelopes: readonly EventEnvelope[],
  ) => void;
}

export function issueWorkEffectExecutionLease(
  ctx: DurableWorkEffectLeaseContext,
  lease: ExecutionLease,
  invocation: WorkEffectInvocation,
): Uint8Array {
  validateWorkEffectInvocation(invocation, ctx.workStorageLimits);
  const operationInputSha256 = workEffectOperationInputSha256(
    invocation,
    ctx.workStorageLimits,
  );
  const expectedPurpose = invocation.phase === WorkEffectPhase.PRECHECK
    ? ExecutionLeasePurpose.WORK_PRECHECK
    : ExecutionLeasePurpose.WORK_VERIFICATION;
  if (
    lease.purpose !== expectedPurpose ||
    lease.workItemUid === undefined || lease.workAttemptUid === undefined ||
    lease.agentSessionUid !== undefined || lease.turnUid !== undefined ||
    lease.bridgeUid !== undefined || lease.operationInputSha256 === undefined ||
    !bytesEqual(lease.operationInputSha256, operationInputSha256) ||
    lease.issuedAt === undefined || lease.expiresAt === undefined ||
    compareTimestamps(lease.expiresAt, lease.issuedAt) <= 0 ||
    compareTimestamps(lease.expiresAt, timestamp(ctx.clock())) <= 0 ||
    lease.workerRef.length === 0 || lease.nonce.byteLength < 32 ||
    lease.hostSignature.byteLength === 0
  ) {
    throw new DurableLedgerInvariantError("Work ExecutionLease shape is invalid");
  }
  const leaseFrame = canonicalProtoBytes(ExecutionLeaseSchema, lease);
  const invocationFrame = canonicalProtoBytes(WorkEffectInvocationSchema, invocation);
  const transaction = ctx.database.transaction(() => {
    const attempt = readRequired(
      ctx.database,
      "work_attempts",
      "work_attempt_uid",
      lease.workAttemptUid!,
      WorkAttemptSchema,
    );
    const item = readWorkItemProjection(ctx.database, lease.workItemUid!);
    if (
      attempt.workItemUid !== item.workItemUid ||
      item.lastAttemptUid !== attempt.workAttemptUid ||
      item.state !== WorkItemState.RUNNING ||
      lease.principalUid !== item.executionPrincipalUid ||
      lease.participantUid !== item.executionParticipantUid ||
      lease.autonomySessionUid !== item.autonomySessionUid
    ) {
      throw new DurableLedgerInvariantError("Work ExecutionLease owner is invalid");
    }
    if (invocation.phase === WorkEffectPhase.PRECHECK) {
      if (
        attempt.state !== WorkAttemptState.PENDING ||
        item.precheck === undefined ||
        !equals(CommandSpecSchema, item.precheck, invocation.command!)
      ) {
        throw new DurableLedgerInvariantError("Work precheck is not the next effect");
      }
    } else {
      const index = invocation.verificationCommandIndex!;
      if (
        attempt.state !== WorkAttemptState.VERIFYING ||
        item.verification === undefined ||
        index !== (attempt.verificationResult?.commandResults.length ?? 0) ||
        item.verification.commands[index] === undefined ||
        !equals(CommandSpecSchema, item.verification.commands[index]!, invocation.command!)
      ) {
        throw new DurableLedgerInvariantError("Work verification is not the next effect");
      }
    }
    ctx.database.query(
      `INSERT INTO work_effect_leases(
         execution_lease_uid, work_attempt_uid, work_item_uid, phase,
         verification_command_index, state, lease, invocation
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      lease.executionLeaseUid,
      attempt.workAttemptUid,
      item.workItemUid,
      invocation.phase,
      invocation.verificationCommandIndex ?? null,
      ExecutionLeaseState.ISSUED,
      leaseFrame,
      invocationFrame,
    );
    if (invocation.phase !== WorkEffectPhase.PRECHECK) {
      return { spaceUid: attempt.spaceUid, boardEnvelope: undefined };
    }
    const prior = attempt.state;
    attempt.state = WorkAttemptState.PRECHECKING;
    attempt.updatedAt = timestamp(ctx.clock());
    updateWorkAttemptProjectionInsideTransaction(ctx.database, attempt, prior);
    return {
      spaceUid: attempt.spaceUid,
      boardEnvelope: appendWorkAttemptSystemBoardEventInsideTransaction(
        ctx.database,
        ctx.boardEventMaxFrameBytes,
        attempt,
      ),
    };
  });
  const issued = transaction.immediate();
  if (issued.boardEnvelope !== undefined) {
    ctx.publishBoardCommit(issued.spaceUid, [issued.boardEnvelope]);
  }
  return leaseFrame;
}

export function reportWorkEffectResult(
  ctx: DurableWorkEffectLeaseContext,
  request: ReportWorkEffectResultRequest,
): ReportWorkEffectResultResponse {
  const requestBytes = canonicalProtoBytes(ReportWorkEffectResultRequestSchema, request);
  const transaction = ctx.database.transaction(() => {
    const row = ctx.database.query(
      `SELECT state, lease, invocation, completion_request, completion_response
       FROM work_effect_leases WHERE execution_lease_uid = ?`,
    ).get(request.executionLeaseUid) as {
      state: number;
      lease: SQLiteBlob;
      invocation: SQLiteBlob;
      completion_request: SQLiteBlob | null;
      completion_response: SQLiteBlob | null;
    } | null;
    if (row === null) {
      throw new DurableLedgerInvariantError("Work ExecutionLease is missing");
    }
    if (row.state === ExecutionLeaseState.COMPLETED) {
      if (
        row.completion_request === null || row.completion_response === null ||
        !bytesEqual(row.completion_request, requestBytes)
      ) {
        throw new DurableLedgerInvariantError("Work effect completion replay conflicts");
      }
      return {
        response: decodeStoredCanonical(
          ReportWorkEffectResultResponseSchema,
          row.completion_response,
          "stored Work effect response is invalid",
        ),
        boardEnvelopes: [] as EventEnvelope[],
        spaceUid: undefined as string | undefined,
      };
    }
    if (row.state !== ExecutionLeaseState.CONSUMED || request.result === undefined) {
      throw new DurableLedgerInvariantError("Work ExecutionLease is not CONSUMED");
    }
    const lease = decodeStoredCanonical(
      ExecutionLeaseSchema,
      row.lease,
      "stored Work ExecutionLease is invalid",
    );
    const invocation = decodeStoredCanonical(
      WorkEffectInvocationSchema,
      row.invocation,
      "stored Work effect invocation is invalid",
    );
    if (
      request.idempotencyKey !== `complete:${lease.executionLeaseUid}` ||
      request.workAttemptUid !== lease.workAttemptUid ||
      request.phase !== invocation.phase
    ) {
      throw new DurableLedgerInvariantError("Work effect completion binding mismatch");
    }
    const attempt = readRequired(
      ctx.database,
      "work_attempts",
      "work_attempt_uid",
      request.workAttemptUid,
      WorkAttemptSchema,
    );
    const item = readWorkItemProjection(ctx.database, attempt.workItemUid);
    const previousAttemptState = attempt.state;
    const nowDate = ctx.clock();
    const now = timestamp(nowDate);
    if (invocation.phase === WorkEffectPhase.PRECHECK) {
      if (attempt.state !== WorkAttemptState.PRECHECKING) {
        throw new DurableLedgerInvariantError("Work precheck is no longer active");
      }
      attempt.precheckResult = request.result;
      const decision = classifyPrecheckResult(request.result, ctx.workStorageLimits);
      if (decision.outcome === "continue") {
        attempt.state = WorkAttemptState.PENDING;
      } else if (decision.outcome === "skip") {
        attempt.state = WorkAttemptState.SKIPPED;
        attempt.skipReason = decision.skipReason;
        attempt.terminalAt = clone(TimestampSchema, now);
      } else {
        attempt.state = WorkAttemptState.FAILED;
        attempt.terminalError = decision.terminalError;
        attempt.terminalAt = clone(TimestampSchema, now);
      }
    } else {
      if (attempt.state !== WorkAttemptState.VERIFYING || item.verification === undefined) {
        throw new DurableLedgerInvariantError("Work verification is no longer active");
      }
      const commandResults = [
        ...(attempt.verificationResult?.commandResults ?? []),
        request.result,
      ];
      const decision = classifyVerificationProgress(
        commandResults,
        item.verification.commands.length,
        ctx.workStorageLimits,
      );
      attempt.verificationResult = create(VerificationResultSchema, {
        commandResults,
        passed: decision.outcome === "succeeded",
      });
      if (decision.outcome === "succeeded") {
        attempt.state = WorkAttemptState.SUCCEEDED;
        attempt.terminalAt = clone(TimestampSchema, now);
      } else if (decision.outcome === "failed") {
        attempt.state = WorkAttemptState.FAILED;
        attempt.terminalError = decision.terminalError;
        attempt.terminalAt = clone(TimestampSchema, now);
      }
    }
    attempt.updatedAt = clone(TimestampSchema, now);
    updateWorkAttemptProjectionInsideTransaction(ctx.database, attempt, previousAttemptState);
    const boardEnvelopes = [
      appendWorkAttemptSystemBoardEventInsideTransaction(
        ctx.database,
        ctx.boardEventMaxFrameBytes,
        attempt,
        nowDate,
      ),
    ];
    if (
      attempt.state === WorkAttemptState.SKIPPED ||
      attempt.state === WorkAttemptState.FAILED ||
      attempt.state === WorkAttemptState.SUCCEEDED
    ) {
      item.state = attempt.state === WorkAttemptState.SUCCEEDED && item.schedule === undefined
        ? WorkItemState.COMPLETED
        : WorkItemState.ACTIVE;
      item.updatedAt = clone(TimestampSchema, now);
      item.revisionCount += 1n;
      item.terminalAt = item.state === WorkItemState.COMPLETED
        ? clone(TimestampSchema, now)
        : undefined;
      item.cancelReason = undefined;
      updateWorkItemProjectionInsideTransaction(ctx.database, item);
      boardEnvelopes.push(
        appendWorkItemSystemBoardEventInsideTransaction(
          ctx.database,
          ctx.boardEventMaxFrameBytes,
          item,
          nowDate,
        ),
      );
    }
    const response = create(ReportWorkEffectResultResponseSchema, { attempt });
    const completed = ctx.database.query(
      `UPDATE work_effect_leases
       SET state = ?, completed_at = ?, completion_request = ?, completion_response = ?
       WHERE execution_lease_uid = ? AND state = ?`,
    ).run(
      ExecutionLeaseState.COMPLETED,
      canonicalProtoBytes(TimestampSchema, now),
      requestBytes,
      canonicalProtoBytes(ReportWorkEffectResultResponseSchema, response),
      lease.executionLeaseUid,
      ExecutionLeaseState.CONSUMED,
    );
    if (completed.changes !== 1) {
      throw new DurableLedgerInvariantError("Work effect completion CAS lost");
    }
    return { response, boardEnvelopes, spaceUid: attempt.spaceUid };
  });
  const result = transaction.immediate();
  if (result.spaceUid !== undefined && result.boardEnvelopes.length > 0) {
    ctx.publishBoardCommit(result.spaceUid, result.boardEnvelopes);
  }
  return result.response;
}

export function recordWorkEffectExecutionFailure(
  ctx: DurableWorkEffectLeaseContext,
  executionLeaseUid: string,
  reason: string,
): WorkAttempt {
  if (reason.length === 0 || reason.length > 256) {
    throw new DurableLedgerInvariantError("Work effect failure reason is invalid");
  }
  const transaction = ctx.database.transaction(() => {
    const row = ctx.database.query(
      `SELECT state, lease, invocation FROM work_effect_leases
       WHERE execution_lease_uid = ?`,
    ).get(executionLeaseUid) as {
      state: number;
      lease: SQLiteBlob;
      invocation: SQLiteBlob;
    } | null;
    if (row === null) {
      throw new DurableLedgerInvariantError("Work ExecutionLease is missing");
    }
    const lease = decodeStoredCanonical(
      ExecutionLeaseSchema,
      row.lease,
      "stored Work ExecutionLease is invalid",
    );
    const invocation = decodeStoredCanonical(
      WorkEffectInvocationSchema,
      row.invocation,
      "stored Work effect invocation is invalid",
    );
    if (
      row.state === ExecutionLeaseState.COMPLETED ||
      row.state === ExecutionLeaseState.REVOKED ||
      row.state === ExecutionLeaseState.EXPIRED
    ) {
      return {
        attempt: readRequired(
          ctx.database,
          "work_attempts",
          "work_attempt_uid",
          lease.workAttemptUid!,
          WorkAttemptSchema,
        ),
        boardEnvelopes: [] as EventEnvelope[],
      };
    }
    if (
      row.state !== ExecutionLeaseState.ISSUED &&
      row.state !== ExecutionLeaseState.CONSUMED
    ) {
      throw new DurableLedgerInvariantError("Work ExecutionLease is already interrupted");
    }
    const attempt = readRequired(
      ctx.database,
      "work_attempts",
      "work_attempt_uid",
      lease.workAttemptUid!,
      WorkAttemptSchema,
    );
    const item = readWorkItemProjection(ctx.database, attempt.workItemUid);
    const prior = attempt.state;
    const atDate = ctx.clock();
    const at = timestamp(atDate);
    if (invocation.phase === WorkEffectPhase.PRECHECK) {
      if (attempt.state !== WorkAttemptState.PRECHECKING) {
        throw new DurableLedgerInvariantError("Work precheck failure lost its attempt");
      }
      attempt.state = WorkAttemptState.SKIPPED;
      attempt.skipReason = WorkSkipReason.WORKER_UNAVAILABLE;
    } else {
      if (attempt.state !== WorkAttemptState.VERIFYING) {
        throw new DurableLedgerInvariantError("Work verification failure lost its attempt");
      }
      attempt.state = WorkAttemptState.FAILED;
      attempt.terminalError = create(ErrorSchema, {
        code: ErrorCode.UNAVAILABLE,
        message: `Work verification Worker failed: ${reason}`,
        retryable: false,
      });
    }
    attempt.updatedAt = clone(TimestampSchema, at);
    attempt.terminalAt = clone(TimestampSchema, at);
    updateWorkAttemptProjectionInsideTransaction(ctx.database, attempt, prior);
    item.state = WorkItemState.ACTIVE;
    item.updatedAt = clone(TimestampSchema, at);
    item.revisionCount += 1n;
    item.terminalAt = undefined;
    item.cancelReason = undefined;
    updateWorkItemProjectionInsideTransaction(ctx.database, item);
    const changed = ctx.database.query(
      `UPDATE work_effect_leases SET state = ?
       WHERE execution_lease_uid = ? AND state = ?`,
    ).run(ExecutionLeaseState.REVOKED, executionLeaseUid, row.state);
    if (changed.changes !== 1) {
      throw new DurableLedgerInvariantError("Work effect interruption CAS lost");
    }
    return {
      attempt,
      boardEnvelopes: [
        appendWorkAttemptSystemBoardEventInsideTransaction(
          ctx.database,
          ctx.boardEventMaxFrameBytes,
          attempt,
          atDate,
        ),
        appendWorkItemSystemBoardEventInsideTransaction(
          ctx.database,
          ctx.boardEventMaxFrameBytes,
          item,
          atDate,
        ),
      ],
    };
  });
  const result = transaction.immediate();
  if (result.boardEnvelopes.length > 0) {
    ctx.publishBoardCommit(result.attempt.spaceUid, result.boardEnvelopes);
  }
  return result.attempt;
}
