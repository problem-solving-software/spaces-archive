import { describe, expect, test } from "bun:test";
import {
  AgentTurnAskIntentSchema,
  AgentTurnCompletionSchema,
  AnswerAskRequestSchema,
  AskKind,
  AskState,
  CompleteExecutionLeaseRequestSchema,
  ControlledAgentTurnAskRelay,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  HostWorkerExecutionCoordinator,
  RevokeExecutionLeaseRequestSchema,
  TurnStatus,
  TurnUsageSchema,
  canonicalProtoBytes,
  create,
  createAgentTurnAskRuntime,
  exchangeRequest,
  materializedContext,
  openPrepared,
  requireCompletedResult,
  session,
  sha256,
  signedLease,
  timestamp,
  waitForCondition,
} from "./host-worker-execution-test-support.ts";

describe("Host Worker execution Asks", () => {
test("returns committed answer truth when acknowledgement wins the abort race", async () => {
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
          prompt: "Commit before caller cancellation",
          allowsFreeText: true,
        }),
        "worker-ack-abort-race-ask",
        "completion-after-ack-abort-race",
      );
      const askUid = "ask_00000000000070008000000000000008";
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
      const abort = new AbortController();
      const request = create(AnswerAskRequestSchema, {
        askUid,
        text: "committed",
        idempotencyKey: "public-ack-abort-race",
      });
      const actor = {
        sessionUid: "ses_public_ack_abort_race",
        principalUid: "pri_owner",
        participantUid: "prt_owner",
      };
      const answer = coordinator.answerAsk(request, actor, abort.signal);
      const delivery = await relay.preparedDelivered.promise;
      const prepared = delivery.response.case === "requestAsk"
        ? delivery.response.value.preparedResolution
        : undefined;
      const acknowledge =
        repository.acknowledgeAgentTurnAskResolution.bind(repository);
      repository.acknowledgeAgentTurnAskResolution = (...args) => {
        const committed = acknowledge(...args);
        abort.abort();
        return committed;
      };
      relay.acknowledge(
        askUid,
        prepared!.deliverySha256,
        "worker-ack-abort-race-ack",
      );
      expect((await answer).ask).toMatchObject({
        askUid,
        state: AskState.ANSWERED,
      });
      requireCompletedResult(await execution);
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("rejects a non-acknowledgement frame after prepared Ask delivery", async () => {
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
          kind: AskKind.CONFIRMATION,
          prompt: "Acknowledge this exact delivery",
          allowsFreeText: true,
        }),
        "worker-next-frame-ask",
        "unreachable-completion",
      );
      const askUid = "ask_00000000000070008000000000000004";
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
      const answer = coordinator.answerAsk(
        create(AnswerAskRequestSchema, {
          askUid,
          text: "yes",
          idempotencyKey: "public-next-frame-answer",
        }),
        {
          sessionUid: "ses_public_next_frame",
          principalUid: "pri_owner",
          participantUid: "prt_owner",
        },
        new AbortController().signal,
      ).then(
        (response) => ({ case: "success" as const, response }),
        (error: unknown) => ({ case: "error" as const, error }),
      );
      await relay.preparedDelivered.promise;
      const invalidCompletion = create(AgentTurnCompletionSchema, {
        terminalStatus: TurnStatus.COMPLETED,
        finalParts: [],
      });
      relay.respondAfterPrepared(exchangeRequest(
        "complete",
        create(CompleteExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          resultSha256: sha256(canonicalProtoBytes(
            AgentTurnCompletionSchema,
            invalidCompletion,
          )),
          idempotencyKey: "invalid-completion-before-ask-ack",
          agentTurn: invalidCompletion,
          finalLeaseCumulativeUsage: create(TurnUsageSchema),
        }),
      ));
      await expect(execution).rejects.toThrow(
        "AGENT_TURN_ASK_ACKNOWLEDGEMENT_REQUIRED",
      );
      const answerOutcome = await answer;
      expect(answerOutcome.case).toBe("error");
      expect(
        answerOutcome.case === "error" &&
          answerOutcome.error instanceof Error
          ? answerOutcome.error.message
          : "",
      ).toContain("Ask is already resolved");
      expect(relay.aborts).toBe(1);
      expect(repository.findAsk(askUid)).toMatchObject({
        state: AskState.CANCELLED,
        resolution: {
          outcome: {
            case: "cancellation",
            value: { reason: "agent_detached" },
          },
        },
      });
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("interrupts independently while requestAsk waits for a resolution", async () => {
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
          prompt: "Wait for interruption",
          allowsFreeText: true,
        }),
        "worker-interrupted-ask",
        "unreachable-interrupted-completion",
      );
      const askUid = "ask_00000000000070008000000000000005";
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
      expect(relay.advanceCount).toBe(1);
      const interruption = coordinator.interruptAgentTurn(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        }),
        ExecutionLeaseState.REVOKED,
        timestamp(5),
      );
      expect(await relay.interruptionDelivered.promise).toMatchObject({
        lease: { executionLeaseUid: token.executionLeaseUid },
      });
      await interruption;
      const result = await execution;
      expect(result.outcome).toBe("interrupted");
      expect(relay.advanceCount).toBe(1);
      expect(relay.aborts).toBe(0);
      expect(repository.findAsk(askUid)).toMatchObject({
        state: AskState.CANCELLED,
        resolution: {
          outcome: {
            case: "cancellation",
            value: { reason: "turn_cancelled" },
          },
        },
      });
      await expect(coordinator.answerAsk(
        create(AnswerAskRequestSchema, {
          askUid,
          text: "too late",
          idempotencyKey: "public-after-interruption",
        }),
        {
          sessionUid: "ses_public_after_interruption",
          principalUid: "pri_owner",
          participantUid: "prt_owner",
        },
        new AbortController().signal,
      )).rejects.toThrow("Ask is already resolved");
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });
});
