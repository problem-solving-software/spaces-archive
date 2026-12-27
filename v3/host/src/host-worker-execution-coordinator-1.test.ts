import { describe, expect, test } from "bun:test";
import {
  AgentProviderSessionPersistence,
  AgentSessionState,
  AgentTurnProgressSchema,
  CompleteExecutionLeaseRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  ContentPartSchema,
  DispatchStatus,
  DurableSpaceLedgerRepository,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  HostWorkerExecutionCoordinator,
  InProcessWorkerRelay,
  InvalidRelay,
  NOW,
  ReportUsageResponseSchema,
  ScriptedRelay,
  TextPartSchema,
  TurnPartAddedSchema,
  TurnPartDeltaSchema,
  TurnStatus,
  TurnUsageSchema,
  canonicalProtoBytes,
  create,
  createError,
  databasePath,
  deferred,
  exchangeRequest,
  materializedContext,
  openPrepared,
  prepare,
  projection,
  requireCompletedResult,
  session,
  signedLease,
  signedRecoveryLease,
  signedUsageLease,
  type WorkerRelay,
} from "./host-worker-execution-test-support.ts";

describe("Host Worker execution exchange", () => {
test("routes structured usage privately and blocks the next provider effect at the signed token cap", async () => {
    const repository = openPrepared();
    try {
      const token = signedUsageLease(130n);
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const ordering: string[] = [];
      let firstResponseBytes: Uint8Array | undefined;
      const evidence = new Uint8Array(32).fill(0x75);
      const usage = create(TurnUsageSchema, {
        promptTokenCount: 70n,
        completionTokenCount: 60n,
      });
      const relay = new InProcessWorkerRelay(async (context) => {
        await context.bindAgentSessionProvider(
          "foreign-thread-usage",
          "bind-usage-session",
          AgentProviderSessionPersistence.EPHEMERAL,
        );
        await context.bindAgentTurnProvider(
          "foreign-turn-usage",
          "bind-usage-turn",
        );
        ordering.push("provider-effect-one");
        const first = await context.reportProviderUsage!(
          usage,
          "usage-one",
          evidence,
        );
        ordering.push("usage-acked");
        firstResponseBytes = canonicalProtoBytes(
          ReportUsageResponseSchema,
          first,
        );
        const replay = await context.reportProviderUsage!(
          usage,
          "usage-one",
          evidence,
        );
        expect(canonicalProtoBytes(ReportUsageResponseSchema, replay)).toEqual(
          firstResponseBytes,
        );
        ordering.push("usage-replayed");
        expect(() => context.requireProviderEffectAllowed!()).toThrow(
          "EXECUTION_USAGE_STOP_REQUIRED",
        );
        ordering.push("provider-effect-blocked");
        return {
          text: "usage terminal",
          finalLeaseCumulativeUsage: usage,
        };
      });
      const result = await new HostWorkerExecutionCoordinator(repository, relay).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      );
      requireCompletedResult(result);

      expect(ordering).toEqual([
        "provider-effect-one",
        "usage-acked",
        "usage-replayed",
        "provider-effect-blocked",
      ]);
      expect(result.completion.finalLeaseCumulativeUsage).toEqual(usage);
      expect(projection(repository)).toMatchObject({
        turnStatus: TurnStatus.COMPLETED,
        dispatchStatus: DispatchStatus.COMPLETED,
        text: "usage terminal",
        leaseState: ExecutionLeaseState.COMPLETED,
        sessionState: AgentSessionState.READY,
      });
      expect(repository.snapshot("spc_alpha").turns.find(
        ({ turnUid }) => turnUid === "trn_agent",
      )?.usage).toEqual(usage);
      expect(firstResponseBytes).toBeDefined();
    } finally {
      repository.close();
    }
  });

test("E2 commits a real Worker completion before terminal acknowledgement and rebuilds after restart", async () => {
    const path = databasePath();
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    prepare(repository);
    const token = signedLease();
    repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
    let effects = 0;
    const relay = new InProcessWorkerRelay(() => {
      effects += 1;
      return {
        text: "structured completion",
        finalLeaseCumulativeUsage: create(TurnUsageSchema, {
          promptTokenCount: 4n,
          completionTokenCount: 2n,
        }),
      };
    });
    const coordinator = new HostWorkerExecutionCoordinator(repository, relay);

    const result = await coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token));
    requireCompletedResult(result);

    expect(result.generation).toBe(1n);
    expect(result.workerAcknowledged).toBe(true);
    expect(result.replayed).toBe(false);
    expect(result.completion.executionLeaseUid).toBe(token.executionLeaseUid);
    expect(effects).toBe(1);
    expect(relay.generations).toEqual([1n]);
    expect(relay.active).toBe(false);
    expect(relay.aborts).toBe(0);
    const beforeRestart = projection(repository);
    expect(beforeRestart).toEqual({
      turnStatus: TurnStatus.COMPLETED,
      dispatchStatus: DispatchStatus.COMPLETED,
      text: "structured completion",
      leaseState: ExecutionLeaseState.COMPLETED,
      sessionState: AgentSessionState.READY,
      sequence: 5n,
    });

    repository.close();
    repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      expect(projection(repository)).toEqual(beforeRestart);
    } finally {
      repository.close();
    }
  });

test("durable completion survives a lost terminal acknowledgement and replays without a Worker", async () => {
    const path = databasePath();
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    prepare(repository);
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(
        token,
        session(),
        materializedContext(),
      );
      const inner = new InProcessWorkerRelay(() => ({ text: "durable terminal" }));
      const lostAck: WorkerRelay = {
        start: (generation, body) => inner.start(generation, body),
        advance: (generation, body) => inner.advance(generation, body),
        interrupt: (generation, body) => inner.interrupt(generation, body),
        async finish(generation, body) {
          await inner.finish(generation, body);
          throw new Error("terminal acknowledgement lost");
        },
        abort: (generation, body) => inner.abort(generation, body),
      };
      const first = await new HostWorkerExecutionCoordinator(repository, lostAck).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      );
      requireCompletedResult(first);
      expect(first.workerAcknowledged).toBe(false);
      expect(first.replayed).toBe(false);
      expect(inner.active).toBe(false);
      expect(projection(repository)).toMatchObject({
        turnStatus: TurnStatus.COMPLETED,
        text: "durable terminal",
        leaseState: ExecutionLeaseState.COMPLETED,
        sequence: 5n,
      });

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW);

      let starts = 0;
      const neverLaunch: WorkerRelay = {
        start() { starts += 1; throw new Error("must not launch"); },
        advance() { throw new Error("must not advance"); },
        interrupt() { throw new Error("must not interrupt"); },
        finish() { throw new Error("must not finish"); },
        abort() { throw new Error("must not abort"); },
      };
      const replay = await new HostWorkerExecutionCoordinator(repository, neverLaunch).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      );
      requireCompletedResult(replay);
      expect(replay.generation).toBe(0n);
      expect(replay.replayed).toBe(true);
      expect(replay.workerAcknowledged).toBe(false);
      expect(replay.completion).toEqual(first.completion);
      expect(starts).toBe(0);
      expect(repository.lastSequence("spc_alpha")).toBe(5n);
    } finally {
      repository.close();
    }
  });

test("E6 completed replay returns durable truth before a second Worker harness effect", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(
        token,
        session(AgentProviderSessionPersistence.PERSISTENT),
        materializedContext(),
      );
      let effects = 0;
      const relay = new InProcessWorkerRelay(() => {
        effects += 1;
        return { text: "once" };
      });
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      const frame = canonicalProtoBytes(ExecutionLeaseSchema, token);

      const completed = await coordinator.execute(frame);
      const replay = await coordinator.execute(frame);
      requireCompletedResult(completed);
      requireCompletedResult(replay);

      expect(effects).toBe(1);
      expect(replay.replayed).toBe(true);
      expect(replay.completion).toEqual(completed.completion);
      expect(relay.generations).toEqual([1n]);
      expect(relay.aborts).toBe(0);
      expect(relay.active).toBe(false);
      expect(repository.lastSequence("spc_alpha")).toBe(5n);
    } finally {
      repository.close();
    }
  });

test("E6 rejects a concurrent duplicate before allocating a second generation", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const response = deferred<Uint8Array>();
      let starts = 0;
      let aborts = 0;
      const relay: WorkerRelay = {
        start() { starts += 1; return response.promise; },
        advance() { throw new Error("unreachable"); },
        interrupt() { throw new Error("unreachable"); },
        finish() { throw new Error("unreachable"); },
        abort() { aborts += 1; return new Uint8Array(); },
      };
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      const frame = canonicalProtoBytes(ExecutionLeaseSchema, token);
      const first = coordinator.execute(frame);
      await Promise.resolve();

      await expect(coordinator.execute(frame)).rejects.toThrow("EXECUTION_LEASE_REPLAYED");
      expect(starts).toBe(1);
      response.resolve(Uint8Array.of(0xff));
      await expect(first).rejects.toThrow("INVALID_WORKER_EXCHANGE_REQUEST");
      expect(aborts).toBe(1);
    } finally {
      repository.close();
    }
  });

test("nonresumable E8 crash reconciles exactly one failure and cleans up the generation", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      let effects = 0;
      const relay = new InProcessWorkerRelay(() => {
        effects += 1;
        throw new Error("deterministic harness crash");
      });
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);

      await expect(coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token)))
        .rejects.toThrow("deterministic harness crash");

      expect(effects).toBe(1);
      expect(relay.aborts).toBe(1);
      expect(relay.active).toBe(false);
      expect(projection(repository)).toMatchObject({
        turnStatus: TurnStatus.FAILED,
        dispatchStatus: DispatchStatus.FAILED,
        leaseState: ExecutionLeaseState.COMPLETED,
        sessionState: AgentSessionState.FAILED,
        sequence: 4n,
      });
      repository.reconcileNonresumableAgentTurnCrash(
        token.executionLeaseUid,
        createError(),
      );
      expect(repository.lastSequence("spc_alpha")).toBe(4n);
    } finally {
      repository.close();
    }
  });

test("a post-bind crash preserves the foreign conversation as disconnected", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(
        token,
        session(AgentProviderSessionPersistence.PERSISTENT),
        materializedContext(),
      );
      const relay = new InProcessWorkerRelay(async (context) => {
        await context.bindAgentSessionProvider(
          "foreign-thread-resumable",
          "bind-resumable",
          AgentProviderSessionPersistence.PERSISTENT,
        );
        await context.bindAgentTurnProvider("foreign-turn-resumable", "bind-turn-resumable");
        throw new Error("post-bind harness crash");
      });

      await expect(new HostWorkerExecutionCoordinator(repository, relay).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      )).rejects.toThrow("post-bind harness crash");

      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.REVOKED);
      expect(repository.findAgentSession("ags_one")).toMatchObject({
        state: AgentSessionState.DISCONNECTED,
        providerSessionRef: "foreign-thread-resumable",
      });
      expect(projection(repository)).toMatchObject({
        turnStatus: TurnStatus.RUNNING,
        dispatchStatus: DispatchStatus.RUNNING,
        sequence: 3n,
      });
      expect(relay.aborts).toBe(1);
    } finally {
      repository.close();
    }
  });

test("an ephemeral provider Turn binding remains nonresumable after crash", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const relay = new InProcessWorkerRelay(async (context) => {
        await context.bindAgentSessionProvider(
          "foreign-thread-ephemeral",
          "bind-ephemeral",
          AgentProviderSessionPersistence.EPHEMERAL,
        );
        await context.bindAgentTurnProvider(
          "foreign-turn-ephemeral",
          "bind-turn-ephemeral",
        );
        throw new Error("ephemeral post-bind crash");
      });

      await expect(new HostWorkerExecutionCoordinator(repository, relay).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      )).rejects.toThrow("ephemeral post-bind crash");

      expect(repository.findAgentTurnProviderBinding(token.turnUid!)).toMatchObject({
        providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL,
      });
      expect(repository.findAgentTurnProviderBinding(token.turnUid!)?.providerStateRef)
        .toBeUndefined();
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

test("a provider-session-only crash remains nonresumable without an invented provider Turn", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const relay = new InProcessWorkerRelay(async (context) => {
        await context.bindAgentSessionProvider(
          "foreign-thread-unbound-turn",
          "bind-session-only",
          AgentProviderSessionPersistence.EPHEMERAL,
        );
        throw new Error("crash before provider Turn binding");
      });

      await expect(new HostWorkerExecutionCoordinator(repository, relay).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      )).rejects.toThrow("crash before provider Turn binding");

      expect(repository.findAgentTurnProviderBinding(token.turnUid!)).toBeUndefined();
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

test("a successor generation resumes the acknowledged prefix without rebinding or restarting the Turn", async () => {
    const path = databasePath();
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    prepare(repository);
    try {
      const predecessor = signedLease();
      repository.issueAgentTurnExecutionLease(
        predecessor,
        session(AgentProviderSessionPersistence.PERSISTENT),
        materializedContext(),
      );
      const prefix = create(ContentPartSchema, {
        part: { case: "text", value: create(TextPartSchema, { text: "hel" }) },
      });
      const first = new InProcessWorkerRelay(async (context) => {
        await context.bindAgentSessionProvider(
          "foreign-thread-resume",
          "bind-resume",
          AgentProviderSessionPersistence.PERSISTENT,
        );
        await context.bindAgentTurnProvider("foreign-turn-resume", "bind-turn-resume");
        await context.reportProgress(create(AgentTurnProgressSchema, {
          progress: {
            case: "partAdded",
            value: create(TurnPartAddedSchema, {
              turnUid: "trn_agent",
              partIndex: 0,
              part: prefix,
            }),
          },
        }));
        throw new Error("lost progress acknowledgement generation");
      });
      await expect(new HostWorkerExecutionCoordinator(repository, first).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, predecessor),
      )).rejects.toThrow("lost progress acknowledgement generation");
      expect(repository.lastSequence("spc_alpha")).toBe(4n);

      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => NOW);

      const successor = signedRecoveryLease(predecessor);
      repository.issueCompatibleAgentTurnSuccessorLease(successor);
      const second = new InProcessWorkerRelay(async (context) => {
        expect(context.agentSession.providerSessionRef).toBe("foreign-thread-resume");
        expect(context.providerTurnBinding).toMatchObject({
          providerTurnRef: "foreign-turn-resume",
          establishingExecutionLeaseUid: predecessor.executionLeaseUid,
        });
        expect(context.acknowledgedProgressSeq).toBe(1n);
        expect(context.materializedContext).toEqual(materializedContext());
        await context.reportProgress(create(AgentTurnProgressSchema, {
          progress: {
            case: "partDelta",
            value: create(TurnPartDeltaSchema, {
              turnUid: "trn_agent",
              partIndex: 0,
              appendText: "lo",
            }),
          },
        }));
        const final = create(ContentPartSchema, {
          part: { case: "text", value: create(TextPartSchema, { text: "hello" }) },
        });
        return { text: "hello", finalParts: [final] };
      });
      const result = await new HostWorkerExecutionCoordinator(repository, second).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, successor),
      );
      requireCompletedResult(result);

      expect(result.completion.finalProgressSeq).toBe(2n);
      expect(repository.findExecutionLease(predecessor.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.REVOKED);
      expect(repository.findExecutionLease(successor.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.COMPLETED);
      expect(projection(repository)).toMatchObject({
        turnStatus: TurnStatus.COMPLETED,
        dispatchStatus: DispatchStatus.COMPLETED,
        text: "hello",
        sessionState: AgentSessionState.READY,
        sequence: 6n,
      });
      expect(first.aborts).toBe(1);
      expect(second.aborts).toBe(0);
    } finally {
      repository.close();
    }
  });

test("E13 malformed and oversized exchanges abort once without consuming or retaining a generation", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const relay = new InvalidRelay(new Uint8Array([0xff, 0xff]));
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);

      await expect(coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token)))
        .rejects.toThrow("INVALID_WORKER_EXCHANGE_REQUEST");
      expect(relay.aborts).toBe(1);
      expect(relay.active).toBe(false);
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.ISSUED);
      expect(repository.lastSequence("spc_alpha")).toBe(2n);

      const bounded = new HostWorkerExecutionCoordinator(
        repository,
        new InvalidRelay(new Uint8Array(17)),
        { maximumFrameBytes: 16 },
      );
      await expect(bounded.execute(canonicalProtoBytes(ExecutionLeaseSchema, token)))
        .rejects.toThrow("WORKER_FRAME_LIMIT_EXCEEDED");
    } finally {
      repository.close();
    }
  });

test("exact request bindings fail closed on both sides of the durable consume boundary", async () => {
    for (const stage of ["consume", "complete"] as const) {
      const repository = openPrepared();
      try {
        const token = signedLease();
        repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
        const consume = create(ConsumeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          workerRef: token.workerRef,
          nonce: stage === "consume" ? new Uint8Array(32).fill(0x45) : token.nonce,
          hostSignature: token.hostSignature,
        });
        const relay = new ScriptedRelay(
          exchangeRequest("consume", consume),
          exchangeRequest("complete", create(CompleteExecutionLeaseRequestSchema, {
            executionLeaseUid: "exl_other",
          })),
        );
        const coordinator = new HostWorkerExecutionCoordinator(repository, relay);

        await expect(coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token)))
          .rejects.toThrow("EXECUTION_LEASE_BINDING_MISMATCH");

        expect(relay.aborts).toBe(1);
        expect(relay.active).toBe(false);
        if (stage === "consume") {
          expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
            .toBe(ExecutionLeaseState.ISSUED);
          expect(repository.lastSequence("spc_alpha")).toBe(2n);
        } else {
          expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
            .toBe(ExecutionLeaseState.COMPLETED);
          expect(repository.lastSequence("spc_alpha")).toBe(4n);
        }
      } finally {
        repository.close();
      }
    }
  });

test("an issued lease survives Host restart and completes through the generated exchange", async () => {
    const path = databasePath();
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    prepare(repository);
    const token = signedLease();
    repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
    repository.close();

    repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      const relay = new InProcessWorkerRelay(() => ({ text: "after restart" }));
      await new HostWorkerExecutionCoordinator(repository, relay).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      );
      expect(projection(repository)).toMatchObject({
        turnStatus: TurnStatus.COMPLETED,
        text: "after restart",
        leaseState: ExecutionLeaseState.COMPLETED,
        sequence: 5n,
      });
    } finally {
      repository.close();
    }
  });
});
