import { describe, expect, test } from "bun:test";
import {
  AcknowledgeAgentTurnAskResolutionRequestSchema,
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  AgentProviderSessionPersistence,
  AgentSessionState,
  AgentTurnAskIntentSchema,
  AnswerAskRequestSchema,
  AskAnswerSchema,
  AskExpiryBehavior,
  AskExpirySchema,
  AskKind,
  AskOptionSchema,
  AskState,
  BindAgentSessionProviderRequestSchema,
  Database,
  DurableSpaceLedgerRepository,
  ErrorCode,
  ErrorSchema,
  ExecutionInterruptionCleanupDisposition,
  ExecutionLeaseState,
  HostWorkerExecutionCoordinator,
  NOW,
  RequestAgentTurnAskRequestSchema,
  TurnStatus,
  agentTurnAskRequest,
  bindProviderTurn,
  consume,
  create,
  directories,
  join,
  lease,
  materializedContext,
  mkdtempSync,
  nativeAbsenceRelay,
  open,
  prepare,
  revoke,
  session,
  tmpdir,
  ts,
} from "./durable-execution-lease-test-helpers.ts";

describe("durable AGENT_TURN execution leases", () => {
test("prepares Agent-Turn Ask expiry only when due with its exact default", () => {
    const repository = open();
    try {
      prepare(repository);
      const token = lease();
      repository.issueAgentTurnExecutionLease(
        token,
        session(),
        materializedContext(),
      );
      const generation = repository.allocateExecutionLeaseWorkerGeneration(
        token.executionLeaseUid,
      );
      repository.consumeExecutionLease(consume(token));
      repository.raiseAgentTurnAsk({
        askUid: "ask_agent_expiry",
        workerGeneration: generation,
        request: create(RequestAgentTurnAskRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          acknowledgedProgressSeq: 0n,
          intent: create(AgentTurnAskIntentSchema, {
            kind: AskKind.QUESTION,
            prompt: "Choose before the deadline",
            options: [
              create(AskOptionSchema, {
                optionKey: "safe",
                label: "Safe",
              }),
              create(AskOptionSchema, {
                optionKey: "fast",
                label: "Fast",
              }),
            ],
            defaultOptionKey: "safe",
            timeoutMs: 1_000n,
            expiryBehavior: AskExpiryBehavior.RESOLVE_DEFAULT,
          }),
          idempotencyKey: "worker-ask-expiry",
        }),
      });
      const expiryCandidate = {
        askUid: "ask_agent_expiry",
        state: AskState.EXPIRED as const,
        outcome: {
          case: "expiry" as const,
          value: create(AskExpirySchema, {
            appliedDefaultOptionKey: "safe",
            reason: "timeout",
          }),
        },
      };
      expect(() => repository.prepareAgentTurnAskResolution(
        expiryCandidate,
        new Date(NOW.getTime() + 999),
      )).toThrow("timeout resolution is not due");
      expect(() => repository.prepareAgentTurnAskResolution({
        ...expiryCandidate,
        outcome: {
          case: "expiry",
          value: create(AskExpirySchema, {
            appliedDefaultOptionKey: "fast",
            reason: "timeout",
          }),
        },
      }, new Date(NOW.getTime() + 1_000)))
        .toThrow("timeout resolution default is invalid");
      expect(repository.snapshot("spc_alpha").asks.at(-1)?.state)
        .toBe(AskState.PENDING);
      expect(() => repository.prepareAgentTurnAskResolution({
        askUid: "ask_agent_expiry",
        state: AskState.ANSWERED,
        outcome: {
          case: "answer",
          value: create(AskAnswerSchema, {
            selectedOptionKey: "safe",
            answeringParticipantUid: "prt_owner",
          }),
        },
        envelopeParticipantUid: "prt_owner",
      }, new Date(NOW.getTime() + 1_000)))
        .toThrow("due Agent-Turn Ask requires timeout expiry");

      const lateAnswer = create(AnswerAskRequestSchema, {
        askUid: "ask_agent_expiry",
        selectedOptionKey: "fast",
        idempotencyKey: "late-public-answer",
      });
      const lateClaim = repository.prepareAgentTurnAskAnswer(
        lateAnswer,
        {
          sessionUid: "ses_late_answer",
          principalUid: "pri_00000000000070008000000000000001",
          participantUid: "prt_owner",
        },
        new Date(NOW.getTime() + 1_000),
      );
      expect(lateClaim.case).toBe("competing");
      if (lateClaim.case === "completed") {
        throw new Error("unexpected completion");
      }
      const prepared = lateClaim.prepared;
      expect(prepared.response.preparedResolution).toMatchObject({
        askUid: "ask_agent_expiry",
        state: AskState.EXPIRED,
      });
      const acknowledged = repository.acknowledgeAgentTurnAskResolution(
        create(AcknowledgeAgentTurnAskResolutionRequestSchema, {
          askUid: "ask_agent_expiry",
          executionLeaseUid: token.executionLeaseUid,
          deliverySha256:
            prepared.response.preparedResolution!.deliverySha256,
          idempotencyKey: "worker-ask-expiry-ack",
        }),
        generation,
        new Date(NOW.getTime() + 1_001),
      );
      expect(acknowledged.response.ask).toMatchObject({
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
      expect(acknowledged.response.agentSession?.state)
        .toBe(AgentSessionState.RUNNING);
      expect(() => repository.prepareAgentTurnAskAnswer(
        lateAnswer,
        {
          sessionUid: "ses_late_answer_replay",
          principalUid: "pri_00000000000070008000000000000001",
          participantUid: "prt_owner",
        },
      )).toThrow("Ask is already resolved");

      repository.raiseAgentTurnAsk({
        askUid: "ask_agent_answer_before_expiry",
        workerGeneration: generation,
        request: create(RequestAgentTurnAskRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          acknowledgedProgressSeq: 0n,
          intent: create(AgentTurnAskIntentSchema, {
            kind: AskKind.QUESTION,
            prompt: "Answer just before the deadline",
            options: [
              create(AskOptionSchema, {
                optionKey: "safe",
                label: "Safe",
              }),
            ],
            defaultOptionKey: "safe",
            timeoutMs: 1_000n,
            expiryBehavior: AskExpiryBehavior.RESOLVE_DEFAULT,
          }),
          idempotencyKey: "worker-ask-answer-before-expiry",
        }),
      });
      const answerBeforeExpiry = repository.prepareAgentTurnAskAnswer(
        create(AnswerAskRequestSchema, {
          askUid: "ask_agent_answer_before_expiry",
          selectedOptionKey: "safe",
          idempotencyKey: "public-answer-before-expiry",
        }),
        {
          sessionUid: "ses_answer_before_expiry",
          principalUid: "pri_00000000000070008000000000000001",
          participantUid: "prt_owner",
        },
        new Date(NOW.getTime() + 999),
      );
      expect(answerBeforeExpiry.case).toBe("owned");
      if (answerBeforeExpiry.case === "completed") {
        throw new Error("unexpected completion");
      }
      const timeoutAfterAnswer = repository.prepareDueAgentTurnAskTimeout(
        "ask_agent_answer_before_expiry",
        new Date(NOW.getTime() + 1_000),
      );
      expect(timeoutAfterAnswer).toMatchObject({
        replayed: true,
        sourceDisposition: "competing",
        response: answerBeforeExpiry.prepared.response,
      });
      const answered = repository.acknowledgeAgentTurnAskResolution(
        create(AcknowledgeAgentTurnAskResolutionRequestSchema, {
          askUid: "ask_agent_answer_before_expiry",
          executionLeaseUid: token.executionLeaseUid,
          deliverySha256:
            answerBeforeExpiry.prepared.response.preparedResolution!
              .deliverySha256,
          idempotencyKey: "worker-answer-before-expiry-ack",
        }),
        generation,
        new Date(NOW.getTime() + 1_001),
      );
      expect(answered.response.ask).toMatchObject({
        state: AskState.ANSWERED,
        resolution: {
          outcome: {
            case: "answer",
            value: { selectedOptionKey: "safe" },
          },
        },
      });
    } finally {
      repository.close();
    }
  });

test("lets interruption preempt an inert prepared answer without reviving the session", () => {
    const repository = open();
    try {
      prepare(repository);
      const token = lease();
      repository.issueAgentTurnExecutionLease(
        token,
        session(),
        materializedContext(),
      );
      const generation = repository.allocateExecutionLeaseWorkerGeneration(
        token.executionLeaseUid,
      );
      repository.consumeExecutionLease(consume(token));
      repository.raiseAgentTurnAsk({
        askUid: "ask_agent_prior",
        workerGeneration: generation,
        request: agentTurnAskRequest("worker-ask-prior"),
      });
      const priorPrepared = repository.prepareAgentTurnAskResolution({
        askUid: "ask_agent_prior",
        state: AskState.ANSWERED,
        outcome: {
          case: "answer",
          value: create(AskAnswerSchema, {
            text: "First answer",
            answeringParticipantUid: "prt_owner",
          }),
        },
        envelopeParticipantUid: "prt_owner",
      });
      repository.acknowledgeAgentTurnAskResolution(
        create(AcknowledgeAgentTurnAskResolutionRequestSchema, {
          askUid: "ask_agent_prior",
          executionLeaseUid: token.executionLeaseUid,
          deliverySha256:
            priorPrepared.response.preparedResolution!.deliverySha256,
          idempotencyKey: "worker-ask-prior-ack",
        }),
        generation,
      );
      repository.raiseAgentTurnAsk({
        askUid: "ask_agent_interrupted",
        workerGeneration: generation,
        request: agentTurnAskRequest("worker-ask-interrupted"),
      });
      const publicAnswer = create(AnswerAskRequestSchema, {
        askUid: "ask_agent_interrupted",
        text: "This answer must remain inert",
        idempotencyKey: "public-interrupted-answer",
      });
      const publicClaim = repository.prepareAgentTurnAskAnswer(
        publicAnswer,
        {
          sessionUid: "ses_interrupted_answer",
          principalUid: "pri_00000000000070008000000000000001",
          participantUid: "prt_owner",
        },
      );
      expect(publicClaim.case).toBe("owned");
      if (publicClaim.case === "completed") {
        throw new Error("unexpected completion");
      }
      const prepared = publicClaim.prepared;
      const beforeInterruptionHead = repository.lastSequence("spc_alpha");
      const beforeInterruptionAttention = repository.attentionSequence();
      const interrupted = repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
        generation,
        ts(5n),
        NOW,
        { requestingParticipantUid: "prt_owner" },
      );
      expect(interrupted.deliveryRequired).toBe(true);
      expect(repository.snapshot("spc_alpha").asks[0]).toMatchObject({
        askUid: "ask_agent_interrupted",
        state: AskState.CANCELLED,
        resolution: {
          outcome: {
            case: "cancellation",
            value: { reason: "turn_cancelled" },
          },
        },
      });
      expect(repository.findAgentSession("ags_one")?.state)
        .toBe(AgentSessionState.INTERRUPTING);
      expect(repository.lastSequence("spc_alpha"))
        .toBe(beforeInterruptionHead + 1n);
      expect(repository.attentionSequence())
        .toBe(beforeInterruptionAttention + 1n);

      const lateAskAcknowledgement = create(
        AcknowledgeAgentTurnAskResolutionRequestSchema,
        {
          askUid: "ask_agent_interrupted",
          executionLeaseUid: token.executionLeaseUid,
          deliverySha256:
            prepared.response.preparedResolution!.deliverySha256,
          idempotencyKey: "late-worker-ask-ack",
        },
      );
      expect(() => repository.acknowledgeAgentTurnAskResolution(
        lateAskAcknowledgement,
        generation,
      )).toThrow("Ask is already resolved");
      expect(() => repository.prepareAgentTurnAskAnswer(
        publicAnswer,
        {
          sessionUid: "ses_interrupted_answer_replay",
          principalUid: "pri_00000000000070008000000000000001",
          participantUid: "prt_owner",
        },
      )).toThrow("Ask is already resolved");
      expect(repository.findAgentSession("ags_one")?.state)
        .toBe(AgentSessionState.INTERRUPTING);

      const finalized =
        repository.acknowledgeAgentTurnExecutionLeaseInterruption(
          create(AcknowledgeExecutionLeaseInterruptionRequestSchema, {
            executionLeaseUid: token.executionLeaseUid,
            interruptionSha256: interrupted.interruptionSha256!,
            cleanupDisposition:
              ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED,
            idempotencyKey: "waiting-ask-interruption-ack",
          }),
          generation,
        );
      expect(finalized.turn?.status).toBe(TurnStatus.CANCELLED);
      expect(finalized.agentSession?.state).toBe(AgentSessionState.READY);
      expect(repository.lastSequence("spc_alpha"))
        .toBe(beforeInterruptionHead + 2n);
      expect(repository.snapshot("spc_alpha").asks[0]?.state)
        .toBe(AskState.CANCELLED);
    } finally {
      repository.close();
    }
  });

test("atomically retires a waiting Ask when nonresumable runtime reconciliation wins", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-agent-ask-crash-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      prepare(repository);
      const token = lease();
      repository.issueAgentTurnExecutionLease(
        token,
        session(),
        materializedContext(),
      );
      const generation = repository.allocateExecutionLeaseWorkerGeneration(
        token.executionLeaseUid,
      );
      repository.consumeExecutionLease(consume(token));
      repository.raiseAgentTurnAsk({
        askUid: "ask_agent_crashed",
        workerGeneration: generation,
        request: agentTurnAskRequest(),
      });
      const beforeCrashHead = repository.lastSequence("spc_alpha");
      const beforeCrashAttention = repository.attentionSequence();
      const reconciled = repository.reconcileNonresumableAgentTurnCrash(
        token.executionLeaseUid,
        create(ErrorSchema, {
          code: ErrorCode.UNAVAILABLE,
          message: "worker disappeared while waiting",
          retryable: true,
        }),
        new Date(NOW.getTime() + 1_000),
      );
      expect(reconciled).toMatchObject({
        state: ExecutionLeaseState.COMPLETED,
        turn: { status: TurnStatus.FAILED },
        agentSession: { state: AgentSessionState.FAILED },
      });
      expect(repository.snapshot("spc_alpha").asks[0]).toMatchObject({
        askUid: "ask_agent_crashed",
        state: AskState.CANCELLED,
        resolution: {
          outcome: {
            case: "cancellation",
            value: { reason: "agent_detached" },
          },
        },
      });
      expect(repository.lastSequence("spc_alpha")).toBe(beforeCrashHead + 2n);
      expect(repository.attentionSequence())
        .toBe(beforeCrashAttention + 1n);
      expect(repository.replay("spc_alpha").slice(-2).map((envelope) =>
        envelope.event.case === "ledger"
          ? envelope.event.value.event.case
          : undefined
      )).toEqual(["askResolved", "turnFailed"]);

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      expect(repository.snapshot("spc_alpha").asks[0]?.state)
        .toBe(AskState.CANCELLED);
      expect(repository.findAgentSession("ags_one")?.state)
        .toBe(AgentSessionState.FAILED);
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("retires a prepared Ask before preserving a resumable provider Turn", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-agent-ask-resumable-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      prepare(repository);
      const token = lease();
      repository.issueAgentTurnExecutionLease(
        token,
        session(AgentProviderSessionPersistence.PERSISTENT),
        materializedContext(),
      );
      const generation = repository.allocateExecutionLeaseWorkerGeneration(
        token.executionLeaseUid,
      );
      repository.consumeExecutionLease(consume(token));
      repository.bindAgentSessionProvider(
        create(BindAgentSessionProviderRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          providerSessionRef: "foreign-thread-waiting-crash",
          idempotencyKey: "bind-waiting-crash-session",
          providerSessionPersistence:
            AgentProviderSessionPersistence.PERSISTENT,
        }),
      );
      bindProviderTurn(
        repository,
        token,
        "foreign-turn-waiting-crash",
      );
      repository.raiseAgentTurnAsk({
        askUid: "ask_agent_resumable_crash",
        workerGeneration: generation,
        request: agentTurnAskRequest(),
      });
      const prepared = repository.prepareAgentTurnAskResolution({
        askUid: "ask_agent_resumable_crash",
        state: AskState.ANSWERED,
        outcome: {
          case: "answer",
          value: create(AskAnswerSchema, {
            text: "Prepared before disconnect",
            answeringParticipantUid: "prt_owner",
          }),
        },
        envelopeParticipantUid: "prt_owner",
      });
      const beforeDisconnectHead = repository.lastSequence("spc_alpha");
      const beforeDisconnectAttention = repository.attentionSequence();
      const disconnected = repository.disconnectResumableAgentTurnExecution(
        token.executionLeaseUid,
        create(ErrorSchema, {
          code: ErrorCode.UNAVAILABLE,
          message: "worker disappeared while waiting",
          retryable: true,
        }),
        new Date(NOW.getTime() + 1_000),
      );
      expect(disconnected.state).toBe(AgentSessionState.DISCONNECTED);
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.REVOKED);
      expect(repository.snapshot("spc_alpha").asks.at(-1)).toMatchObject({
        askUid: "ask_agent_resumable_crash",
        state: AskState.CANCELLED,
        resolution: {
          outcome: {
            case: "cancellation",
            value: { reason: "agent_detached" },
          },
        },
      });
      expect(repository.snapshot("spc_alpha").turns.find(({ turnUid }) =>
        turnUid === token.turnUid
      )?.status).toBe(TurnStatus.RUNNING);
      expect(repository.lastSequence("spc_alpha"))
        .toBe(beforeDisconnectHead + 1n);
      expect(repository.attentionSequence())
        .toBe(beforeDisconnectAttention + 1n);
      expect(() => repository.acknowledgeAgentTurnAskResolution(
        create(AcknowledgeAgentTurnAskResolutionRequestSchema, {
          askUid: "ask_agent_resumable_crash",
          executionLeaseUid: token.executionLeaseUid,
          deliverySha256:
            prepared.response.preparedResolution!.deliverySha256,
          idempotencyKey: "late-resumable-ask-ack",
        }),
        generation,
      )).toThrow("Ask is already resolved");

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      expect(repository.findAgentSession("ags_one")?.state)
        .toBe(AgentSessionState.DISCONNECTED);
      expect(repository.snapshot("spc_alpha").asks.at(-1)?.state)
        .toBe(AskState.CANCELLED);
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("preflight expires a proven-lost nonresumable Ask before presence", async () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-ask-session-loss-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      prepare(repository);
      const token = lease();
      repository.issueAgentTurnExecutionLease(
        token,
        session(),
        materializedContext(),
      );
      const generation = repository.allocateExecutionLeaseWorkerGeneration(
        token.executionLeaseUid,
      );
      repository.consumeExecutionLease(consume(token));
      repository.raiseAgentTurnAsk({
        askUid: "ask_agent_session_lost",
        workerGeneration: generation,
        request: agentTurnAskRequest("worker-ask-session-lost"),
      });
      const prepared = repository.prepareAgentTurnAskResolution({
        askUid: "ask_agent_session_lost",
        state: AskState.ANSWERED,
        outcome: {
          case: "answer",
          value: create(AskAnswerSchema, {
            text: "Prepared but never acknowledged",
            answeringParticipantUid: "prt_owner",
          }),
        },
        envelopeParticipantUid: "prt_owner",
      });
      const beforeHead = repository.lastSequence("spc_alpha");
      const beforeAttention = repository.attentionSequence();
      const coordinator = new HostWorkerExecutionCoordinator(
        repository,
        nativeAbsenceRelay(),
      );
      expect(await coordinator.recoverLostAgentTurnAsksBeforePresence())
        .toBe(1);
      expect(repository.listPendingAgentTurnAskSessionLossCandidates())
        .toEqual([]);
      expect(repository.snapshot("spc_alpha").asks.at(-1)).toMatchObject({
        askUid: "ask_agent_session_lost",
        state: AskState.EXPIRED,
        resolution: {
          outcome: {
            case: "expiry",
            value: { reason: "session_lost" },
          },
        },
      });
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.COMPLETED);
      expect(repository.findAgentSession("ags_one")?.state)
        .toBe(AgentSessionState.FAILED);
      expect(repository.snapshot("spc_alpha").turns.find(({ turnUid }) =>
        turnUid === token.turnUid
      )?.status).toBe(TurnStatus.FAILED);
      expect(repository.lastSequence("spc_alpha")).toBe(beforeHead + 2n);
      expect(repository.attentionSequence()).toBe(beforeAttention + 1n);
      expect(() => repository.acknowledgeAgentTurnAskResolution(
        create(AcknowledgeAgentTurnAskResolutionRequestSchema, {
          askUid: "ask_agent_session_lost",
          executionLeaseUid: token.executionLeaseUid,
          deliverySha256:
            prepared.response.preparedResolution!.deliverySha256,
          idempotencyKey: "late-session-loss-ack",
        }),
        generation,
      )).toThrow("Ask is already resolved");
      expect(await coordinator.recoverLostAgentTurnAsksBeforePresence())
        .toBe(0);

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      expect(repository.snapshot("spc_alpha").asks.at(-1)?.state)
        .toBe(AskState.EXPIRED);
      expect(repository.integrityCheck()).toBe("ok");

      repository.close();
      const tamper = new Database(path, { strict: true });
      const deleteTrigger = tamper.query(
        `SELECT sql FROM sqlite_master
         WHERE type = 'trigger'
           AND name = 'agent_turn_ask_session_loss_receipts_delete'`,
      ).get() as { sql: string };
      tamper.exec("DROP TRIGGER agent_turn_ask_session_loss_receipts_delete");
      tamper.query(
        `DELETE FROM agent_turn_ask_session_loss_receipts
         WHERE ask_uid = ?`,
      ).run("ask_agent_session_lost");
      tamper.exec(deleteTrigger.sql);
      tamper.close(false);
      expect(() => new DurableSpaceLedgerRepository(path, () => NOW))
        .toThrow("terminal Agent-Turn Ask has no recognized winner journal");
    } finally {
      repository.close();
    }
  });
});
