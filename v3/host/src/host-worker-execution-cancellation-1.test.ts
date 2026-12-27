import { describe, expect, test } from "bun:test";
import {
  CompletionRaceRelay,
  ConcurrentInterruptRelay,
  ConsumeExecutionLeaseRequestSchema,
  DurableSpaceLedgerRepository,
  ErrorCode,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
  ExecutionProfile,
  HarnessFailureDetailSchema,
  HostWorkerExecutionCoordinator,
  InProcessWorkerRelay,
  InvalidRecoveryForceRelay,
  ManualDeadlineScheduler,
  NOW,
  RecoveryForceRelay,
  RevokeExecutionLeaseRequestSchema,
  TimestampSchema,
  TurnStatus,
  canonicalProtoBytes,
  create,
  databasePath,
  drainMicrotasks,
  equalTestBytes,
  fromBinary,
  materializedContext,
  openPrepared,
  prepare,
  projection,
  requireCompletedResult,
  session,
  signedLease,
  timestamp,
  type WorkerRelay,
} from "./host-worker-execution-test-support.ts";

describe("Host Worker execution cancellation", () => {
test("hands a dead interrupted generation to supervisor cleanup without crash reconciliation", async () => {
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
      coordinator.withdrawInterruptedGenerationForSupervisorCleanup(
        token.executionLeaseUid,
        1n,
      );
      await expect(execution).rejects.toThrow(
        "WORKER_INTERRUPTION_REQUIRES_FORCED_CLEANUP",
      );
      expect(relay.aborts).toBe(0);
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.REVOKED);
      expect(projection(repository).turnStatus).toBe(TurnStatus.RUNNING);
      await expect(coordinator.interruptAgentTurn(
        request,
        ExecutionLeaseState.REVOKED,
        timestamp(5),
      )).rejects.toThrow("WORKER_GENERATION_NOT_ACTIVE");
    } finally {
      repository.close();
    }
  });

test("fences a late graceful acknowledgement after supervisor ownership wins", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const relay = new ConcurrentInterruptRelay(
        undefined,
        false,
        false,
        false,
        false,
        true,
      );
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      const execution = coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token));
      await relay.waitingForInterrupt;
      const cancellation = coordinator.interruptAgentTurn(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        }),
        ExecutionLeaseState.REVOKED,
        timestamp(5),
      );
      await relay.interrupting;
      coordinator.withdrawInterruptedGenerationForSupervisorCleanup(
        token.executionLeaseUid,
        1n,
      );
      const executionFailure = expect(execution).rejects.toThrow(
        "WORKER_INTERRUPTION_REQUIRES_FORCED_CLEANUP",
      );
      relay.releaseInterrupt();
      await expect(cancellation).rejects.toThrow("WORKER_INTERRUPTION_DELIVERY_FAILED");
      await executionFailure;
      expect(repository.findExecutionLeaseInterruptionFinalization(token.executionLeaseUid))
        .toBeUndefined();
      expect(projection(repository).turnStatus).toBe(TurnStatus.RUNNING);
    } finally {
      repository.close();
    }
  });

test("trusted native force proof finalizes at force_at and fences a late Worker ack", async () => {
    const scheduler = new ManualDeadlineScheduler(NOW);
    const repository = new DurableSpaceLedgerRepository(databasePath(), () => scheduler.now());
    prepare(repository);
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const relay = new ConcurrentInterruptRelay(
        undefined,
        false,
        false,
        false,
        false,
        true,
      );
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay, { scheduler });
      const execution = coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token));
      await relay.waitingForInterrupt;
      const cancellation = coordinator.interruptAgentTurn(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        }),
        ExecutionLeaseState.REVOKED,
        create(TimestampSchema, {
          seconds: timestamp(4).seconds,
          nanos: 999_999_999,
        }),
      );
      await relay.interrupting;

      await expect(coordinator.forceInterruptedGenerationForSupervisorCleanup(
        token.executionLeaseUid,
        1n,
      )).rejects.toThrow("WORKER_FORCE_CLEANUP_NOT_DUE");
      scheduler.advanceTo(new Date(NOW.getTime() + 4_999));
      await expect(coordinator.forceInterruptedGenerationForSupervisorCleanup(
        token.executionLeaseUid,
        1n,
      )).rejects.toThrow("WORKER_FORCE_CLEANUP_NOT_DUE");
      expect(relay.forcedCleanups).toBe(0);
      scheduler.advanceTo(new Date(NOW.getTime() + 5_000));
      const forced = await coordinator.forceInterruptedGenerationForSupervisorCleanup(
        token.executionLeaseUid,
        1n,
      );
      expect(forced).toMatchObject({
        outcome: "interrupted",
        generation: 1n,
        workerAcknowledged: false,
        acknowledgement: {
          state: ExecutionLeaseState.REVOKED,
          turn: { status: TurnStatus.CANCELLED },
        },
      });
      expect(relay.forcedCleanups).toBe(1);
      expect(await execution).toEqual(forced);

      relay.releaseInterrupt();
      await expect(cancellation).rejects.toThrow("WORKER_INTERRUPTION_DELIVERY_FAILED");
      expect(repository.findExecutionLeaseInterruptionFinalization(token.executionLeaseUid))
        .toEqual(forced.acknowledgement);
      expect(projection(repository).turnStatus).toBe(TurnStatus.CANCELLED);
      const replayedForce = await coordinator.forceInterruptedGenerationForSupervisorCleanup(
        token.executionLeaseUid,
        1n,
      );
      expect(replayedForce).toMatchObject({
        outcome: "interrupted",
        generation: 1n,
        workerAcknowledged: false,
        replayed: true,
      });
      expect(replayedForce.acknowledgement).toEqual(forced.acknowledgement);
      expect(relay.forcedCleanups).toBe(1);
    } finally {
      repository.close();
    }
  });

test("public cancellation lets forced cleanup overtake blocked graceful delivery", async () => {
    const scheduler = new ManualDeadlineScheduler(NOW);
    const repository = new DurableSpaceLedgerRepository(databasePath(), () => scheduler.now());
    prepare(repository);
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const relay = new ConcurrentInterruptRelay(
        undefined, false, false, false, false, true,
      );
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay, {
        scheduler,
        interruptionGraceMs: 100,
      });
      const execution = coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token));
      await relay.waitingForInterrupt;
      const cancellation = coordinator.cancelAgentTurn(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        }),
        ExecutionLeaseState.REVOKED,
        { actorParticipantUid: "prt_owner" },
      );
      await relay.interrupting;
      const joinedCancellation = coordinator.cancelAgentTurn(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        }),
        ExecutionLeaseState.REVOKED,
        { actorParticipantUid: "prt_agent" },
      );
      scheduler.advanceTo(new Date(NOW.getTime() + 100));
      await drainMicrotasks();
      const forced = await cancellation;
      expect(await joinedCancellation).toEqual(forced);
      expect(forced).toMatchObject({
        outcome: "interrupted",
        generation: 1n,
        workerAcknowledged: false,
        acknowledgement: { turn: { status: TurnStatus.CANCELLED } },
      });
      expect(repository.findExecutionLeaseInterruption(token.executionLeaseUid))
        .toMatchObject({ requestingParticipantUid: "prt_owner" });
      expect(relay.forcedCleanups).toBe(1);
      expect(await execution).toEqual(forced);
      relay.releaseInterrupt();
      await drainMicrotasks();
    } finally {
      repository.close();
    }
  });

test("authoritative attempt deadline expires once and force-cleans at stored force_at", async () => {
    for (const [maximumWallTimeMs, deadlineOffset, expectedReason] of [
      [1_000n, 1_000, "wall_time_exceeded"],
      [60_000n, 60_000, "lease_expired"],
    ] as const) {
      const scheduler = new ManualDeadlineScheduler(NOW);
      const repository = new DurableSpaceLedgerRepository(
        databasePath(),
        () => scheduler.now(),
      );
      prepare(repository);
      try {
        const token = signedLease(ExecutionProfile.NATIVE, undefined, maximumWallTimeMs);
        repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
        const relay = new ConcurrentInterruptRelay(
          undefined,
          false,
          false,
          false,
          false,
          true,
          false,
          token.hostSignature,
        );
        const coordinator = new HostWorkerExecutionCoordinator(repository, relay, {
          scheduler,
          interruptionGraceMs: 100,
        });
        const execution = coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token));
        await relay.waitingForInterrupt;

        scheduler.advanceTo(new Date(NOW.getTime() + deadlineOffset));
        await relay.interrupting;
        expect(repository.findExecutionLeaseInterruption(token.executionLeaseUid))
          .toMatchObject({
            interruption: {
              state: ExecutionLeaseState.EXPIRED,
              reasonRef: expectedReason,
              workerGeneration: 1n,
            },
          });

        scheduler.advanceTo(new Date(NOW.getTime() + deadlineOffset + 100));
        const result = await execution;
        expect(result).toMatchObject({
          outcome: "interrupted",
          workerAcknowledged: false,
          acknowledgement: { state: ExecutionLeaseState.EXPIRED },
        });
        if (result.outcome !== "interrupted") {
          throw new Error("deadline fixture did not interrupt");
        }
        if (expectedReason === "wall_time_exceeded") {
          expect(result.acknowledgement?.turn?.error).toMatchObject({
            code: ErrorCode.DEADLINE_EXCEEDED,
            retryable: false,
          });
          expect(fromBinary(
            HarnessFailureDetailSchema,
            result.acknowledgement!.turn!.error!.details[0]!.value,
          )).toMatchObject({
            failureReasonRef: "wall_deadline_exceeded",
            interruptionReasonRef: "wall_time_exceeded",
          });
        }
        expect(relay.forcedCleanups).toBe(1);
        relay.releaseInterrupt();
        await Promise.resolve();
      } finally {
        repository.close();
      }
    }
  });

test("restart recovery retries one exact pending proof until durable finalization", async () => {
    const scheduler = new ManualDeadlineScheduler(NOW);
    const path = databasePath();
    let repository = new DurableSpaceLedgerRepository(path, () => scheduler.now());
    prepare(repository);
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      repository.consumeExecutionLease(create(ConsumeExecutionLeaseRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        workerRef: token.workerRef,
        nonce: token.nonce,
        hostSignature: token.hostSignature,
      }));
      repository.beginAgentTurnExecutionLeaseInterruption(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        }),
        ExecutionLeaseState.REVOKED,
        41n,
        timestamp(1),
      );
      repository.close();
      repository = new DurableSpaceLedgerRepository(path, () => scheduler.now());

      const relay = new RecoveryForceRelay(2);
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay, {
        scheduler,
        forceRetryMs: 100,
      });
      expect(coordinator.recoverPendingInterruptions()).toBe(1);
      expect(coordinator.recoverPendingInterruptions()).toBe(0);
      expect(relay.attempts).toHaveLength(0);

      scheduler.advanceTo(new Date(NOW.getTime() + 1_000));
      await drainMicrotasks();
      expect(relay.attempts).toHaveLength(1);
      scheduler.advanceTo(new Date(NOW.getTime() + 1_100));
      await drainMicrotasks();
      expect(relay.attempts).toHaveLength(2);
      scheduler.advanceTo(new Date(NOW.getTime() + 1_300));
      await drainMicrotasks();

      expect(relay.attempts).toHaveLength(3);
      expect(relay.attempts.every((attempt) =>
        attempt.generation === 41n && equalTestBytes(
          attempt.digest,
          relay.attempts[0]!.digest,
        ))).toBe(true);
      expect(repository.findExecutionLeaseInterruptionFinalization(token.executionLeaseUid))
        .toMatchObject({
          state: ExecutionLeaseState.REVOKED,
          turn: { status: TurnStatus.CANCELLED },
        });
      expect(projection(repository).turnStatus).toBe(TurnStatus.CANCELLED);
    } finally {
      repository.close();
    }
  });

test("restart recovery blocks permanently on malformed native proof without retrying", async () => {
    const scheduler = new ManualDeadlineScheduler(NOW);
    const repository = new DurableSpaceLedgerRepository(databasePath(), () => scheduler.now());
    prepare(repository);
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      repository.consumeExecutionLease(create(ConsumeExecutionLeaseRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        workerRef: token.workerRef,
        nonce: token.nonce,
        hostSignature: token.hostSignature,
      }));
      repository.beginAgentTurnExecutionLeaseInterruption(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        }),
        ExecutionLeaseState.REVOKED,
        42n,
        timestamp(1),
      );

      const relay = new InvalidRecoveryForceRelay();
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay, {
        scheduler,
        forceRetryMs: 100,
      });
      expect(coordinator.recoverPendingInterruptions()).toBe(1);
      scheduler.advanceTo(new Date(NOW.getTime() + 1_000));
      await drainMicrotasks();
      scheduler.advanceTo(new Date(NOW.getTime() + 10_000));
      await drainMicrotasks();

      expect(relay.attempts).toBe(1);
      expect(repository.findExecutionLeaseInterruptionFinalization(token.executionLeaseUid))
        .toBeUndefined();
      expect(projection(repository).turnStatus).toBe(TurnStatus.RUNNING);
    } finally {
      repository.close();
    }
  });

test("graceful finalization fences supervisor withdrawal while finish is pending", async () => {
    const scheduler = new ManualDeadlineScheduler(NOW);
    const repository = new DurableSpaceLedgerRepository(databasePath(), () => scheduler.now());
    prepare(repository);
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const relay = new ConcurrentInterruptRelay(
        undefined,
        false,
        false,
        false,
        true,
      );
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay, { scheduler });
      const execution = coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token));
      await relay.waitingForInterrupt;
      const cancellation = coordinator.interruptAgentTurn(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        }),
        ExecutionLeaseState.REVOKED,
        timestamp(5),
      );
      await relay.finishing;
      expect(() => coordinator.withdrawInterruptedGenerationForSupervisorCleanup(
        token.executionLeaseUid,
        1n,
      )).toThrow("WORKER_INTERRUPTED_GENERATION_MISMATCH");
      expect(repository.findExecutionLeaseInterruptionFinalization(token.executionLeaseUid))
        .toBeDefined();
      scheduler.advanceTo(new Date(NOW.getTime() + 5_000));
      await Promise.resolve();
      expect(relay.forcedCleanups).toBe(0);
      relay.releaseFinish();
      await cancellation;
      expect((await execution).outcome).toBe("interrupted");
    } finally {
      repository.close();
    }
  });

test("rejects a changed acknowledgement racing an in-flight finalization", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const relay = new ConcurrentInterruptRelay(
        undefined,
        false,
        false,
        false,
        false,
        true,
        true,
      );
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      const execution = coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token));
      await relay.waitingForInterrupt;
      const request = create(RevokeExecutionLeaseRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        reasonRef: "turn_cancelled",
      });
      const first = coordinator.interruptAgentTurn(
        request,
        ExecutionLeaseState.REVOKED,
        timestamp(5),
      );
      await relay.interrupting;
      await coordinator.interruptAgentTurn(
        request,
        ExecutionLeaseState.REVOKED,
        timestamp(5),
      );
      relay.releaseInterrupt();
      await expect(first).rejects.toThrow("WORKER_INTERRUPTION_DELIVERY_FAILED");
      expect((await execution).outcome).toBe("interrupted");
      expect(repository.findExecutionLeaseInterruptionFinalization(token.executionLeaseUid))
        .toBeDefined();
    } finally {
      repository.close();
    }
  });

test("completion-first wins while terminal acknowledgement is still in flight", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const relay = new CompletionRaceRelay();
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      const execution = coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token));
      await relay.finishing;

      const result = await coordinator.interruptAgentTurn(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        }),
        ExecutionLeaseState.REVOKED,
        timestamp(5),
      );
      expect(result).toMatchObject({ completionWon: true, deliveryRequired: false });
      expect(relay.interruptions).toBe(0);
      relay.finishResponse.resolve(new Uint8Array());
      const completed = await execution;
      expect(completed.outcome).toBe("completed");
      expect(repository.findExecutionLeaseInterruption(token.executionLeaseUid)).toBeUndefined();
    } finally {
      repository.close();
    }
  });

test("completion-first remains an idempotent no-op after execute has returned", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const relay = new InProcessWorkerRelay(() => ({ text: "already complete" }));
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      const completed = await coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token));
      requireCompletedResult(completed);

      await expect(coordinator.cancelAgentTurn(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        }),
      )).resolves.toMatchObject({
        outcome: "completed",
        generation: 0n,
        workerAcknowledged: false,
        replayed: true,
      });
      const result = await coordinator.interruptAgentTurn(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        }),
        ExecutionLeaseState.REVOKED,
        timestamp(5),
      );
      expect(result).toMatchObject({ completionWon: true, deliveryRequired: false });
      expect(repository.findExecutionLeaseInterruption(token.executionLeaseUid)).toBeUndefined();
      expect(relay.generations).toEqual([1n]);
      await expect(coordinator.interruptAgentTurn(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "lease_expired",
        }),
        ExecutionLeaseState.REVOKED,
        timestamp(5),
      )).rejects.toThrow("reason/state mismatch");
      const invalidForceAt = timestamp(5);
      invalidForceAt.nanos = -1;
      await expect(coordinator.interruptAgentTurn(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        }),
        ExecutionLeaseState.REVOKED,
        invalidForceAt,
      )).rejects.toThrow("force_at is invalid");
    } finally {
      repository.close();
    }
  });

test("discards a losing in-flight completion frame and keeps the interruption ack receiver", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
      const relay = new ConcurrentInterruptRelay(undefined, false, true);
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      const execution = coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token));
      await relay.waitingForInterrupt;

      await coordinator.interruptAgentTurn(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "turn_cancelled",
        }),
        ExecutionLeaseState.REVOKED,
        timestamp(5),
      );
      const result = await execution;
      expect(result.outcome).toBe("interrupted");
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.REVOKED);
      expect(projection(repository).turnStatus).toBe(TurnStatus.CANCELLED);
      expect(relay.aborts).toBe(0);
    } finally {
      repository.close();
    }
  });

test("replays durable interrupted truth after a lost finish acknowledgement and restart", async () => {
    const path = databasePath();
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    prepare(repository);
    const token = signedLease();
    repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
    const relay = new ConcurrentInterruptRelay(undefined, false, false, true);
    const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
    const execution = coordinator.execute(canonicalProtoBytes(ExecutionLeaseSchema, token));
    await relay.waitingForInterrupt;
    await coordinator.interruptAgentTurn(
      create(RevokeExecutionLeaseRequestSchema, {
        executionLeaseUid: token.executionLeaseUid,
        reasonRef: "turn_cancelled",
      }),
      ExecutionLeaseState.REVOKED,
      timestamp(5),
    );
    const first = await execution;
    expect(first).toMatchObject({
      outcome: "interrupted",
      workerAcknowledged: false,
      replayed: false,
    });
    repository.close();

    repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      let starts = 0;
      const neverLaunch: WorkerRelay = {
        start() { starts += 1; throw new Error("must not start"); },
        advance() { throw new Error("must not advance"); },
        interrupt() { throw new Error("must not interrupt"); },
        finish() { throw new Error("must not finish"); },
        abort() { throw new Error("must not abort"); },
      };
      const replay = await new HostWorkerExecutionCoordinator(repository, neverLaunch).execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      );
      expect(replay).toMatchObject({
        outcome: "interrupted",
        generation: 0n,
        workerAcknowledged: false,
        replayed: true,
      });
      expect(starts).toBe(0);
      expect(repository.lastSequence("spc_alpha")).toBe(4n);
    } finally {
      repository.close();
    }
  });
});
