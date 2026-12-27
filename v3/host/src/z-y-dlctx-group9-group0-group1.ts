
import type {
  VoiceCall,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";
import type {
  AnswerAskRequest,
  AnswerAskResponse,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  decodeStoredCanonical,
  requireMessage,
  requireTypedUID,
  requireUID,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";
import {
  idempotencyRow,
} from "./durable-space-ledger-kernel.ts";
import {
  requireMatchingIdempotency,
} from "./durable-ledger-ops.ts";
import {
  ledgerFindVoiceCall,
  ledgerFindVoiceCallByCaptureIdentity,
  ledgerVoiceRouteAnswerContext,
  ledgerVoiceStorageLimits,
} from "./durable-ledger-api.ts";

import type {
  DurableIdempotencyKey,
  VoiceRouteAnswerContext,
  VoiceStorageLimits,
} from "./durable-space-ledger.ts";

import {
  lgcVoiceRouteAskOwner,
} from "./dlctx-group7.ts";
import {
  type lgcCtx,
} from "./dlctx-misc.ts";

export function lgcVoiceStorageLimits(
  ctx: lgcCtx,

): VoiceStorageLimits {
    return ledgerVoiceStorageLimits(ctx.database, ctx.voiceStorageLimits);
  }

export function lgcReplayVoiceRouteAnswer(
  ctx: lgcCtx,
  request: AnswerAskRequest,
  principalUid: string,
): AnswerAskResponse | undefined {
    requireTypedUID(request.askUid, "ask", "Voice route Ask ask_uid");
    requireTypedUID(principalUid, "pri", "Voice route answer principal_uid");
    requireUID(request.idempotencyKey, "Voice route AnswerAsk idempotency_key");
    const idempotency: DurableIdempotencyKey = {
      principalUid,
      method: AnswerAskRequestSchema.typeName,
      key: request.idempotencyKey,
      requestBytes: canonicalProtoBytes(AnswerAskRequestSchema, request),
    };
    const existing = idempotencyRow(ctx.database, idempotency);
    if (existing === null) return undefined;
    requireMatchingIdempotency(existing,
      idempotency,
      AnswerAskResponseSchema.typeName);
    const response = decodeStoredCanonical(
      AnswerAskResponseSchema,
      existing.result,
      "stored Voice route AnswerAsk response is invalid");
    const ask = requireMessage(response.ask, "stored Voice route AnswerAsk response Ask");
    if (ask.askUid !== request.askUid || !lgcVoiceRouteAskOwner(ctx, ask.askUid)) {
      throw new DurableLedgerInvariantError(
        "stored Voice route AnswerAsk ownership is inconsistent");
    }
    return response;
  }

export function lgcVoiceRouteAnswerContext(
  ctx: lgcCtx,
  askUid: string,
  optionKey: string,
): VoiceRouteAnswerContext | undefined {
    return ledgerVoiceRouteAnswerContext(ctx.database, askUid, optionKey);
  }

export function lgcFindVoiceCall(
  ctx: lgcCtx,
  callUid: string,
): VoiceCall | undefined {
    return ledgerFindVoiceCall(ctx.database, callUid);
  }

export function lgcFindVoiceCallByCaptureIdentity(
  ctx: lgcCtx,
  principalUid: string,
  originatingClientUid: string,
  captureIdempotencyKey: string,
): VoiceCall | undefined {
    return ledgerFindVoiceCallByCaptureIdentity(ctx.database, principalUid, originatingClientUid, captureIdempotencyKey);
  }
