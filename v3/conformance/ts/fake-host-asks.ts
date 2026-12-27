import { clone, create } from "@bufbuild/protobuf";
import {
  AnswerCommitMode,
  AskAnswerSchema,
  AskCancellationSchema,
  AskResolutionSchema,
  AskSchema,
  AskState,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
  CancelAskRequestSchema,
  CancelAskResponseSchema,
  GetAskRequestSchema,
  GetAskResponseSchema,
  ListAsksRequestSchema,
  ListAsksResponseSchema,
  RaiseAskRequestSchema,
  RaiseAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { FakeHostConversation } from "./fake-host-conversation.ts";
import {
  deterministicTimestamp,
  protocolError,
} from "./fake-host-session.ts";

export class FakeHostAsks extends FakeHostConversation {
  protected raiseAsk(input: ReturnType<typeof create<typeof RaiseAskRequestSchema>>) {
    const thread = this.threads.get(input.threadUid);
    if (thread?.spaceUid !== input.spaceUid) {
      return protocolError(ErrorCode.INVALID_ARGUMENT, "Space and Thread must exist and match");
    }
    if (input.idempotencyKey === "" || input.prompt.trim() === "" ||
      input.commitMode !== AnswerCommitMode.FORK_RESUME ||
      (input.options.length === 0 && !input.allowsFreeText) ||
      new Set(input.options.map((option) => option.optionKey)).size !== input.options.length ||
      input.options.some((option) => option.optionKey === "" || option.label === "")) {
      return protocolError(ErrorCode.INVALID_ARGUMENT, "invalid RaiseAsk input");
    }
    const requestBytes = canonicalProtoBytes(RaiseAskRequestSchema, input);
    const replay = this.askRaiseRequests.get(input.idempotencyKey);
    if (replay !== undefined) {
      if (!Buffer.from(replay[0]).equals(Buffer.from(requestBytes))) {
        return protocolError(ErrorCode.INVALID_ARGUMENT,
          "idempotency_key was already used with a different request");
      }
      return create(RaiseAskResponseSchema, { ask: clone(AskSchema, replay[1]) });
    }
    const pendingCount = [...this.asks.values()].filter((ask) =>
      ask.spaceUid === input.spaceUid && ask.state === AskState.PENDING).length;
    if (pendingCount >= 100) {
      return protocolError(ErrorCode.RESOURCE_EXHAUSTED, "pending Ask cap reached");
    }
    const ask = create(AskSchema, {
      askUid: this.nextUid("ask"),
      spaceUid: input.spaceUid,
      threadUid: input.threadUid,
      askingParticipantUid: this.creatorParticipant.participantUid,
      turnUid: input.turnUid,
      dispatchUid: input.dispatchUid,
      kind: input.kind,
      state: AskState.PENDING,
      prompt: input.prompt,
      body: input.body,
      options: input.options,
      allowsFreeText: input.allowsFreeText,
      defaultOptionKey: input.defaultOptionKey,
      timeoutMs: input.timeoutMs,
      expiryBehavior: input.expiryBehavior,
      commitMode: input.commitMode,
      createdAt: deterministicTimestamp(this.uidCounter),
      raisedSeq: BigInt(this.ledgers.get(input.spaceUid)?.length ?? 0) + 1n,
    });
    this.asks.set(ask.askUid, ask);
    this.askRaiseRequests.set(input.idempotencyKey,
      [requestBytes, clone(AskSchema, ask)]);
    return create(RaiseAskResponseSchema, { ask: clone(AskSchema, ask) });
  }

  protected answerAsk(input: ReturnType<typeof create<typeof AnswerAskRequestSchema>>) {
    const requestBytes = canonicalProtoBytes(AnswerAskRequestSchema, input);
    const replay = this.askAnswerRequests.get(input.idempotencyKey);
    if (replay !== undefined) {
      if (!Buffer.from(replay[0]).equals(Buffer.from(requestBytes))) {
        return protocolError(ErrorCode.INVALID_ARGUMENT,
          "idempotency_key was already used with a different request");
      }
      return create(AnswerAskResponseSchema, { ask: clone(AskSchema, replay[1]) });
    }
    const ask = this.asks.get(input.askUid);
    if (ask === undefined) return protocolError(ErrorCode.NOT_FOUND, "Ask does not exist");
    if (ask.state !== AskState.PENDING) {
      return protocolError(ErrorCode.FAILED_PRECONDITION, "Ask is already resolved");
    }
    const option = input.selectedOptionKey;
    if ((option === undefined && input.text === undefined) ||
      (option !== undefined && !ask.options.some((candidate) =>
        candidate.optionKey === option))) {
      return protocolError(ErrorCode.INVALID_ARGUMENT, "selected option is invalid");
    }
    ask.state = AskState.ANSWERED;
    ask.resolution = create(AskResolutionSchema, {
      outcome: {
        case: "answer",
        value: create(AskAnswerSchema, {
          selectedOptionKey: option,
          text: input.text,
          answeringParticipantUid: this.creatorParticipant.participantUid,
          committedMode: AnswerCommitMode.FORK_RESUME,
        }),
      },
      resolvedAt: deterministicTimestamp(this.uidCounter + 1n),
    });
    this.askAnswerRequests.set(input.idempotencyKey,
      [requestBytes, clone(AskSchema, ask)]);
    return create(AnswerAskResponseSchema, { ask: clone(AskSchema, ask) });
  }

  protected cancelAsk(input: ReturnType<typeof create<typeof CancelAskRequestSchema>>) {
    const requestBytes = canonicalProtoBytes(CancelAskRequestSchema, input);
    const replay = this.askCancelRequests.get(input.idempotencyKey);
    if (replay !== undefined) {
      if (!Buffer.from(replay[0]).equals(Buffer.from(requestBytes))) {
        return protocolError(ErrorCode.INVALID_ARGUMENT,
          "idempotency_key was already used with a different request");
      }
      return create(CancelAskResponseSchema, { ask: clone(AskSchema, replay[1]) });
    }
    const ask = this.asks.get(input.askUid);
    if (ask === undefined) return protocolError(ErrorCode.NOT_FOUND, "Ask does not exist");
    if (ask.state !== AskState.PENDING) {
      return protocolError(ErrorCode.FAILED_PRECONDITION, "Ask is already resolved");
    }
    if (input.idempotencyKey === "" || input.reason === "") {
      return protocolError(ErrorCode.INVALID_ARGUMENT, "cancel reason and key are required");
    }
    ask.state = AskState.CANCELLED;
    ask.resolution = create(AskResolutionSchema, {
      outcome: {
        case: "cancellation",
        value: create(AskCancellationSchema, {
          reason: input.reason,
          supersededByAskUid: input.supersededByAskUid,
        }),
      },
      resolvedAt: deterministicTimestamp(this.uidCounter + 1n),
    });
    this.askCancelRequests.set(input.idempotencyKey,
      [requestBytes, clone(AskSchema, ask)]);
    return create(CancelAskResponseSchema, { ask: clone(AskSchema, ask) });
  }

  protected getAsk(input: ReturnType<typeof create<typeof GetAskRequestSchema>>) {
    const ask = this.asks.get(input.askUid);
    return ask === undefined
      ? protocolError(ErrorCode.NOT_FOUND, "Ask does not exist")
      : create(GetAskResponseSchema, { ask: clone(AskSchema, ask) });
  }

  protected listAsks(input: ReturnType<typeof create<typeof ListAsksRequestSchema>>) {
    const states = input.states.length === 0 ? [AskState.PENDING] : input.states;
    const limit = input.limit === 0 ? 100 : input.limit;
    if (limit > 100) return protocolError(ErrorCode.INVALID_ARGUMENT, "Ask limit exceeds maximum");
    const asks = [...this.asks.values()].filter((ask) =>
      (input.spaceUids.length === 0 || input.spaceUids.includes(ask.spaceUid)) &&
      states.includes(ask.state)).slice(0, limit);
    return create(ListAsksResponseSchema, { asks });
  }
}
