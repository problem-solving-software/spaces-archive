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
  ApprovalDetailSchema,
  AskCancellationSchema,
  AskExpiryBehavior,
  AskKind,
  AskOptionSchema,
  AskRaisedEventSchema,
  AskResolutionSchema,
  AskAnswerSchema,
  AskSchema,
  AskState,
  EvaluateGrantRequestSchema,
  GrantApprovalSchema,
  GrantLevel as GrantLevelValue,
  SpaceLedgerEventSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  AnswerAskRequestSchema,
  AnswerAskResponseSchema,
  CancelAskRequestSchema,
  CancelAskResponseSchema,
  RaiseAskRequestSchema,
  RaiseAskResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  CreateSpaceResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/resources_pb.ts";
import {
  DurableAskCapacityError,
} from "./durable-space-ledger.ts";
import {
  DurableWireAskController,
} from "./durable-wire-ask-controller.ts";
import type {
  HostGrantAskAnswerController,
  HostAskMutationController,
  HostRouterConfiguration,
} from "./host-router.ts";
import {
  HostAskMutationUnavailableError,
} from "./host-router.ts";
import {
  admitHostedAgent,
  authenticate,
  createSpaceRequest,
  databasePath,
  enableAskCapability,
  fixture,
  request,
  successPayload,
  timestamp,
  uid,
} from "./host-router-helpers.ts";

describe("DurableHostRouter", () => {
test("routes Grant AnswerAsk only through its source-first controller", () => {
    const values = fixture();
    enableAskCapability(values);
    try {
      const { connection } = authenticate(
        values.configuration,
        values.pair.privateKey,
      );
      const space = anyUnpack(
        successPayload(connection.handleRequest(
          createSpaceRequest(uid("req", 972)),
        )),
        CreateSpaceResponseSchema,
      )!.space!;
      const asker = admitHostedAgent(
        values.repository,
        space.spaceUid,
        972,
      );
      const askUid = uid("ask", 972);
      const pendingAsk = create(AskSchema, {
        askUid,
        spaceUid: space.spaceUid,
        askingParticipantUid: asker.participantUid,
        threadUid: space.defaultThreadUid,
        kind: AskKind.APPROVAL,
        state: AskState.PENDING,
        prompt: "Allow this Work action?",
        options: [create(AskOptionSchema, {
          optionKey: "allow_once",
          label: "Allow once",
        })],
        allowsFreeText: false,
        timeoutMs: 60_000n,
        expiryBehavior: AskExpiryBehavior.FAIL,
        expiresAt: timestamp(60n),
        commitMode: AnswerCommitMode.FORK_RESUME,
        detail: {
          case: "approval",
          value: create(ApprovalDetailSchema, {
            approval: {
              case: "grant",
              value: create(GrantApprovalSchema, {
                context: create(EvaluateGrantRequestSchema, {
                  principalUid: asker.principalUid!,
                  participantUid: asker.participantUid,
                  capability: "profile.work/1",
                  level: GrantLevelValue.EXECUTE,
                  spaceUid: space.spaceUid,
                }),
                capabilityDescription: "Run this Work item",
                challengeNonce: new Uint8Array(32).fill(0x72),
              }),
            },
          }),
        },
        createdAt: timestamp(),
      });
      values.repository.append(space.spaceUid, {
        participantUid: asker.participantUid,
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "askRaised",
            value: create(AskRaisedEventSchema, {
              ask: pendingAsk,
            }),
          },
        }),
      });
      const before = values.repository.lastSequence(space.spaceUid);
      const routed = connection.handleRequest(request(
        uid("req", 973),
        "spaces.v1.AskService.AnswerAsk",
        AnswerAskRequestSchema,
        create(AnswerAskRequestSchema, {
          askUid,
          selectedOptionKey: "allow_once",
          idempotencyKey: "fenced-grant-answer",
        }),
      ));
      expect(routed.response.result.case === "error"
        ? routed.response.result.value
        : undefined).toMatchObject({
        code: ErrorCode.CAPABILITY_UNAVAILABLE,
        message: "Grant AnswerAsk runtime is unavailable",
      });
      expect(values.repository.lastSequence(space.spaceUid)).toBe(before);
      expect(values.repository.findAsk(askUid)?.state).toBe(AskState.PENDING);

      let allocationCalls = 0;
      const expiryEvents: string[] = [];
      let observedActor:
        Parameters<HostGrantAskAnswerController["answerGrantAsk"]>[1] |
          undefined;
      const controller: HostGrantAskAnswerController = {
        answerGrantAsk(input, actor, allocateGrantUid) {
          expect(input.askUid).toBe(askUid);
          observedActor = actor;
          expect(allocateGrantUid()).toMatch(/^grt_/);
          allocationCalls += 1;
          const answered = clone(AskSchema, pendingAsk);
          answered.state = AskState.ANSWERED;
          answered.resolution = create(AskResolutionSchema, {
            outcome: {
              case: "answer",
              value: create(AskAnswerSchema, {
                selectedOptionKey: input.selectedOptionKey,
                answeringParticipantUid: actor.participantUid,
                committedMode: AnswerCommitMode.FORK_RESUME,
              }),
            },
            resolvedAt: timestamp(1n),
          });
          return {
            response: create(AnswerAskResponseSchema, { ask: answered }),
            envelopes: [],
            grantAuditEnvelopes: [],
            replayed: false,
            grantExpiry: {
              grantAuditEnvelopes: [],
              expiredGrantUids: [],
              leaseCutoffs: [],
              recoverySuccessorCutoffs: [],
              pendingGenerationTeardowns: [],
            },
          };
        },
      };
      const { connection: routedConnection } = authenticate(
        {
          ...values.configuration,
          grantAskAnswerController: controller,
          grantExpiryController: {
            adoptGrantExpiry() {
              expiryEvents.push("adopt");
            },
            async deliverGrantExpiry() {
              expiryEvents.push("deliver");
              return [];
            },
          },
        },
        values.pair.privateKey,
      );
      const answered = routedConnection.handleRequest(request(
        uid("req", 974),
        "spaces.v1.AskService.AnswerAsk",
        AnswerAskRequestSchema,
        create(AnswerAskRequestSchema, {
          askUid,
          selectedOptionKey: "allow_once",
          idempotencyKey: "routed-grant-answer",
        }),
      ));
      expect(
        anyUnpack(
          successPayload(answered),
          AnswerAskResponseSchema,
        )?.ask?.state,
      ).toBe(AskState.ANSWERED);
      expect(observedActor).toMatchObject({
        principalUid: values.principal.principalUid,
        participantUid: values.participant.participantUid,
      });
      expect(allocationCalls).toBe(1);
      expect(expiryEvents).toEqual(["adopt"]);
      answered.afterResponse?.();
      expect(expiryEvents).toEqual(["adopt", "deliver"]);
    } finally {
      values.repository.close();
    }
  });

test("recognizes RaiseAsk and CancelAsk while their runtime controller is absent", () => {
    const values = fixture();
    enableAskCapability(values);
    try {
      const { connection } = authenticate(
        values.configuration,
        values.pair.privateKey,
      );
      const space = anyUnpack(
        successPayload(connection.handleRequest(
          createSpaceRequest(uid("req", 974)),
        )),
        CreateSpaceResponseSchema,
      )!.space!;
      const raised = connection.handleRequest(request(
        uid("req", 975),
        "spaces.v1.AskService.RaiseAsk",
        RaiseAskRequestSchema,
        create(RaiseAskRequestSchema, {
          spaceUid: space.spaceUid,
          threadUid: space.defaultThreadUid,
          kind: AskKind.QUESTION,
          prompt: "Continue?",
          allowsFreeText: true,
          commitMode: AnswerCommitMode.FORK_RESUME,
          idempotencyKey: "missing-raise-controller",
        }),
      ));
      expect(
        raised.response.result.case === "error"
          ? raised.response.result.value
          : undefined,
      ).toMatchObject({
        code: ErrorCode.CAPABILITY_UNAVAILABLE,
        message: "RaiseAsk runtime is unavailable",
      });
      expect(values.authorization.requests.at(-1)).toMatchObject({
        capability: "core.asks",
        level: GrantLevelValue.WRITE,
        scope: { spaceUid: space.spaceUid },
      });

      const askUid = uid("ask", 974);
      values.repository.append(space.spaceUid, {
        participantUid: values.participant.participantUid,
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "askRaised",
            value: create(AskRaisedEventSchema, {
              ask: create(AskSchema, {
                askUid,
                spaceUid: space.spaceUid,
                threadUid: space.defaultThreadUid,
                askingParticipantUid: values.participant.participantUid,
                kind: AskKind.QUESTION,
                state: AskState.PENDING,
                prompt: "Cancel?",
                allowsFreeText: true,
                commitMode: AnswerCommitMode.FORK_RESUME,
                createdAt: timestamp(),
              }),
            }),
          },
        }),
      });
      const cancelled = connection.handleRequest(request(
        uid("req", 976),
        "spaces.v1.AskService.CancelAsk",
        CancelAskRequestSchema,
        create(CancelAskRequestSchema, {
          askUid,
          reason: "superseded",
          supersededByAskUid: uid("ask", 975),
          idempotencyKey: "missing-cancel-controller",
        }),
      ));
      expect(
        cancelled.response.result.case === "error"
          ? cancelled.response.result.value
          : undefined,
      ).toMatchObject({
        code: ErrorCode.CAPABILITY_UNAVAILABLE,
        message: "CancelAsk runtime is unavailable",
      });
    } finally {
      values.repository.close();
    }
  });

test("routes Ask mutations only after scoped authorization with session-derived actors", () => {
    const values = fixture();
    enableAskCapability(values);
    const raiseActors:
      Parameters<HostAskMutationController["raiseAsk"]>[1][] = [];
    const cancelActors:
      Parameters<HostAskMutationController["cancelAsk"]>[1][] = [];
    let allocationCalls = 0;
    let cancelCalls = 0;
    let raisedAsk: MessageShape<typeof AskSchema> | undefined;
    let raiseError: Error | undefined;
    let cancelError: Error | undefined;
    const controller: HostAskMutationController = {
      raiseAsk(input, actor, allocateAskUid) {
        if (raiseError !== undefined) throw raiseError;
        raiseActors.push(actor);
        allocationCalls += 1;
        raisedAsk = create(AskSchema, {
          askUid: allocateAskUid(),
          spaceUid: input.spaceUid,
          threadUid: input.threadUid,
          askingParticipantUid: actor.participantUid,
          kind: input.kind,
          state: AskState.PENDING,
          prompt: input.prompt,
          body: input.body,
          options: input.options,
          allowsFreeText: input.allowsFreeText,
          commitMode: input.commitMode,
          createdAt: timestamp(),
          raisedSeq: 1n,
        });
        return create(RaiseAskResponseSchema, { ask: raisedAsk });
      },
      cancelAsk(input, actor) {
        if (cancelError !== undefined) throw cancelError;
        cancelActors.push(actor);
        cancelCalls += 1;
        const ask = clone(AskSchema, raisedAsk!);
        ask.state = AskState.CANCELLED;
        ask.resolution = create(AskResolutionSchema, {
          outcome: {
            case: "cancellation",
            value: create(AskCancellationSchema, {
              reason: input.reason,
              supersededByAskUid: input.supersededByAskUid,
            }),
          },
          resolvedAt: timestamp(1n),
        });
        return create(CancelAskResponseSchema, { ask });
      },
      answerAsk() {
        throw new Error("unreachable");
      },
    };
    try {
      const { connection, welcome } = authenticate(
        { ...values.configuration, askMutationController: controller },
        values.pair.privateKey,
      );
      const space = anyUnpack(
        successPayload(connection.handleRequest(
          createSpaceRequest(uid("req", 977)),
        )),
        CreateSpaceResponseSchema,
      )!.space!;
      const raise = create(RaiseAskRequestSchema, {
        spaceUid: space.spaceUid,
        threadUid: space.defaultThreadUid,
        kind: AskKind.QUESTION,
        prompt: "Choose a path",
        options: [create(AskOptionSchema, {
          optionKey: "continue",
          label: "Continue",
        })],
        commitMode: AnswerCommitMode.FORK_RESUME,
        idempotencyKey: "routed-raise",
      });

      values.authorization.deniedSpaceUids.add(space.spaceUid);
      const deniedRaise = connection.handleRequest(request(
        uid("req", 978),
        "spaces.v1.AskService.RaiseAsk",
        RaiseAskRequestSchema,
        raise,
      ));
      expect(
        deniedRaise.response.result.case === "error" &&
          deniedRaise.response.result.value.code,
      ).toBe(ErrorCode.PERMISSION_DENIED);
      expect(allocationCalls).toBe(0);
      expect(raiseActors).toEqual([]);

      values.authorization.deniedSpaceUids.delete(space.spaceUid);
      const raised = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 979),
          "spaces.v1.AskService.RaiseAsk",
          RaiseAskRequestSchema,
          raise,
        ))),
        RaiseAskResponseSchema,
      )!.ask!;
      expect(raised.askUid.startsWith("ask_")).toBe(true);
      expect(raised.askingParticipantUid)
        .toBe(values.participant.participantUid);
      expect(raiseActors).toEqual([{
        sessionUid: welcome.sessionUid,
        principalUid: values.principal.principalUid,
        participantUid: values.participant.participantUid,
      }]);
      expect(allocationCalls).toBe(1);

      const unknownCancel = connection.handleRequest(request(
        uid("req", 980),
        "spaces.v1.AskService.CancelAsk",
        CancelAskRequestSchema,
        create(CancelAskRequestSchema, {
          askUid: uid("ask", 999),
          reason: "superseded",
          supersededByAskUid: raised.askUid,
          idempotencyKey: "unknown-cancel",
        }),
      ));
      expect(
        unknownCancel.response.result.case === "error" &&
          unknownCancel.response.result.value.code,
      ).toBe(ErrorCode.NOT_FOUND);
      expect(cancelCalls).toBe(0);

      values.repository.append(space.spaceUid, {
        participantUid: values.participant.participantUid,
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "askRaised",
            value: create(AskRaisedEventSchema, { ask: raised }),
          },
        }),
      });
      values.authorization.deniedSpaceUids.add(space.spaceUid);
      const cancel = create(CancelAskRequestSchema, {
        askUid: raised.askUid,
        reason: "superseded",
        supersededByAskUid: uid("ask", 998),
        idempotencyKey: "routed-cancel",
      });
      const deniedCancel = connection.handleRequest(request(
        uid("req", 981),
        "spaces.v1.AskService.CancelAsk",
        CancelAskRequestSchema,
        cancel,
      ));
      expect(
        deniedCancel.response.result.case === "error" &&
          deniedCancel.response.result.value.code,
      ).toBe(ErrorCode.PERMISSION_DENIED);
      expect(cancelCalls).toBe(0);

      values.authorization.deniedSpaceUids.delete(space.spaceUid);
      const cancelled = anyUnpack(
        successPayload(connection.handleRequest(request(
          uid("req", 982),
          "spaces.v1.AskService.CancelAsk",
          CancelAskRequestSchema,
          cancel,
        ))),
        CancelAskResponseSchema,
      )!.ask!;
      expect(cancelled.state).toBe(AskState.CANCELLED);
      expect(cancelActors).toEqual(raiseActors);
      expect(cancelCalls).toBe(1);

      raiseError = new DurableAskCapacityError(
        "max_pending_asks_per_space",
        100,
        space.spaceUid,
      );
      const exhausted = connection.handleRequest(request(
        uid("req", 983),
        "spaces.v1.AskService.RaiseAsk",
        RaiseAskRequestSchema,
        { ...raise, idempotencyKey: "capacity-error" },
      ));
      expect(
        exhausted.response.result.case === "error"
          ? exhausted.response.result.value
          : undefined,
      ).toMatchObject({
        code: ErrorCode.RESOURCE_EXHAUSTED,
        retryable: false,
      });

      cancelError = new HostAskMutationUnavailableError();
      const unavailable = connection.handleRequest(request(
        uid("req", 984),
        "spaces.v1.AskService.CancelAsk",
        CancelAskRequestSchema,
        { ...cancel, idempotencyKey: "controller-unavailable" },
      ));
      expect(
        unavailable.response.result.case === "error"
          ? unavailable.response.result.value
          : undefined,
      ).toMatchObject({
        code: ErrorCode.UNAVAILABLE,
        retryable: true,
      });
    } finally {
      values.repository.close();
    }
  });

test("routes durable wire Raise, Answer, and Cancel by immutable owner", async () => {
    const path = databasePath();
    const owner = fixture(path, 1);
    const answerer = fixture(path, 20);
    enableAskCapability(owner);
    enableAskCapability(answerer);
    const ownerController = new DurableWireAskController(owner.repository);
    const answererController = new DurableWireAskController(answerer.repository);
    let workerAnswerCalls = 0;
    let askAllocations = 0;
    const ownerUid = owner.configuration.uid;
    const ownerConfiguration: HostRouterConfiguration = {
      ...owner.configuration,
      uid: (prefix: Parameters<HostRouterConfiguration["uid"]>[0]) => {
        if (prefix === "ask") askAllocations += 1;
        return ownerUid(prefix);
      },
      askMutationController: ownerController,
    };
    const answererConfiguration: HostRouterConfiguration = {
      ...answerer.configuration,
      askMutationController: answererController,
      askAnswerController: {
        answerAsk() {
          workerAnswerCalls += 1;
          throw new Error("wire Ask must not enter the Worker owner");
        },
      },
    };
    try {
      const { connection: ownerConnection } = authenticate(
        ownerConfiguration,
        owner.pair.privateKey,
      );
      const space = anyUnpack(
        successPayload(ownerConnection.handleRequest(
          createSpaceRequest(uid("req", 981)),
        )),
        CreateSpaceResponseSchema,
      )!.space!;
      owner.repository.admitParticipant(
        space.spaceUid,
        answerer.participant,
      );
      const raiseRequest = request(
        uid("req", 982),
        "spaces.v1.AskService.RaiseAsk",
        RaiseAskRequestSchema,
        create(RaiseAskRequestSchema, {
          spaceUid: space.spaceUid,
          threadUid: space.defaultThreadUid,
          kind: AskKind.CONFIRMATION,
          prompt: "Continue?",
          options: [create(AskOptionSchema, {
            optionKey: "continue",
            label: "Continue",
          })],
          expiryBehavior: AskExpiryBehavior.FAIL,
          commitMode: AnswerCommitMode.FORK_RESUME,
          idempotencyKey: "wire-raise",
        }),
      );
      const raised = anyUnpack(
        successPayload(ownerConnection.handleRequest(raiseRequest)),
        RaiseAskResponseSchema,
      )!.ask!;
      expect(owner.repository.wireAskOwner(raised.askUid)).toMatchObject({
        principalUid: owner.principal.principalUid,
        participantUid: owner.participant.participantUid,
      });
      expect(askAllocations).toBe(1);
      expect(
        anyUnpack(
          successPayload(ownerConnection.handleRequest(request(
            uid("req", 983),
            "spaces.v1.AskService.RaiseAsk",
            RaiseAskRequestSchema,
            create(RaiseAskRequestSchema, {
              spaceUid: space.spaceUid,
              threadUid: space.defaultThreadUid,
              kind: AskKind.CONFIRMATION,
              prompt: "Continue?",
              options: [create(AskOptionSchema, {
                optionKey: "continue",
                label: "Continue",
              })],
              expiryBehavior: AskExpiryBehavior.FAIL,
              commitMode: AnswerCommitMode.FORK_RESUME,
              idempotencyKey: "wire-raise",
            }),
          ))),
          RaiseAskResponseSchema,
        )?.ask?.askUid,
      ).toBe(raised.askUid);
      expect(askAllocations).toBe(1);

      const { connection: answererConnection } = authenticate(
        answererConfiguration,
        answerer.pair.privateKey,
      );
      const answeredRouted = await answererConnection.dispatchRequest(
        request(
          uid("req", 984),
          "spaces.v1.AskService.AnswerAsk",
          AnswerAskRequestSchema,
          create(AnswerAskRequestSchema, {
            askUid: raised.askUid,
            selectedOptionKey: "continue",
            idempotencyKey: "wire-answer",
          }),
        ),
        new AbortController().signal,
      );
      expect(
        answeredRouted.response.result.case === "payload"
          ? anyUnpack(
            answeredRouted.response.result.value,
            AnswerAskResponseSchema,
          )?.ask?.state
          : undefined,
      ).toBe(AskState.ANSWERED);
      expect(workerAnswerCalls).toBe(0);

      const secondRaised = anyUnpack(
        successPayload(ownerConnection.handleRequest(request(
          uid("req", 985),
          "spaces.v1.AskService.RaiseAsk",
          RaiseAskRequestSchema,
          create(RaiseAskRequestSchema, {
            spaceUid: space.spaceUid,
            threadUid: space.defaultThreadUid,
            kind: AskKind.INPUT,
            prompt: "Anything else?",
            allowsFreeText: true,
            expiryBehavior: AskExpiryBehavior.FAIL,
            commitMode: AnswerCommitMode.FORK_RESUME,
            idempotencyKey: "wire-raise-cancel",
          }),
        ))),
        RaiseAskResponseSchema,
      )!.ask!;
      const cancelled = anyUnpack(
        successPayload(ownerConnection.handleRequest(request(
          uid("req", 986),
          "spaces.v1.AskService.CancelAsk",
          CancelAskRequestSchema,
          create(CancelAskRequestSchema, {
            askUid: secondRaised.askUid,
            reason: "withdrawn",
            idempotencyKey: "wire-cancel",
          }),
        ))),
        CancelAskResponseSchema,
      )!.ask!;
      expect(cancelled.state).toBe(AskState.CANCELLED);
    } finally {
      answerer.repository.close();
      owner.repository.close();
    }
  });
});
