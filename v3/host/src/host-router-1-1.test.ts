import { describe, expect, test } from "bun:test";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  AnswerCommitMode,
  AskKind,
  AskOptionSchema,
  AskRaisedEventSchema,
  AskResolutionSchema,
  AskAnswerSchema,
  AskSchema,
  AskState,
  SpaceLedgerEventSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  HostWorkerExecutionError,
} from "./host-worker-execution-coordinator.ts";
import type {
  HostAskAnswerController,
} from "./host-router.ts";
import {
  admitHostedAgent,
  authenticate,
  createSpaceRequest,
  deferredValue,
  enableAskCapability,
  fixture,
  request,
  successPayload,
  timestamp,
  uid,
} from "./host-router-helpers.ts";

describe("DurableHostRouter", () => {
test("awaits the generic AnswerAsk controller after authorization", async () => {
    const values = fixture();
    enableAskCapability(values);
    const answer = deferredValue<MessageShape<typeof AnswerAskResponseSchema>>();
    const answerCalls: Array<{
      input: MessageShape<typeof AnswerAskRequestSchema>;
      actor: Parameters<HostAskAnswerController["answerAsk"]>[1];
      signal: AbortSignal;
    }> = [];
    const controller: HostAskAnswerController = {
      answerAsk(input, actor, signal) {
        answerCalls.push({ input, actor, signal });
        return answer.promise;
      },
    };
    try {
      const { connection, welcome } = authenticate(
        { ...values.configuration, askAnswerController: controller },
        values.pair.privateKey,
      );
      const space = anyUnpack(
        successPayload(connection.handleRequest(
          createSpaceRequest(uid("req", 988)),
        )),
        CreateSpaceResponseSchema,
      )!.space!;
      const asker = admitHostedAgent(values.repository, space.spaceUid, 988);
      const askUid = uid("ask", 988);
      const pendingAsk = create(AskSchema, {
        askUid,
        spaceUid: space.spaceUid,
        threadUid: space.defaultThreadUid,
        askingParticipantUid: asker.participantUid,
        kind: AskKind.QUESTION,
        state: AskState.PENDING,
        prompt: "Choose",
        options: [create(AskOptionSchema, {
          optionKey: "continue",
          label: "Continue",
        })],
        commitMode: AnswerCommitMode.IN_PLACE,
        createdAt: timestamp(),
      });
      values.repository.append(space.spaceUid, {
        participantUid: asker.participantUid,
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "askRaised",
            value: create(AskRaisedEventSchema, { ask: pendingAsk }),
          },
        }),
      });
      const input = create(AnswerAskRequestSchema, {
        askUid,
        selectedOptionKey: "continue",
        idempotencyKey: "generic-answer",
      });

      values.authorization.deniedSpaceUids.add(space.spaceUid);
      const denied = await connection.dispatchRequest(request(
        uid("req", 989),
        "spaces.v1.AskService.AnswerAsk",
        AnswerAskRequestSchema,
        input,
      ), new AbortController().signal);
      expect(
        denied.response.result.case === "error"
          ? denied.response.result.value.code
          : undefined,
      ).toBe(ErrorCode.PERMISSION_DENIED);
      expect(answerCalls).toEqual([]);

      values.authorization.deniedSpaceUids.delete(space.spaceUid);
      const preAborted = new AbortController();
      preAborted.abort();
      const cancelled = await connection.dispatchRequest(request(
        uid("req", 990),
        "spaces.v1.AskService.AnswerAsk",
        AnswerAskRequestSchema,
        input,
      ), preAborted.signal);
      expect(
        cancelled.response.result.case === "error"
          ? cancelled.response.result.value
          : undefined,
      ).toMatchObject({
        code: ErrorCode.CANCELLED,
        message: "AnswerAsk request was cancelled",
      });
      expect(answerCalls).toEqual([]);

      const controllerAbort = new AbortController();
      const routed = connection.dispatchRequest(request(
        uid("req", 991),
        "spaces.v1.AskService.AnswerAsk",
        AnswerAskRequestSchema,
        input,
      ), controllerAbort.signal);
      await Promise.resolve();
      expect(answerCalls).toEqual([{
        input,
        actor: {
          sessionUid: welcome.sessionUid,
          principalUid: values.principal.principalUid,
          participantUid: values.participant.participantUid,
        },
        signal: controllerAbort.signal,
      }]);
      expect(
        connection.handleRequest(request(
          uid("req", 992),
          "spaces.v1.AskService.AnswerAsk",
          AnswerAskRequestSchema,
          { ...input, idempotencyKey: "sync-answer" },
        )).response.result,
      ).toMatchObject({
        case: "error",
        value: {
          code: ErrorCode.CAPABILITY_UNAVAILABLE,
          message: "AnswerAsk requires asynchronous request dispatch",
        },
      });
      const finalAsk = clone(AskSchema, pendingAsk);
      finalAsk.state = AskState.ANSWERED;
      finalAsk.resolution = create(AskResolutionSchema, {
        outcome: {
          case: "answer",
          value: create(AskAnswerSchema, {
            selectedOptionKey: "continue",
            answeringParticipantUid: values.participant.participantUid,
          }),
        },
        resolvedAt: timestamp(1n),
      });
      answer.resolve(create(AnswerAskResponseSchema, { ask: finalAsk }));
      const response = await routed;
      expect(
        response.response.result.case === "payload"
          ? anyUnpack(
            response.response.result.value,
            AnswerAskResponseSchema,
          )?.ask
          : undefined,
      ).toEqual(finalAsk);
      expect(answerCalls).toHaveLength(1);

      controller.answerAsk = () =>
        create(AnswerAskResponseSchema, { ask: pendingAsk });
      const inconsistent = await connection.dispatchRequest(request(
        uid("req", 993),
        "spaces.v1.AskService.AnswerAsk",
        AnswerAskRequestSchema,
        { ...input, idempotencyKey: "inconsistent-answer" },
      ), new AbortController().signal);
      expect(
        inconsistent.response.result.case === "error"
          ? inconsistent.response.result.value
          : undefined,
      ).toMatchObject({
        code: ErrorCode.INTERNAL,
        message: "AnswerAsk runtime returned inconsistent final truth",
      });

      controller.answerAsk = () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        return Promise.reject(error);
      };
      const aborted = await connection.dispatchRequest(request(
        uid("req", 994),
        "spaces.v1.AskService.AnswerAsk",
        AnswerAskRequestSchema,
        { ...input, idempotencyKey: "aborted-answer" },
      ), new AbortController().signal);
      expect(
        aborted.response.result.case === "error"
          ? aborted.response.result.value
          : undefined,
      ).toMatchObject({
        code: ErrorCode.CANCELLED,
        message: "AnswerAsk request was cancelled",
      });

      controller.answerAsk = () => {
        throw new HostWorkerExecutionError(
          "AGENT_TURN_ASK_EXECUTION_UNAVAILABLE",
        );
      };
      const unavailable = await connection.dispatchRequest(request(
        uid("req", 995),
        "spaces.v1.AskService.AnswerAsk",
        AnswerAskRequestSchema,
        { ...input, idempotencyKey: "unavailable-answer" },
      ), new AbortController().signal);
      expect(
        unavailable.response.result.case === "error"
          ? unavailable.response.result.value
          : undefined,
      ).toMatchObject({
        code: ErrorCode.UNAVAILABLE,
        message: "Agent-Turn AnswerAsk delivery is unavailable",
        retryable: true,
      });
    } finally {
      values.repository.close();
    }
  });
});
