import { describe, expect, test } from "bun:test";
import {
  AcknowledgeAgentTurnAskResolutionRequestSchema,
  AgentSessionState,
  AgentTurnAskIntentSchema,
  AgentTurnCompletionSchema,
  AnswerAskRequestSchema,
  AskExpiryBehavior,
  AskKind,
  AskOptionSchema,
  AskState,
  CompleteExecutionLeaseRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  ControlledAgentTurnAskRelay,
  DispatchStatus,
  DurableSpaceLedgerRepository,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  HostWorkerExecutionCoordinator,
  ManualDeadlineScheduler,
  NOW,
  NativeHostWorkerRelay,
  RequestAgentTurnAskRequestSchema,
  ScriptedRelay,
  TurnStatus,
  TurnUsageSchema,
  WorkerLeaseExchangeRequestSchema,
  WorkerLeaseExchangeResponseSchema,
  canonicalProtoBytes,
  create,
  createAgentTurnAskRuntime,
  deferred,
  encodeNativeWorkerAbsenceProof,
  exchangeRequest,
  fromBinary,
  materializedContext,
  openPrepared,
  projection,
  requireCompletedResult,
  session,
  sha256,
  signedLease,
  waitForCondition,
  type MessageShape,
  type WorkerRelay,
} from "./host-worker-execution-test-support.ts";

describe("Host Worker execution Asks", () => {
test("proves every lost Ask candidate before the first recovery write", async () => {
    const candidates = [1n, 2n].map((workerGeneration) => ({
      askUid: `ask_${workerGeneration}`,
      executionLeaseUid: `exl_${workerGeneration}`,
      workerGeneration,
      runtimeBindingSha256: new Uint8Array(32).fill(Number(workerGeneration)),
    }));
    const recovered: string[] = [];
    const ledger = {
      listPendingAgentTurnAskSessionLossCandidates() {
        return candidates;
      },
      recoverAgentTurnAskSessionLoss(input: { readonly askUid: string }) {
        recovered.push(input.askUid);
        throw new Error("unexpected recovery write");
      },
      trustedNow() {
        return NOW;
      },
    } as unknown as DurableSpaceLedgerRepository;
    const relay = new NativeHostWorkerRelay({
      workerStart() {
        throw new Error("unreachable");
      },
      workerAdvance() {
        throw new Error("unreachable");
      },
      workerInterrupt() {
        throw new Error("unreachable");
      },
      workerFinish() {
        throw new Error("unreachable");
      },
      workerAbort() {
        throw new Error("unreachable");
      },
      workerProveAbsence(generation) {
        if (generation === 2n) throw new Error("WORKER_STILL_ACTIVE");
        return encodeNativeWorkerAbsenceProof(generation);
      },
    });
    const coordinator = new HostWorkerExecutionCoordinator(ledger, relay);

    await expect(coordinator.recoverLostAgentTurnAsksBeforePresence())
      .rejects.toThrow("WORKER_ABSENCE_PROOF_QUERY_FAILED");
    expect(recovered).toEqual([]);
  });

test("keeps generated Agent-Turn Ask exchange arms fail-closed before durable runtime activation", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const relay = new ScriptedRelay(
        exchangeRequest("consume", create(ConsumeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          workerRef: token.workerRef,
          nonce: token.nonce,
          hostSignature: token.hostSignature,
        })),
        canonicalProtoBytes(
          WorkerLeaseExchangeRequestSchema,
          create(WorkerLeaseExchangeRequestSchema, {
            request: {
              case: "requestAsk",
              value: create(RequestAgentTurnAskRequestSchema, {
                executionLeaseUid: token.executionLeaseUid,
                acknowledgedProgressSeq: 0n,
                intent: create(AgentTurnAskIntentSchema, {
                  kind: AskKind.QUESTION,
                  prompt: "Continue with the second pass?",
                  allowsFreeText: true,
                }),
                idempotencyKey: "ask-before-runtime-activation",
              }),
            },
          }),
        ),
      );
      expect(() => new HostWorkerExecutionCoordinator(
        repository,
        relay,
        {
          agentTurnAskRuntime: {
            allocateAskUid: () =>
              "ask_00000000000070008000000000000000",
          } as never,
        },
      )).toThrow("INVALID_AGENT_TURN_ASK_RUNTIME");

      await expect(
        new HostWorkerExecutionCoordinator(repository, relay).execute(
          canonicalProtoBytes(ExecutionLeaseSchema, token),
        ),
      ).rejects.toThrow("AGENT_TURN_ASK_EXECUTION_UNAVAILABLE");
      expect(relay.aborts).toBe(1);
      expect(repository.snapshot("spc_alpha").asks).toEqual([]);
      expect(projection(repository)).toMatchObject({
        turnStatus: TurnStatus.FAILED,
        dispatchStatus: DispatchStatus.FAILED,
        leaseState: ExecutionLeaseState.COMPLETED,
        sessionState: AgentSessionState.FAILED,
        sequence: 4n,
      });
    } finally {
      repository.close();
    }
  });

test("rejects public preparation without a live coordinator delivery slot", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(
        token,
        session(),
        materializedContext(),
      );
      const generation = repository.allocateExecutionLeaseWorkerGeneration(
        token.executionLeaseUid,
      );
      repository.consumeExecutionLease(
        create(ConsumeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          workerRef: token.workerRef,
          nonce: token.nonce,
          hostSignature: token.hostSignature,
        }),
      );
      const askUid = "ask_00000000000070008000000000000009";
      repository.raiseAgentTurnAsk({
        askUid,
        workerGeneration: generation,
        request: create(RequestAgentTurnAskRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          acknowledgedProgressSeq: 0n,
          intent: create(AgentTurnAskIntentSchema, {
            kind: AskKind.INPUT,
            prompt: "No volatile delivery slot survives",
            allowsFreeText: true,
          }),
          idempotencyKey: "worker-no-live-slot",
        }),
      });
      const coordinator = new HostWorkerExecutionCoordinator(
        repository,
        new ScriptedRelay(new Uint8Array(), new Uint8Array()),
      );
      await expect(coordinator.answerAsk(
        create(AnswerAskRequestSchema, {
          askUid,
          text: "must not prepare",
          idempotencyKey: "public-no-live-slot",
        }),
        {
          sessionUid: "ses_public_no_live_slot",
          principalUid: "pri_owner",
          participantUid: "prt_owner",
        },
        new AbortController().signal,
      )).rejects.toThrow("AGENT_TURN_ASK_EXECUTION_UNAVAILABLE");
      expect(repository.findAgentTurnAskPreparedResolution(askUid))
        .toBeUndefined();
      expect(repository.findAsk(askUid)?.state).toBe(AskState.PENDING);
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("delivers and acknowledges a production Agent-Turn Ask before resuming the Worker", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(
        token,
        session(),
        materializedContext(),
      );
      const acknowledgementFrame = deferred<Uint8Array>();
      const preparedDelivered =
        deferred<MessageShape<typeof WorkerLeaseExchangeResponseSchema>>();
      const acknowledgementDelivered =
        deferred<MessageShape<typeof WorkerLeaseExchangeResponseSchema>>();
      let advanceCount = 0;
      const completion = create(AgentTurnCompletionSchema, {
        terminalStatus: TurnStatus.COMPLETED,
        finalParts: [],
      });
      const relay: WorkerRelay = {
        start() {
          return exchangeRequest(
            "consume",
            create(ConsumeExecutionLeaseRequestSchema, {
              executionLeaseUid: token.executionLeaseUid,
              workerRef: token.workerRef,
              nonce: token.nonce,
              hostSignature: token.hostSignature,
            }),
          );
        },
        advance(_generation, body) {
          const response = fromBinary(
            WorkerLeaseExchangeResponseSchema,
            body,
          );
          advanceCount += 1;
          if (advanceCount === 1) {
            expect(response.response.case).toBe("consume");
            return canonicalProtoBytes(
              WorkerLeaseExchangeRequestSchema,
              create(WorkerLeaseExchangeRequestSchema, {
                request: {
                  case: "requestAsk",
                  value: create(RequestAgentTurnAskRequestSchema, {
                    executionLeaseUid: token.executionLeaseUid,
                    acknowledgedProgressSeq: 0n,
                    intent: create(AgentTurnAskIntentSchema, {
                      kind: AskKind.QUESTION,
                      prompt: "Continue with the verified path?",
                      allowsFreeText: true,
                    }),
                    idempotencyKey: "worker-coordinator-ask",
                  }),
                },
              }),
            );
          }
          if (advanceCount === 2) {
            preparedDelivered.resolve(response);
            return acknowledgementFrame.promise;
          }
          if (advanceCount === 3) {
            acknowledgementDelivered.resolve(response);
            return exchangeRequest(
              "complete",
              create(CompleteExecutionLeaseRequestSchema, {
                executionLeaseUid: token.executionLeaseUid,
                resultSha256: sha256(
                  canonicalProtoBytes(
                    AgentTurnCompletionSchema,
                    completion,
                  ),
                ),
                idempotencyKey: "completion-after-ask",
                agentTurn: completion,
                finalLeaseCumulativeUsage: create(TurnUsageSchema),
              }),
            );
          }
          throw new Error("unexpected Worker advance");
        },
        interrupt() {
          throw new Error("unreachable");
        },
        finish() {
          return new Uint8Array();
        },
        abort() {
          return new Uint8Array();
        },
      };
      const coordinator = new HostWorkerExecutionCoordinator(
        repository,
        relay,
        {
          agentTurnAskRuntime:
            createAgentTurnAskRuntime(() =>
              "ask_00000000000070008000000000000001"
            ),
        },
      );
      const execution = coordinator.execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      );
      await waitForCondition(() =>
        repository.findAsk("ask_00000000000070008000000000000001") !==
          undefined
      );
      expect(
        repository.findAsk("ask_00000000000070008000000000000001"),
      ).toMatchObject({
        state: AskState.PENDING,
      });
      expect(advanceCount).toBe(1);

      const answerRequest = create(AnswerAskRequestSchema, {
        askUid: "ask_00000000000070008000000000000001",
        text: "Continue",
        idempotencyKey: "public-coordinator-answer",
      });
      let answerSettled = false;
      const answer = coordinator.answerAsk(
        answerRequest,
        {
          sessionUid: "ses_public_coordinator",
          principalUid: "pri_owner",
          participantUid: "prt_owner",
          clientUid: "cli_public_coordinator",
        },
        new AbortController().signal,
      ).finally(() => {
        answerSettled = true;
      });
      const preparedResponse = await preparedDelivered.promise;
      expect(preparedResponse.response.case).toBe("requestAsk");
      const prepared = preparedResponse.response.case === "requestAsk"
        ? preparedResponse.response.value.preparedResolution
        : undefined;
      expect(prepared).toMatchObject({
        askUid: "ask_00000000000070008000000000000001",
        executionLeaseUid: token.executionLeaseUid,
        state: AskState.ANSWERED,
      });
      expect(answerSettled).toBe(false);
      expect(
        repository.findAsk("ask_00000000000070008000000000000001")
          ?.state,
      )
        .toBe(AskState.PENDING);

      acknowledgementFrame.resolve(canonicalProtoBytes(
        WorkerLeaseExchangeRequestSchema,
        create(WorkerLeaseExchangeRequestSchema, {
          request: {
            case: "acknowledgeAskResolution",
            value: create(AcknowledgeAgentTurnAskResolutionRequestSchema, {
              askUid: "ask_00000000000070008000000000000001",
              executionLeaseUid: token.executionLeaseUid,
              deliverySha256: prepared!.deliverySha256,
              idempotencyKey: "worker-coordinator-ask-ack",
            }),
          },
        }),
      ));
      const publicResponse = await answer;
      expect(publicResponse.ask).toMatchObject({
        askUid: "ask_00000000000070008000000000000001",
        state: AskState.ANSWERED,
      });
      expect((await acknowledgementDelivered.promise).response.case)
        .toBe("acknowledgeAskResolution");
      const result = await execution;
      requireCompletedResult(result);
      expect(result.completion.idempotencyKey).toBe("completion-after-ask");
      expect(advanceCount).toBe(3);
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("delivers an actorless default timeout exactly at the Ask deadline", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(
        token,
        session(),
        materializedContext(),
      );
      const scheduler = new ManualDeadlineScheduler(NOW);
      const relay = new ControlledAgentTurnAskRelay(
        token,
        create(AgentTurnAskIntentSchema, {
          kind: AskKind.QUESTION,
          prompt: "Choose before the exact boundary",
          options: [create(AskOptionSchema, {
            optionKey: "safe",
            label: "Safe",
          })],
          defaultOptionKey: "safe",
          timeoutMs: 1_000n,
          expiryBehavior: AskExpiryBehavior.RESOLVE_DEFAULT,
        }),
        "worker-timeout-ask",
        "completion-after-timeout",
      );
      const askUid = "ask_00000000000070008000000000000002";
      const coordinator = new HostWorkerExecutionCoordinator(
        repository,
        relay,
        {
          scheduler,
          agentTurnAskRuntime:
            createAgentTurnAskRuntime(() => askUid),
        },
      );
      const execution = coordinator.execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      );
      await waitForCondition(() => repository.findAsk(askUid) !== undefined);
      expect(relay.advanceCount).toBe(1);
      scheduler.advanceTo(new Date(NOW.getTime() + 999));
      await Promise.resolve();
      expect(relay.advanceCount).toBe(1);
      scheduler.advanceTo(new Date(NOW.getTime() + 1_000));
      const delivery = await relay.preparedDelivered.promise;
      const prepared = delivery.response.case === "requestAsk"
        ? delivery.response.value.preparedResolution
        : undefined;
      expect(prepared).toMatchObject({
        askUid,
        state: AskState.EXPIRED,
        resolution: {
          outcome: {
            case: "expiry",
            value: {
              appliedDefaultOptionKey: "safe",
              reason: "timeout",
            },
          },
        },
      });
      relay.acknowledge(
        askUid,
        prepared!.deliverySha256,
        "worker-timeout-ack",
      );
      expect((await relay.acknowledgementDelivered.promise).response.case)
        .toBe("acknowledgeAskResolution");
      requireCompletedResult(await execution);
      expect(repository.findAsk(askUid)).toMatchObject({
        state: AskState.EXPIRED,
        resolution: {
          outcome: { case: "expiry" },
        },
      });
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("redelivers a durable preparation under its canonical Ask UID on Worker replay", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(
        token,
        session(),
        materializedContext(),
      );
      const relay = new ControlledAgentTurnAskRelay(
        token,
        create(AgentTurnAskIntentSchema, {
          kind: AskKind.INPUT,
          prompt: "Replay this exact Ask request",
          allowsFreeText: true,
        }),
        "worker-replayed-ask",
        "completion-after-replayed-ask",
        true,
      );
      const askUid = "ask_00000000000070008000000000000006";
      let allocations = 0;
      const coordinator = new HostWorkerExecutionCoordinator(
        repository,
        relay,
        {
          agentTurnAskRuntime:
            createAgentTurnAskRuntime(() => {
              allocations += 1;
              return allocations === 1
                ? askUid
                : "ask_00000000000070008000000000000007";
            }),
        },
      );
      const execution = coordinator.execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      );
      await waitForCondition(() => repository.findAsk(askUid) !== undefined);
      const answer = coordinator.answerAsk(
        create(AnswerAskRequestSchema, {
          askUid,
          text: "stable",
          idempotencyKey: "public-replayed-answer",
        }),
        {
          sessionUid: "ses_public_replayed_answer",
          principalUid: "pri_owner",
          participantUid: "prt_owner",
        },
        new AbortController().signal,
      );
      const firstDelivery = await relay.preparedDelivered.promise;
      const firstPrepared = firstDelivery.response.case === "requestAsk"
        ? firstDelivery.response.value.preparedResolution
        : undefined;
      relay.acknowledge(
        askUid,
        firstPrepared!.deliverySha256,
        "worker-replayed-ask-ack",
      );
      expect((await answer).ask?.state).toBe(AskState.ANSWERED);
      const replayedDelivery = await relay.replayedPreparedDelivered.promise;
      expect(
        replayedDelivery.response.case === "requestAsk"
          ? replayedDelivery.response.value.preparedResolution
          : undefined,
      ).toEqual(firstPrepared);
      requireCompletedResult(await execution);
      expect(allocations).toBe(2);
      expect(repository.findAsk(
        "ask_00000000000070008000000000000007",
      )).toBeUndefined();
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("detaches an aborted public waiter without cancelling prepared delivery", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(
        token,
        session(),
        materializedContext(),
      );
      const relay = new ControlledAgentTurnAskRelay(
        token,
        create(AgentTurnAskIntentSchema, {
          kind: AskKind.INPUT,
          prompt: "Supply the bounded value",
          allowsFreeText: true,
        }),
        "worker-abort-ask",
        "completion-after-aborted-waiter",
      );
      const askUid = "ask_00000000000070008000000000000003";
      const coordinator = new HostWorkerExecutionCoordinator(
        repository,
        relay,
        {
          agentTurnAskRuntime:
            createAgentTurnAskRuntime(() => askUid),
        },
      );
      const execution = coordinator.execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      );
      await waitForCondition(() => repository.findAsk(askUid) !== undefined);
      const request = create(AnswerAskRequestSchema, {
        askUid,
        text: "bounded",
        idempotencyKey: "public-aborted-waiter",
      });
      const actor = {
        sessionUid: "ses_public_aborted_waiter",
        principalUid: "pri_owner",
        participantUid: "prt_owner",
      };
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(coordinator.answerAsk(
        request,
        actor,
        preAborted.signal,
      )).rejects.toMatchObject({ name: "AbortError" });
      expect(repository.findAgentTurnAskPreparedResolution(askUid))
        .toBeUndefined();
      const abort = new AbortController();
      const answer = coordinator.answerAsk(request, actor, abort.signal);
      const delivery = await relay.preparedDelivered.promise;
      const prepared = delivery.response.case === "requestAsk"
        ? delivery.response.value.preparedResolution
        : undefined;
      abort.abort();
      await expect(answer).rejects.toMatchObject({ name: "AbortError" });
      expect(repository.findAsk(askUid)?.state).toBe(AskState.PENDING);
      expect(relay.aborts).toBe(0);
      let joinedSettled = false;
      const joined = coordinator.answerAsk(
        request,
        { ...actor, sessionUid: "ses_public_aborted_waiter_join" },
        new AbortController().signal,
      ).finally(() => {
        joinedSettled = true;
      });
      await Promise.resolve();
      expect(joinedSettled).toBe(false);

      relay.acknowledge(
        askUid,
        prepared!.deliverySha256,
        "worker-aborted-waiter-ack",
      );
      await relay.acknowledgementDelivered.promise;
      expect((await joined).ask).toMatchObject({
        askUid,
        state: AskState.ANSWERED,
      });
      requireCompletedResult(await execution);
      const replay = await coordinator.answerAsk(
        request,
        { ...actor, sessionUid: "ses_public_aborted_waiter_replay" },
        new AbortController().signal,
      );
      expect(replay.ask).toMatchObject({
        askUid,
        state: AskState.ANSWERED,
      });
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });
});
