

import type {
  Dispatch,
  Thread,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  CreateThreadResponse,
  CreateDispatchResponse,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import type {
  VoiceCall,
} from "../../sdk/ts/src/gen/spaces/v1/voice_types_pb.ts";

import type {
  AnswerAskRequest,
  AnswerAskResponse,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import type {
  EventEnvelope,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";

import type {
  Participant,
  Space,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import type {
  DeleteSpaceResponse,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";

import {
  lgcAdvanceAttentionSequenceInsideTransaction,
  lgcAttentionSequence,
  lgcBoardEventMaxFrameBytes,
  lgcBoardStreamBoundary,
  lgcCreateThreadIdempotencyResult,
  lgcDeleteSpaceIdempotencyResult,
  lgcDeleteSpaceIdempotent,
  lgcDispatchIdempotencyResult,
  lgcFindDispatch,
  lgcFindSpace,
  lgcFindThread,
  lgcFindVoiceCall,
  lgcFindVoiceCallByCaptureIdentity,
  lgcListAgentSessionAttentionSources,
  lgcListSpaces,
  lgcParticipantInSpace,
  lgcReplayAcceptedBoardSubscriptionPage,
  lgcReplayBoardPage,
  lgcReplayVoiceRouteAnswer,
  lgcThreadsAt,
  lgcVoiceRouteAnswerContext,
  lgcVoiceStorageLimits,
} from "./durable-ledger-ctx.ts";

import type {
  DurableAgentSessionAttentionSource,
  DurableIdempotencyKey,
  DurableStreamBoundary,
  IdempotentSpaceDeletionResult,
  VoiceRouteAnswerContext,
  VoiceStorageLimits,
} from "./durable-space-ledger.ts";

import {
  lg3CtxValue,
  type lg3Ctx,
} from "./z-durable-ledger-ops2-group0.ts";

export function lg3BoardEventMaxFrameBytes(
  ctx: lg3Ctx,

): number | undefined {
    return lgcBoardEventMaxFrameBytes(lg3CtxValue(ctx));
  }

export function lg3VoiceStorageLimits(
  ctx: lg3Ctx,

): VoiceStorageLimits {
    return lgcVoiceStorageLimits(lg3CtxValue(ctx));
  }

export function lg3ReplayVoiceRouteAnswer(
  ctx: lg3Ctx,
  request: AnswerAskRequest,
  principalUid: string,
): AnswerAskResponse | undefined {
    return lgcReplayVoiceRouteAnswer(lg3CtxValue(ctx), request, principalUid);
  }

export function lg3VoiceRouteAnswerContext(
  ctx: lg3Ctx,
  askUid: string,
  optionKey: string,
): VoiceRouteAnswerContext | undefined {
    return lgcVoiceRouteAnswerContext(lg3CtxValue(ctx), askUid, optionKey);
  }

export function lg3FindVoiceCall(
  ctx: lg3Ctx,
  callUid: string,
): VoiceCall | undefined {
    return lgcFindVoiceCall(lg3CtxValue(ctx), callUid);
  }

export function lg3FindVoiceCallByCaptureIdentity(
  ctx: lg3Ctx,
  principalUid: string,
  originatingClientUid: string,
  captureIdempotencyKey: string,
): VoiceCall | undefined {
    return lgcFindVoiceCallByCaptureIdentity(lg3CtxValue(ctx), principalUid, originatingClientUid, captureIdempotencyKey);
  }

export function lg3DispatchIdempotencyResult(
  ctx: lg3Ctx,
  idempotency: DurableIdempotencyKey,
): CreateDispatchResponse | undefined {
    return lgcDispatchIdempotencyResult(lg3CtxValue(ctx), idempotency);
  }

export function lg3CreateThreadIdempotencyResult(
  ctx: lg3Ctx,
  idempotency: DurableIdempotencyKey,
): CreateThreadResponse | undefined {
    return lgcCreateThreadIdempotencyResult(lg3CtxValue(ctx), idempotency);
  }

export function lg3DeleteSpaceIdempotencyResult(
  ctx: lg3Ctx,
  idempotency: DurableIdempotencyKey,
): DeleteSpaceResponse | undefined {
    return lgcDeleteSpaceIdempotencyResult(lg3CtxValue(ctx), idempotency);
  }

export function lg3DeleteSpaceIdempotent(
  ctx: lg3Ctx,
  spaceUid: string,
  deletedAt: Date,
  idempotency: DurableIdempotencyKey,
): IdempotentSpaceDeletionResult {
    return lgcDeleteSpaceIdempotent(lg3CtxValue(ctx), spaceUid, deletedAt, idempotency);
  }

export function lg3ListAgentSessionAttentionSources(
  ctx: lg3Ctx,
  spaceUid: string,
): readonly DurableAgentSessionAttentionSource[] {
    return lgcListAgentSessionAttentionSources(lg3CtxValue(ctx), spaceUid);
  }

export function lg3AttentionSequence(
  ctx: lg3Ctx,

): bigint {
    return lgcAttentionSequence(lg3CtxValue(ctx));
  }

export function lg3BoardStreamBoundary(
  ctx: lg3Ctx,
  spaceUid: string,
): DurableStreamBoundary {
    return lgcBoardStreamBoundary(lg3CtxValue(ctx), spaceUid);
  }

export function lg3ReplayBoardPage(
  ctx: lg3Ctx,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
    return lgcReplayBoardPage(lg3CtxValue(ctx), spaceUid, fromSequence, limit, throughSequence);
  }

export function lg3ReplayAcceptedBoardSubscriptionPage(
  ctx: lg3Ctx,
  spaceUid: string,
  fromSequence: bigint,
  limit: number,
  throughSequence?: bigint,
): readonly EventEnvelope[] {
    return lgcReplayAcceptedBoardSubscriptionPage(lg3CtxValue(ctx), spaceUid, fromSequence, limit, throughSequence);
  }

export function lg3FindSpace(
  ctx: lg3Ctx,
  spaceUid: string,
): Space | undefined {
    return lgcFindSpace(lg3CtxValue(ctx), spaceUid);
  }

export function lg3ListSpaces(
  ctx: lg3Ctx,

): readonly Space[] {
    return lgcListSpaces(lg3CtxValue(ctx));
  }

export function lg3ParticipantInSpace(
  ctx: lg3Ctx,
  spaceUid: string,
  participantUid: string,
): Participant | undefined {
    return lgcParticipantInSpace(lg3CtxValue(ctx), spaceUid, participantUid);
  }

export function lg3FindThread(
  ctx: lg3Ctx,
  threadUid: string,
): Thread | undefined {
    return lgcFindThread(lg3CtxValue(ctx), threadUid);
  }

export function lg3ThreadsAt(
  ctx: lg3Ctx,
  spaceUid: string,
  sequence: bigint,
): readonly Thread[] {
    return lgcThreadsAt(lg3CtxValue(ctx), spaceUid, sequence);
  }

export function lg3FindDispatch(
  ctx: lg3Ctx,
  dispatchUid: string,
): Dispatch | undefined {
    return lgcFindDispatch(lg3CtxValue(ctx), dispatchUid);
  }

export function lg3AdvanceAttentionSequenceInsideTransaction(
  ctx: lg3Ctx,

): bigint {
    return lgcAdvanceAttentionSequenceInsideTransaction(lg3CtxValue(ctx));
  }
