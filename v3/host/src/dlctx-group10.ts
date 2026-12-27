
import {
  fromBinary,
} from "@bufbuild/protobuf";

import type {
  Dispatch,
  Thread,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  CreateThreadResponse,
  CreateDispatchResponse,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";

import {
  DispatchSchema,
  ThreadSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import {
  encodeSequence,
  requireUID,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  readOptional,
} from "./durable-space-ledger-kernel.ts";

import {
  ledgerAttentionSequence,
  ledgerBoardEventMaxFrameBytes,
  ledgerBoardStreamBoundary,
  ledgerCreateThreadIdempotencyResult,
  ledgerDispatchIdempotencyResult,
  ledgerListAgentSessionAttentionSources,
  ledgerReplayAcceptedBoardSubscriptionPage,
  ledgerReplayBoardPage,
} from "./durable-ledger-api.ts";
import {
  MAX_UINT64,
} from "./bridge-service-support.ts";
import type {
  SQLiteBlob,
} from "./durable-host-security-utils.ts";
import type {
  DurableAgentSessionAttentionSource,
  DurableIdempotencyKey,
  DurableStreamBoundary,
} from "./durable-space-ledger.ts";
import {
  MAX_ASSIGNABLE_SEQUENCE,
} from "./durable-space-ledger.ts";

import {
  lgcFindSpace,
} from "./dlctx-group9.ts";
import {
  lgcLastSequence,
  type lgcCtx,
} from "./dlctx-misc.ts";

export function lgcBoardEventMaxFrameBytes(
  ctx: lgcCtx,

): number | undefined {
    return ledgerBoardEventMaxFrameBytes(ctx.database, ctx.boardEventMaxFrameBytes);
  }

export function lgcDispatchIdempotencyResult(
  ctx: lgcCtx,
  idempotency: DurableIdempotencyKey,
): CreateDispatchResponse | undefined {
    return ledgerDispatchIdempotencyResult(ctx.database, idempotency);
  }

export function lgcCreateThreadIdempotencyResult(
  ctx: lgcCtx,
  idempotency: DurableIdempotencyKey,
): CreateThreadResponse | undefined {
    return ledgerCreateThreadIdempotencyResult(ctx.database, idempotency);
  }

export function lgcListAgentSessionAttentionSources(
  ctx: lgcCtx,
  spaceUid: string,
): readonly DurableAgentSessionAttentionSource[] {
    return ledgerListAgentSessionAttentionSources(ctx.database, spaceUid);
  }

export function lgcAttentionSequence(
  ctx: lgcCtx,

): bigint {
    return ledgerAttentionSequence(ctx.database);
  }

export function lgcBoardStreamBoundary(
  ctx: lgcCtx,
  spaceUid: string,
): DurableStreamBoundary {
    return ledgerBoardStreamBoundary(ctx.database, spaceUid);
  }

export function lgcReplayBoardPage(
  ctx: lgcCtx,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
    return ledgerReplayBoardPage(ctx.database, spaceUid, fromSequence, limit, throughSequence);
  }

export function lgcReplayAcceptedBoardSubscriptionPage(
  ctx: lgcCtx,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
    return ledgerReplayAcceptedBoardSubscriptionPage(ctx.database, spaceUid, fromSequence, limit, throughSequence);
  }

export function lgcFindThread(
  ctx: lgcCtx,
  threadUid: string,
): Thread | undefined {
    const thread = readOptional(ctx.database, "threads", "thread_uid", threadUid, ThreadSchema);
    return thread !== undefined && lgcFindSpace(ctx, thread.spaceUid) !== undefined
      ? thread
      : undefined;
  }

export function lgcThreadsAt(
  ctx: lgcCtx,
  spaceUid: string,
  sequence: bigint,
): readonly Thread[] {
    requireUID(spaceUid, "space_uid");
    if (sequence < 0n || sequence > MAX_UINT64) {
      throw new DurableLedgerInvariantError("snapshot sequence is outside uint64 range");
    }
    const lastSequence = lgcLastSequence(ctx, spaceUid);
    if (sequence > lastSequence) {
      throw new DurableLedgerInvariantError(
        "snapshot sequence is newer than the retained Space ledger");
    }
    const rows = ctx.database
      .query(
        "SELECT message FROM thread_versions WHERE space_uid = ? AND valid_from_seq <= ? AND (valid_to_seq IS NULL OR valid_to_seq > ?) ORDER BY thread_uid")
      .all(spaceUid, encodeSequence(sequence), encodeSequence(sequence)) as Array<{
        message: SQLiteBlob;
      }>;
    return rows.map(({ message }) => fromBinary(ThreadSchema, message));
  }

export function lgcFindDispatch(
  ctx: lgcCtx,
  dispatchUid: string,
): Dispatch | undefined {
    const dispatch = readOptional(ctx.database, 
      "dispatches",
      "dispatch_uid",
      dispatchUid,
      DispatchSchema);
    return dispatch !== undefined && lgcFindSpace(ctx, dispatch.spaceUid) !== undefined
      ? dispatch
      : undefined;
  }

export function lgcAdvanceAttentionSequenceInsideTransaction(
  ctx: lgcCtx,

): bigint {
    const current = lgcAttentionSequence(ctx);
    if (current >= MAX_ASSIGNABLE_SEQUENCE) {
      throw new DurableLedgerInvariantError("Attention sequence is exhausted");
    }
    const sequence = current + 1n;
    ctx.database
      .query("UPDATE attention_state SET last_seq = ? WHERE singleton = 1")
      .run(encodeSequence(sequence));
    return sequence;
  }
