import { describe, expect, test } from "bun:test";
import {
  AcknowledgeAgentTurnAskResolutionRequestSchema,
  AgentProviderSessionPersistence,
  AgentSessionState,
  AnswerCommitMode,
  AskAnswerSchema,
  AskKind,
  AskRaisedEventSchema,
  AskSchema,
  AskState,
  BindAgentSessionProviderRequestSchema,
  DurableSpaceLedgerRepository,
  ErrorCode,
  ErrorSchema,
  ExecutionLeaseState,
  HostWorkerExecutionCoordinator,
  NOW,
  SpaceLedgerEventSchema,
  TurnStatus,
  agentTurnAskRequest,
  bindProviderTurn,
  canonicalRecoverySuccessorCancellationRequest,
  consume,
  create,
  directories,
  createHash,
  join,
  lease,
  materializedContext,
  mkdtempSync,
  nativeAbsenceRelay,
  open,
  prepare,
  session,
  tmpdir,
  ts,
} from "./durable-execution-lease-test-helpers.ts";

describe("durable AGENT_TURN execution leases", () => {
test("session-loss recovery preserves a persistent provider Turn", async () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-ask-session-loss-resume-"));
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
          providerSessionRef: "foreign-thread-session-loss",
          idempotencyKey: "bind-session-loss-session",
          providerSessionPersistence:
            AgentProviderSessionPersistence.PERSISTENT,
        }),
      );
      bindProviderTurn(repository, token, "foreign-turn-session-loss");
      repository.raiseAgentTurnAsk({
        askUid: "ask_agent_session_lost_resumable",
        workerGeneration: generation,
        request: agentTurnAskRequest("worker-ask-session-lost-resumable"),
      });
      const absence = await nativeAbsenceRelay().proveAbsence(generation);
      const wrongAbsence = await nativeAbsenceRelay().proveAbsence(
        generation + 1n,
      );
      expect(() => repository.recoverAgentTurnAskSessionLoss({
        askUid: "ask_agent_session_lost_resumable",
        executionLeaseUid: token.executionLeaseUid,
        absence: wrongAbsence,
        idempotencyKey: "session-loss-resumable",
        error: create(ErrorSchema, {
          code: ErrorCode.UNAVAILABLE,
          message: "generation absent during startup",
          retryable: true,
        }),
      })).toThrow("lost its exact live binding");
      expect(repository.snapshot("spc_alpha").asks.at(-1)?.state)
        .toBe(AskState.PENDING);
      const recovered = repository.recoverAgentTurnAskSessionLoss({
        askUid: "ask_agent_session_lost_resumable",
        executionLeaseUid: token.executionLeaseUid,
        absence,
        idempotencyKey: "session-loss-resumable",
        error: create(ErrorSchema, {
          code: ErrorCode.UNAVAILABLE,
          message: "generation absent during startup",
          retryable: true,
        }),
      });
      expect(recovered).toMatchObject({
        disposition: "resumable",
        leaseState: ExecutionLeaseState.REVOKED,
        replayed: false,
        ask: { state: AskState.EXPIRED },
        agentSession: { state: AgentSessionState.DISCONNECTED },
        turn: { status: TurnStatus.RUNNING },
      });
      const replay = repository.recoverAgentTurnAskSessionLoss({
        askUid: "ask_agent_session_lost_resumable",
        executionLeaseUid: token.executionLeaseUid,
        absence,
        idempotencyKey: "session-loss-resumable",
        error: create(ErrorSchema, {
          code: ErrorCode.UNAVAILABLE,
          message: "generation absent during startup",
          retryable: true,
        }),
      });
      expect(replay).toEqual({ ...recovered, replayed: true });
      expect(() => repository.recoverAgentTurnAskSessionLoss({
        askUid: "ask_agent_session_lost_resumable",
        executionLeaseUid: token.executionLeaseUid,
        absence,
        idempotencyKey: "session-loss-resumable",
        error: create(ErrorSchema, {
          code: ErrorCode.INTERNAL,
          message: "changed replay",
        }),
      })).toThrow("session-loss replay conflicts");

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW);
      expect(repository.findAgentSession("ags_one")?.state)
        .toBe(AgentSessionState.DISCONNECTED);
      expect(repository.snapshot("spc_alpha").asks.at(-1)?.state)
        .toBe(AskState.EXPIRED);
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("pre-presence proof wait yields to an acknowledged Ask winner", async () => {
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
        askUid: "ask_agent_ack_wins_session_loss",
        workerGeneration: generation,
        request: agentTurnAskRequest("worker-ask-ack-wins-session-loss"),
      });
      const prepared = repository.prepareAgentTurnAskResolution({
        askUid: "ask_agent_ack_wins_session_loss",
        state: AskState.ANSWERED,
        outcome: {
          case: "answer",
          value: create(AskAnswerSchema, {
            text: "Worker received this before absence proof completed",
            answeringParticipantUid: "prt_owner",
          }),
        },
        envelopeParticipantUid: "prt_owner",
      });
      const proofRelay = nativeAbsenceRelay();
      const underlyingProveAbsence =
        proofRelay.proveAbsence.bind(proofRelay);
      proofRelay.proveAbsence = async (workerGeneration) => {
        repository.acknowledgeAgentTurnAskResolution(
          create(AcknowledgeAgentTurnAskResolutionRequestSchema, {
            askUid: "ask_agent_ack_wins_session_loss",
            executionLeaseUid: token.executionLeaseUid,
            deliverySha256:
              prepared.response.preparedResolution!.deliverySha256,
            idempotencyKey: "ack-wins-session-loss",
          }),
          workerGeneration,
        );
        return underlyingProveAbsence(workerGeneration);
      };
      const coordinator = new HostWorkerExecutionCoordinator(
        repository,
        proofRelay,
      );
      expect(await coordinator.recoverLostAgentTurnAsksBeforePresence())
        .toBe(0);
      expect(repository.listPendingAgentTurnAskSessionLossCandidates())
        .toEqual([]);
      expect(repository.snapshot("spc_alpha").asks.at(-1)?.state)
        .toBe(AskState.ANSWERED);
      expect(repository.findAgentSession("ags_one")?.state)
        .toBe(AgentSessionState.RUNNING);
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.CONSUMED);
    } finally {
      repository.close();
    }
  });

test("pre-presence recovery fails closed without native absence proof", async () => {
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
        askUid: "ask_agent_unproven_session_loss",
        workerGeneration: generation,
        request: agentTurnAskRequest("worker-ask-unproven-session-loss"),
      });
      const beforeHead = repository.lastSequence("spc_alpha");
      const beforeAttention = repository.attentionSequence();
      const unavailableRelay = {
        start() {
          throw new Error("unreachable");
        },
        advance() {
          throw new Error("unreachable");
        },
        interrupt() {
          throw new Error("unreachable");
        },
        finish() {
          throw new Error("unreachable");
        },
        abort() {
          throw new Error("unreachable");
        },
      };
      const coordinator = new HostWorkerExecutionCoordinator(
        repository,
        unavailableRelay,
      );
      await expect(coordinator.recoverLostAgentTurnAsksBeforePresence())
        .rejects.toThrow("WORKER_SESSION_LOSS_PROOF_UNAVAILABLE");
      expect(repository.lastSequence("spc_alpha")).toBe(beforeHead);
      expect(repository.attentionSequence()).toBe(beforeAttention);
      expect(repository.snapshot("spc_alpha").asks.at(-1)?.state)
        .toBe(AskState.PENDING);
      expect(repository.findAgentSession("ags_one")?.state)
        .toBe(AgentSessionState.WAITING_ASK);
      const proofErrorRelay = nativeAbsenceRelay();
      proofErrorRelay.proveAbsence = async () => {
        throw new Error("WORKER_STILL_ACTIVE");
      };
      const proofErrorCoordinator = new HostWorkerExecutionCoordinator(
        repository,
        proofErrorRelay,
      );
      await expect(
        proofErrorCoordinator.recoverLostAgentTurnAsksBeforePresence(),
      ).rejects.toThrow("WORKER_STILL_ACTIVE");
      expect(repository.lastSequence("spc_alpha")).toBe(beforeHead);
      expect(repository.attentionSequence()).toBe(beforeAttention);
      expect(repository.snapshot("spc_alpha").asks.at(-1)?.state)
        .toBe(AskState.PENDING);
      expect(repository.findAgentSession("ags_one")?.state)
        .toBe(AgentSessionState.WAITING_ASK);
    } finally {
      repository.close();
    }
  });

test("rolls Agent-Turn Ask binding back when pending capacity rejects late", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-agent-ask-cap-"));
    directories.push(directory);
    const repository = new DurableSpaceLedgerRepository(
      join(directory, "host.sqlite3"),
      () => NOW,
      {
        askStorageLimits: {
          maxPendingAsksPerSpace: 1,
          maxPendingAsksHostWide: 1,
          maxAskPageSize: 10,
        },
      },
    );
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
      repository.append("spc_alpha", {
        participantUid: "prt_owner",
        event: create(SpaceLedgerEventSchema, {
          event: {
            case: "askRaised",
            value: create(AskRaisedEventSchema, {
              ask: create(AskSchema, {
                askUid: "ask_existing",
                spaceUid: "spc_alpha",
                threadUid: "thr_main",
                askingParticipantUid: "prt_owner",
                kind: AskKind.QUESTION,
                state: AskState.PENDING,
                prompt: "Existing question",
                allowsFreeText: true,
                commitMode: AnswerCommitMode.FORK_RESUME,
                createdAt: ts(),
              }),
            }),
          },
        }),
      });
      const beforeHead = repository.lastSequence("spc_alpha");
      const beforeAttention = repository.attentionSequence();
      expect(() => repository.raiseAgentTurnAsk({
        askUid: "ask_rejected",
        workerGeneration: generation,
        request: agentTurnAskRequest(),
      })).toThrow("max_pending_asks_host_wide");
      expect(repository.lastSequence("spc_alpha")).toBe(beforeHead);
      expect(repository.attentionSequence()).toBe(beforeAttention);
      expect(repository.snapshot("spc_alpha").asks.map((ask) => ask.askUid))
        .not.toContain("ask_rejected");
      expect(repository.findAgentSession("ags_one")?.state)
        .toBe(AgentSessionState.RUNNING);
      expect(repository.findExecutionLease("exl_one")?.state)
        .toBe(ExecutionLeaseState.CONSUMED);
    } finally {
      repository.close();
    }
  });

test("keeps actor cancellation v1 stable and separates system expiry v2", () => {
    const common = {
      successorExecutionLeaseUid: "exl_two",
      cleanupProofSha256: new Uint8Array(32).fill(7),
    };
    const actor = canonicalRecoverySuccessorCancellationRequest({
      ...common,
      requestingParticipantUid: "prt_owner",
      state: ExecutionLeaseState.REVOKED,
      reasonRef: "turn_cancelled",
      idempotencyKey: "canonical-v1",
    });
    expect(createHash("sha256").update(actor).digest("hex")).toBe(
      "ad6605f7fdda1d3de7f3df50b4a94e63c283089a6f85e14f8119bba6baed908b",
    );
    const system = canonicalRecoverySuccessorCancellationRequest({
      ...common,
      systemAttributed: true,
      state: ExecutionLeaseState.EXPIRED,
      reasonRef: "lease_expired",
      idempotencyKey: "canonical-v2",
    });
    expect(createHash("sha256").update(system).digest("hex")).toBe(
      "bab1ce338bbd7357017c853048143416db225dfde8fb4014801b8580f9d97369",
    );
    expect(system).not.toEqual(actor);
    expect(() => canonicalRecoverySuccessorCancellationRequest({
      ...common,
      systemAttributed: true,
      requestingParticipantUid: "prt_owner",
      state: ExecutionLeaseState.EXPIRED,
      reasonRef: "lease_expired",
      idempotencyKey: "ambiguous",
    })).toThrow("incomplete");
    expect(() => canonicalRecoverySuccessorCancellationRequest({
      ...common,
      systemAttributed: true,
      state: ExecutionLeaseState.REVOKED,
      reasonRef: "turn_cancelled",
      idempotencyKey: "wrong-system-state",
    })).toThrow("incomplete");
  });
});
