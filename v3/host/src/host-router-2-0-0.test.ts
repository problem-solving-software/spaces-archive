import { describe, expect, test } from "bun:test";
import {
  create,
} from "@bufbuild/protobuf";
import {
  anyUnpack,
} from "@bufbuild/protobuf/wkt";
import {
  AnswerCommitMode,
  AskAlreadyResolvedSchema,
  AskKind,
  AskOptionSchema,
  AskRaisedEventSchema,
  AskSchema,
  AskState,
  BudgetDetailSchema,
  BudgetExceededSchema,
  DispatchStatusChangedSchema,
  DispatchStatus,
  GrantLevel as GrantLevelValue,
  SpaceLedgerEventSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateDispatchResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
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
  admitHostedAgent,
  authenticate,
  createDispatchRequest,
  createSpaceRequest,
  enableAskCapability,
  fixture,
  request,
  successPayload,
  timestamp,
  uid,
} from "./host-router-helpers.ts";

describe("DurableHostRouter", () => {
test("answers a scoped Budget Ask with grant-before-replay privacy and exact errors", () => {
    const values = fixture();
    enableAskCapability(values);
    try {
      const { connection } = authenticate(
        values.configuration,
        values.pair.privateKey,
      );
      const space = anyUnpack(
        successPayload(connection.handleRequest(
          createSpaceRequest(uid("req", 980)),
        )),
        CreateSpaceResponseSchema,
      )!.space!;
      const first = admitHostedAgent(values.repository, space.spaceUid, 980);
      const second = admitHostedAgent(values.repository, space.spaceUid, 981);
      const dispatch = anyUnpack(
        successPayload(connection.handleRequest(createDispatchRequest(
          uid("req", 981),
          space.spaceUid,
          space.defaultThreadUid,
          [first.participantUid, second.participantUid],
        ))),
        CreateDispatchResponseSchema,
      )!.dispatch!;
      const askUid = uid("ask", 982);
      values.repository.append(space.spaceUid, {
        participantUid: first.participantUid,
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "askRaised",
            value: create(AskRaisedEventSchema, {
              ask: create(AskSchema, {
                askUid,
                spaceUid: space.spaceUid,
                askingParticipantUid: first.participantUid,
                threadUid: space.defaultThreadUid,
                dispatchUid: dispatch.dispatchUid,
                kind: AskKind.BUDGET,
                state: AskState.PENDING,
                prompt: "Approve budget?",
                options: [create(AskOptionSchema, {
                  optionKey: "deny",
                  label: "Deny",
                  destructive: true,
                })],
                allowsFreeText: false,
                commitMode: AnswerCommitMode.FORK_RESUME,
                detail: {
                  case: "budget",
                  value: create(BudgetDetailSchema, {
                    dispatchUid: dispatch.dispatchUid,
                    exceeded: create(BudgetExceededSchema, {
                      dispatchUid: dispatch.dispatchUid,
                      askUid,
                    }),
                  }),
                },
                createdAt: timestamp(),
              }),
            }),
          },
        }),
      });
      values.repository.append(space.spaceUid, {
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "dispatchStatusChanged",
            value: create(DispatchStatusChangedSchema, {
              dispatchUid: dispatch.dispatchUid,
              status: DispatchStatus.BLOCKED,
              targets: dispatch.targets,
              askUid,
            }),
          },
        }),
      });
      const answer = (requestUid: string, idempotencyKey: string) =>
        connection.handleRequest(request(
          requestUid,
          "spaces.v1.AskService.AnswerAsk",
          AnswerAskRequestSchema,
          create(AnswerAskRequestSchema, {
            askUid,
            selectedOptionKey: "deny",
            idempotencyKey,
          }),
        ));
      const before = values.repository.lastSequence(space.spaceUid);

      const unknownGrantCount = values.authorization.requests.length;
      const unknown = connection.handleRequest(request(
        uid("req", 982),
        "spaces.v1.AskService.AnswerAsk",
        AnswerAskRequestSchema,
        create(AnswerAskRequestSchema, {
          askUid: uid("ask", 999),
          selectedOptionKey: "deny",
          idempotencyKey: "unknown-ask",
        }),
      ));
      expect(unknown.response.result.case === "error"
        ? unknown.response.result.value.code
        : undefined).toBe(ErrorCode.NOT_FOUND);
      expect(values.authorization.requests).toHaveLength(unknownGrantCount);

      values.authorization.deniedSpaceUids.add(space.spaceUid);
      const denied = answer(uid("req", 983), "deny-budget");
      expect(denied.response.result.case === "error"
        ? denied.response.result.value.code
        : undefined).toBe(ErrorCode.PERMISSION_DENIED);
      expect(values.repository.lastSequence(space.spaceUid)).toBe(before);
      expect(values.repository.snapshot(space.spaceUid).asks[0]?.state)
        .toBe(AskState.PENDING);
      values.authorization.deniedSpaceUids.delete(space.spaceUid);

      const accepted = answer(uid("req", 984), "deny-budget");
      const response = accepted.response.result.case === "payload"
        ? anyUnpack(
          accepted.response.result.value,
          AnswerAskResponseSchema,
        )
        : undefined;
      expect(response?.ask?.state).toBe(AskState.ANSWERED);
      expect(
        response?.ask?.resolution?.outcome.case === "answer"
          ? response.ask.resolution.outcome.value.answeringParticipantUid
          : undefined,
      ).toBe(values.participant.participantUid);
      expect(values.repository.lastSequence(space.spaceUid)).toBe(before + 3n);
      expect(values.repository.findDispatch(dispatch.dispatchUid)?.status)
        .toBe(DispatchStatus.FAILED);
      expect(
        values.repository.replay(space.spaceUid, before + 1n)
          .map((envelope) => envelope.participantUid),
      ).toEqual([
        values.participant.participantUid,
        values.participant.participantUid,
        values.participant.participantUid,
      ]);
      expect(values.authorization.requests.at(-1)).toEqual(
        expect.objectContaining({
          participantUid: values.participant.participantUid,
          capability: "core.asks",
          level: GrantLevelValue.WRITE,
          scope: { spaceUid: space.spaceUid },
        }),
      );

      const replay = answer(uid("req", 985), "deny-budget");
      expect(
        replay.response.result.case === "payload"
          ? anyUnpack(replay.response.result.value, AnswerAskResponseSchema)
          : undefined,
      ).toEqual(response);
      expect(values.repository.lastSequence(space.spaceUid)).toBe(before + 3n);

      const conflict = connection.handleRequest(request(
        uid("req", 986),
        "spaces.v1.AskService.AnswerAsk",
        AnswerAskRequestSchema,
        create(AnswerAskRequestSchema, {
          askUid,
          selectedOptionKey: "approve_once",
          idempotencyKey: "deny-budget",
        }),
      ));
      expect(conflict.response.result.case === "error"
        ? conflict.response.result.value.code
        : undefined).toBe(ErrorCode.INVALID_ARGUMENT);

      const terminal = answer(uid("req", 987), "late-denial");
      const terminalError = terminal.response.result.case === "error"
        ? terminal.response.result.value
        : undefined;
      expect(terminalError?.code).toBe(ErrorCode.FAILED_PRECONDITION);
      expect(
        terminalError?.details[0] === undefined
          ? undefined
          : anyUnpack(
            terminalError.details[0],
            AskAlreadyResolvedSchema,
          )?.ask?.state,
      ).toBe(AskState.ANSWERED);

      values.authorization.deniedSpaceUids.add(space.spaceUid);
      const deniedReplay = answer(uid("req", 988), "deny-budget");
      expect(deniedReplay.response.result.case === "error"
        ? deniedReplay.response.result.value.code
        : undefined).toBe(ErrorCode.PERMISSION_DENIED);
      expect(values.repository.lastSequence(space.spaceUid)).toBe(before + 3n);
    } finally {
      values.repository.close();
    }
  });
});
