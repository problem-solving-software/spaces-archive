import { describe, expect, test } from "bun:test";
import {
  AgentProviderSessionPersistence,
  AgentSessionState,
  ConcurrentInterruptRelay,
  ConsumeExecutionLeaseRequestSchema,
  DispatchStatus,
  DurableSpaceLedgerRepository,
  ExecutionInterruptionCleanupDisposition,
  ExecutionLeaseInterruptionSchema,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  HostWorkerExecutionCoordinator,
  InProcessWorkerRelay,
  InvalidRelay,
  ManualDeadlineScheduler,
  NOW,
  RevokeExecutionLeaseRequestSchema,
  TurnStatus,
  TurnUsageSchema,
  canonicalProtoBytes,
  create,
  databasePath,
  deferred,
  drainMicrotasks,
  exchangeRequest,
  fromBinary,
  materializedContext,
  openPrepared,
  prepare,
  projection,
  session,
  signedLease,
  signedUsageLease,
  timestamp,
  type WorkerRelay,
} from "./host-worker-execution-test-support.ts";

describe("Host Worker execution cancellation", () => {
test("settles cleanup usage after cutoff before cancellation becomes terminal", async () => {
    const repository = openPrepared();
    try {
      const token = signedUsageLease(100n);
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const usage = create(TurnUsageSchema, {
        promptTokenCount: 60n,
        completionTokenCount: 40n,
      });
      const evidence = new Uint8Array(32).fill(0x62);
      let harnessEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        harnessEntered = resolve;
      });
      const relay = new InProcessWorkerRelay(async (context) => {
        await context.bindAgentSessionProvider(
          "provider-session-settlement",
          "bind-provider:settlement",
          AgentProviderSessionPersistence.EPHEMERAL,
        );
        await context.bindAgentTurnProvider(
          "provider-turn-settlement",
          "bind-turn:settlement",
        );
        context.registerInterruptionCleanup(async () => {
          const response = await context.reportProviderUsage!(
            usage,
            "usage:settlement",
            evidence,
          );
          expect(response.stopRequired).toBe(true);
          return ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED;
        });
        harnessEntered();
        await new Promise<void>((resolve) => {
          context.interruptionSignal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
        return { text: "must not complete" };
      });
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      const execution = coordinator.execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      );
      await entered;
      const cancellation = await coordinator.cancelAgentTurn(create(
        RevokeExecutionLeaseRequestSchema,
        {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        },
      ));
      expect(cancellation.outcome).toBe("interrupted");
      expect(await execution).toEqual(cancellation);
      expect(projection(repository)).toMatchObject({
        turnStatus: TurnStatus.CANCELLED,
        dispatchStatus: DispatchStatus.FAILED,
        leaseState: ExecutionLeaseState.REVOKED,
        sessionState: AgentSessionState.READY,
      });
      expect(repository.snapshot("spc_alpha").turns.find(
        ({ turnUid }) => turnUid === "trn_agent",
      )?.usage).toEqual(usage);
      expect(relay.active).toBe(false);
    } finally {
      repository.close();
    }
  });

test("rejects a cutoff-late ordinary report back to Worker for exact settlement retry", async () => {
    const repository = openPrepared();
    try {
      const token = signedUsageLease(100n);
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const usage = create(TurnUsageSchema, {
        promptTokenCount: 60n,
        completionTokenCount: 40n,
      });
      const evidence = new Uint8Array(32).fill(0x63);
      const ordinaryObserved = deferred<void>();
      const releaseOrdinary = deferred<void>();
      const cleanupEntered = deferred<void>();
      const cleanupDone = deferred<void>();
      let ordinaryFailure: unknown;
      const relay = new InProcessWorkerRelay(async (context) => {
        await context.bindAgentSessionProvider(
          "provider-session-cutoff-race",
          "bind-provider:cutoff-race",
          AgentProviderSessionPersistence.EPHEMERAL,
        );
        await context.bindAgentTurnProvider(
          "provider-turn-cutoff-race",
          "bind-turn:cutoff-race",
        );
        const ordinary = context.reportProviderUsage!(
          usage,
          "usage:cutoff-race",
          evidence,
        );
        context.registerInterruptionCleanup(async () => {
          cleanupEntered.resolve();
          try {
            await ordinary;
          } catch (error) {
            ordinaryFailure = error;
          }
          await context.reportProviderUsage!(
            usage,
            "usage:cutoff-race:settlement",
            evidence,
          );
          cleanupDone.resolve();
          return ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED;
        });
        await new Promise<void>((resolve) => {
          context.interruptionSignal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
        await cleanupDone.promise;
        return { text: "must not complete" };
      }, {
        ordinaryUsageObserved: () => ordinaryObserved.resolve(),
        releaseOrdinaryUsage: releaseOrdinary.promise,
      });
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      const execution = coordinator.execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      );
      await ordinaryObserved.promise;
      const cancellation = coordinator.cancelAgentTurn(create(
        RevokeExecutionLeaseRequestSchema,
        {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        },
      ));
      await cleanupEntered.promise;
      releaseOrdinary.resolve();

      const cancelled = await cancellation;
      expect(await execution).toEqual(cancelled);
      expect(ordinaryFailure).toMatchObject({
        code: "PROVIDER_USAGE_ACKNOWLEDGEMENT_MISMATCH",
      });
      expect(repository.snapshot("spc_alpha").turns.find(
        ({ turnUid }) => turnUid === "trn_agent",
      )?.usage).toEqual(usage);
      expect(cancelled.outcome).toBe("interrupted");
      expect(relay.active).toBe(false);
    } finally {
      repository.close();
    }
  });

test("lets forced cleanup overtake a Worker hung after the cutoff-late usage rejection", async () => {
    const scheduler = new ManualDeadlineScheduler(NOW);
    const path = databasePath();
    let repository = new DurableSpaceLedgerRepository(
      path,
      () => scheduler.now(),
    );
    prepare(repository);
    try {
      const token = signedUsageLease(100n);
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const usage = create(TurnUsageSchema, {
        promptTokenCount: 60n,
        completionTokenCount: 40n,
      });
      const evidence = new Uint8Array(32).fill(0x64);
      const ordinaryObserved = deferred<void>();
      const releaseOrdinary = deferred<void>();
      const cleanupEntered = deferred<void>();
      const rejectionObserved = deferred<void>();
      const neverSettles = deferred<void>();
      let ordinaryFailure: unknown;
      const relay = new InProcessWorkerRelay(async (context) => {
        await context.bindAgentSessionProvider(
          "provider-session-cutoff-hang",
          "bind-provider:cutoff-hang",
          AgentProviderSessionPersistence.EPHEMERAL,
        );
        await context.bindAgentTurnProvider(
          "provider-turn-cutoff-hang",
          "bind-turn:cutoff-hang",
        );
        const ordinary = context.reportProviderUsage!(
          usage,
          "usage:cutoff-hang",
          evidence,
        );
        context.registerInterruptionCleanup(async () => {
          cleanupEntered.resolve();
          try {
            await ordinary;
          } catch (error) {
            ordinaryFailure = error;
          }
          rejectionObserved.resolve();
          await neverSettles.promise;
          return ExecutionInterruptionCleanupDisposition.HARNESS_ACKNOWLEDGED;
        });
        await new Promise<void>((resolve) => {
          context.interruptionSignal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
        await neverSettles.promise;
        return { text: "must not complete" };
      }, {
        ordinaryUsageObserved: () => ordinaryObserved.resolve(),
        releaseOrdinaryUsage: releaseOrdinary.promise,
      });
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay, {
        scheduler,
        interruptionGraceMs: 100,
      });
      const execution = coordinator.execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      );
      await ordinaryObserved.promise;
      const cancellation = coordinator.cancelAgentTurn(create(
        RevokeExecutionLeaseRequestSchema,
        {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        },
      ));
      await cleanupEntered.promise;
      releaseOrdinary.resolve();
      await rejectionObserved.promise;

      scheduler.advanceTo(new Date(NOW.getTime() + 100));
      await drainMicrotasks();
      const cancelled = await cancellation;
      if (cancelled.outcome !== "interrupted") {
        throw new Error("expected forced interruption");
      }
      expect(ordinaryFailure).toMatchObject({
        code: "PROVIDER_USAGE_ACKNOWLEDGEMENT_MISMATCH",
      });
      expect(cancelled).toMatchObject({
        outcome: "interrupted",
        workerAcknowledged: false,
      });
      expect(await execution).toEqual(cancelled);
      expect(repository.snapshot("spc_alpha").turns.find(
        ({ turnUid }) => turnUid === "trn_agent",
      )?.usage).toEqual(create(TurnUsageSchema));
      expect(relay.active).toBe(false);
      expect(repository.integrityCheck()).toBe("ok");

      repository.close();
      repository = new DurableSpaceLedgerRepository(
        path,
        () => scheduler.now(),
      );
      expect(
        repository.findExecutionLeaseInterruptionFinalization(
          token.executionLeaseUid,
        ),
      ).toEqual(cancelled.acknowledgement);
      expect(await new HostWorkerExecutionCoordinator(
        repository,
        relay,
        { scheduler },
      ).cancelAgentTurn(create(RevokeExecutionLeaseRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        reasonRef: "turn_cancelled",
      }))).toMatchObject({
        outcome: "interrupted",
        generation: 0n,
        replayed: true,
      });
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("cancels an issued lease before consume without generated interruption delivery", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const started = deferred<void>();
      const startResponse = deferred<Uint8Array>();
      let activeGeneration: bigint | undefined;
      let aborts = 0;
      let interruptions = 0;
      const relay: WorkerRelay = {
        start(generation) {
          activeGeneration = generation;
          started.resolve(undefined);
          return startResponse.promise;
        },
        advance() { throw new Error("unreachable"); },
        interrupt() { interruptions += 1; throw new Error("unreachable"); },
        finish() { throw new Error("unreachable"); },
        abort(generation) {
          if (activeGeneration === generation) {
            aborts += 1;
            activeGeneration = undefined;
            startResponse.reject(new Error("test-only pre-consume abort"));
          }
          return new Uint8Array();
        },
      };
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      const execution = coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token));
      await started.promise;

      const cancellation = await coordinator.interruptAgentTurn(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        }),
        ExecutionLeaseState.REVOKED,
        timestamp(5),
      );

      expect(cancellation).toMatchObject({
        replayed: false,
        completionWon: false,
        deliveryRequired: false,
        revocation: { state: ExecutionLeaseState.REVOKED },
      });
      expect(cancellation.interruption).toBeUndefined();
      expect(interruptions).toBe(0);
      expect(aborts).toBe(1);
      expect(await execution).toMatchObject({
        outcome: "cancelledBeforeConsume",
        generation: 1n,
        state: ExecutionLeaseState.REVOKED,
        replayed: false,
      });
      expect(projection(repository)).toMatchObject({
        turnStatus: TurnStatus.CANCELLED,
        dispatchStatus: DispatchStatus.FAILED,
        leaseState: ExecutionLeaseState.REVOKED,
        sessionState: AgentSessionState.READY,
        sequence: 3n,
      });
      expect(repository.listPendingExecutionLeaseInterruptions()).toEqual([]);
    } finally {
      repository.close();
    }
  });

test("public cancellation confirms issued-generation teardown and honors a pre-commit abort", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const controller = new AbortController();
      controller.abort();
      const unavailable = new HostWorkerExecutionCoordinator(
        repository,
        new InvalidRelay(Uint8Array.of(0xff)),
      );
      await expect(unavailable.cancelAgentTurn(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        }),
        ExecutionLeaseState.REVOKED,
        { actorParticipantUid: "prt_owner", signal: controller.signal },
      )).rejects.toThrow("WORKER_CANCELLATION_ABORTED");
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.ISSUED);

      const started = deferred<void>();
      const startResponse = deferred<Uint8Array>();
      let activeGeneration = 0n;
      let aborts = 0;
      const relay: WorkerRelay = {
        start(generation) {
          activeGeneration = generation;
          started.resolve(undefined);
          return startResponse.promise;
        },
        advance() { throw new Error("unreachable"); },
        interrupt() { throw new Error("unreachable"); },
        finish() { throw new Error("unreachable"); },
        abort(generation) {
          expect(generation).toBe(activeGeneration);
          aborts += 1;
          startResponse.reject(new Error("test-only public preconsume cleanup"));
          return new Uint8Array();
        },
      };
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      const execution = coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token));
      await started.promise;
      const cancelled = await coordinator.cancelAgentTurn(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        }),
        ExecutionLeaseState.REVOKED,
        { actorParticipantUid: "prt_owner" },
      );
      expect(cancelled).toMatchObject({
        outcome: "cancelledBeforeConsume",
        generation: 1n,
        state: ExecutionLeaseState.REVOKED,
        replayed: false,
      });
      expect(aborts).toBe(1);
      expect(await execution).toMatchObject({ outcome: "cancelledBeforeConsume" });
      expect(projection(repository).turnStatus).toBe(TurnStatus.CANCELLED);
    } finally {
      repository.close();
    }
  });

test("reports failed pre-consume cleanup and retries the exact durable cutoff", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const started = deferred<void>();
      const startResponse = deferred<Uint8Array>();
      let aborts = 0;
      const relay: WorkerRelay = {
        start() { started.resolve(undefined); return startResponse.promise; },
        advance() { throw new Error("unreachable"); },
        interrupt() { throw new Error("unreachable"); },
        finish() { throw new Error("unreachable"); },
        abort() {
          aborts += 1;
          if (aborts === 1) throw new Error("test-only abort failure");
          startResponse.reject(new Error("test-only retry abort"));
          return new Uint8Array();
        },
      };
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      const execution = coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token));
      await started.promise;
      const request = create(RevokeExecutionLeaseRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        reasonRef: "turn_cancelled",
      });

      await expect(coordinator.interruptAgentTurn(
        request,
        ExecutionLeaseState.REVOKED,
        timestamp(5),
      )).rejects.toThrow("WORKER_PRECONSUME_ABORT_FAILED");
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.REVOKED);
      expect(aborts).toBe(1);

      startResponse.resolve(exchangeRequest(
        "consume",
        create(ConsumeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          workerRef: token.workerRef,
          nonce: token.nonce,
          hostSignature: token.hostSignature,
        }),
      ));
      expect(await execution).toMatchObject({
        outcome: "cancelledBeforeConsume",
        state: ExecutionLeaseState.REVOKED,
      });
      expect(aborts).toBe(2);
      const replay = await coordinator.interruptAgentTurn(
        request,
        ExecutionLeaseState.REVOKED,
        timestamp(5),
      );
      expect(replay).toMatchObject({
        issuedBeforeConsume: true,
        replayed: true,
        deliveryRequired: false,
      });
      expect(aborts).toBe(2);
    } finally {
      repository.close();
    }
  });

test("uses durable issued-branch truth to clean a cutoff committed outside the coordinator", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const started = deferred<void>();
      const startResponse = deferred<Uint8Array>();
      let aborts = 0;
      const relay: WorkerRelay = {
        start() { started.resolve(undefined); return startResponse.promise; },
        advance() { throw new Error("unreachable"); },
        interrupt() { throw new Error("unreachable"); },
        finish() { throw new Error("unreachable"); },
        abort() {
          aborts += 1;
          startResponse.reject(new Error("test-only external cutoff cleanup"));
          return new Uint8Array();
        },
      };
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      const execution = coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token));
      await started.promise;
      const request = create(RevokeExecutionLeaseRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        reasonRef: "turn_cancelled",
      });
      const cutoff = repository.beginAgentTurnExecutionLeaseInterruption(
        request,
        ExecutionLeaseState.REVOKED,
      );
      expect(cutoff.issuedBeforeConsume).toBe(true);

      const replay = await coordinator.interruptAgentTurn(
        request,
        ExecutionLeaseState.REVOKED,
        timestamp(5),
      );
      expect(replay).toMatchObject({ issuedBeforeConsume: true, replayed: true });
      expect(aborts).toBe(1);
      expect(await execution).toMatchObject({ outcome: "cancelledBeforeConsume" });
    } finally {
      repository.close();
    }
  });

test("commits revoke truth before concurrent control and finalizes only from its bound acknowledgement", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      let observedRevokedBeforeDelivery = false;
      const relay = new ConcurrentInterruptRelay((body) => {
        observedRevokedBeforeDelivery =
          repository.findExecutionLease(token.executionLeaseUid)?.state ===
            ExecutionLeaseState.REVOKED &&
          fromBinary(ExecutionLeaseInterruptionSchema, body).workerGeneration === 1n;
      });
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      const execution = coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token));
      await relay.waitingForInterrupt;

      const interruption = await coordinator.interruptAgentTurn(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        }),
        ExecutionLeaseState.REVOKED,
        timestamp(5),
      );
      const result = await execution;

      expect(observedRevokedBeforeDelivery).toBe(true);
      expect(interruption).toMatchObject({
        completionWon: false,
        deliveryRequired: true,
        interruption: { workerGeneration: 1n, reasonRef: "turn_cancelled" },
      });
      expect(result).toMatchObject({
        outcome: "interrupted",
        generation: 1n,
        workerAcknowledged: true,
        acknowledgement: {
          state: ExecutionLeaseState.REVOKED,
          turn: { status: TurnStatus.CANCELLED },
        },
      });
      expect(relay.aborts).toBe(0);
      expect(projection(repository)).toMatchObject({
        turnStatus: TurnStatus.CANCELLED,
        dispatchStatus: DispatchStatus.FAILED,
        leaseState: ExecutionLeaseState.REVOKED,
        sessionState: AgentSessionState.READY,
        sequence: 4n,
      });
    } finally {
      repository.close();
    }
  });

test("keeps a revoke-first interruption pending when delivery fails and redelivers exact truth", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const relay = new ConcurrentInterruptRelay(undefined, true);
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      const execution = coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token));
      await relay.waitingForInterrupt;
      const request = create(RevokeExecutionLeaseRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        reasonRef: "turn_cancelled",
      });

      await expect(coordinator.interruptAgentTurn(
        request,
        ExecutionLeaseState.REVOKED,
        timestamp(5),
      )).rejects.toThrow("WORKER_INTERRUPTION_DELIVERY_FAILED");
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.REVOKED);
      expect(projection(repository).turnStatus).toBe(TurnStatus.RUNNING);

      const replay = await coordinator.interruptAgentTurn(
        request,
        ExecutionLeaseState.REVOKED,
        timestamp(5),
      );
      expect(replay.replayed).toBe(true);
      expect(relay.interruptionBodies).toHaveLength(2);
      expect(relay.interruptionBodies[1]).toEqual(relay.interruptionBodies[0]);
      expect((await execution).outcome).toBe("interrupted");
      expect(relay.aborts).toBe(0);
    } finally {
      repository.close();
    }
  });
});
