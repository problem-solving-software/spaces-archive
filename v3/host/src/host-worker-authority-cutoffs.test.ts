import {
AutonomySessionSchema,
AutonomyState,
ConcurrentInterruptRelay,
DurableSpaceLedgerRepository,
ExecutionLeaseSchema,
ExecutionLeaseState,
HostWorkerExecutionCoordinator,
ManualDeadlineScheduler,
NOW,
RevokeAutonomySessionResponseSchema,
RevokeExecutionLeaseRequestSchema,
TimestampSchema,
afterEach,
canonicalProtoBytes,
cleanupCoordinatorTestDirectories,
create,
describe,
drainMicrotasks,
expect,
materializedContext,
openPrepared,
session,
signedLease,
test,
timestamp,
type DurableAutonomySessionEndResult,
type MessageShape,
type WorkerRelay
} from "./host-worker-execution-test-support.ts";

afterEach(cleanupCoordinatorTestDirectories);

describe("Host Worker authority cutoffs", () => {
test("adopts committed Grant expiry before starting native delivery", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(
        token,
        session(),
        materializedContext(),
      );
      const relay = new ConcurrentInterruptRelay();
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      const execution = coordinator.execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      );
      await relay.waitingForInterrupt;
      const cutoff = repository.beginAgentTurnExecutionLeaseInterruption(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "lease_expired",
        }),
        ExecutionLeaseState.EXPIRED,
        1n,
        timestamp(5),
      );
      const expiry = {
        grantAuditEnvelopes: [],
        expiredGrantUids: ["grt_expired"],
        leaseCutoffs: [cutoff],
        recoverySuccessorCutoffs: [],
        pendingGenerationTeardowns: [],
      };

      coordinator.adoptGrantExpiry(expiry);
      expect(relay.interruptionBodies).toEqual([]);
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.EXPIRED);

      const delivered = await coordinator.deliverGrantExpiry(expiry);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.status).toBe("fulfilled");
      expect(relay.interruptionBodies).toHaveLength(1);
      expect(await execution).toMatchObject({
        outcome: "interrupted",
        acknowledgement: {
          state: ExecutionLeaseState.EXPIRED,
        },
      });
    } finally {
      repository.close();
    }
  });

test("adopts committed autonomy Stop before starting native delivery", async () => {
    const repository = openPrepared();
    try {
      const token = signedLease();
      repository.issueAgentTurnExecutionLease(
        token,
        session(),
        materializedContext(),
      );
      const relay = new ConcurrentInterruptRelay();
      const coordinator = new HostWorkerExecutionCoordinator(repository, relay);
      const execution = coordinator.execute(
        canonicalProtoBytes(ExecutionLeaseSchema, token),
      );
      await relay.waitingForInterrupt;
      const cutoff = repository.beginAgentTurnExecutionLeaseInterruption(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid: token.executionLeaseUid,
          reasonRef: "autonomy_stopped",
        }),
        ExecutionLeaseState.REVOKED,
        1n,
        timestamp(5),
        undefined,
        { requestingParticipantUid: "prt_owner" },
      );
      const result: DurableAutonomySessionEndResult = {
        response: create(RevokeAutonomySessionResponseSchema, {
          session: create(AutonomySessionSchema, {
            autonomySessionUid: "aut_00000000000070008000000000000001",
            state: AutonomyState.REVOKED,
          }),
        }),
        replayed: false,
        grantAuditEnvelopes: [],
        leaseCutoffs: [cutoff],
        recoverySuccessorCutoffs: [],
      };

      coordinator.adoptAutonomySessionEnd(result);
      coordinator.adoptAutonomySessionEnd(result);
      expect(relay.interruptionBodies).toEqual([]);
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.REVOKED);

      const delivered = await coordinator.deliverAutonomySessionEnd(result);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.status).toBe("fulfilled");
      expect(relay.interruptionBodies).toHaveLength(1);
      expect(await execution).toMatchObject({
        outcome: "interrupted",
        acknowledgement: {
          state: ExecutionLeaseState.REVOKED,
        },
      });
    } finally {
      repository.close();
    }
  });

test("owns one rearmable temporal-authority deadline loop", async () => {
    const scheduler = new ManualDeadlineScheduler(NOW);
    const events: string[] = [];
    let deadline:
      MessageShape<typeof TimestampSchema> | undefined = timestamp(10);
    let observer: (() => void) | undefined;
    const emptyGrantExpiry = () => ({
      grantAuditEnvelopes: [],
      expiredGrantUids: [],
      leaseCutoffs: [],
      recoverySuccessorCutoffs: [],
      pendingGenerationTeardowns: [],
    });
    const repository = {
      trustedNow: () => scheduler.now(),
      observeGrantAuditCommits(listener: () => void) {
        observer = listener;
        return () => {
          observer = undefined;
        };
      },
      nextAuthorityExpiryDeadline() {
        events.push("query");
        return deadline === undefined
          ? undefined
          : {
            source: "grant" as const,
            authorityUid: "grt_deadline",
            expiresAt: deadline,
          };
      },
      materializeExpiredAutonomySessions(forceAt: unknown, at: Date) {
        events.push(`autonomy:${at.getTime()}:${forceAt !== undefined}`);
        return [];
      },
      materializeExpiredGrantAuthority(forceAt: unknown, at: Date) {
        events.push(`grant:${at.getTime()}:${forceAt !== undefined}`);
        if (at.getTime() > NOW.getTime()) {
          deadline = undefined;
          observer?.();
        }
        return emptyGrantExpiry();
      },
    } as unknown as DurableSpaceLedgerRepository;
    const relay = {
      start() { throw new Error("unreachable"); },
      advance() { throw new Error("unreachable"); },
      interrupt() { throw new Error("unreachable"); },
      finish() { throw new Error("unreachable"); },
      abort() { throw new Error("unreachable"); },
    } as WorkerRelay;
    const coordinator = new HostWorkerExecutionCoordinator(
      repository,
      relay,
      { scheduler },
    );

    coordinator.startAuthorityExpiryOwnership();
    coordinator.startAuthorityExpiryOwnership();
    expect(events).toEqual([
      `autonomy:${NOW.getTime()}:true`,
      `grant:${NOW.getTime()}:true`,
      "query",
    ]);
    deadline = timestamp(5);
    observer?.();
    await drainMicrotasks();
    expect(events).toEqual([
      `autonomy:${NOW.getTime()}:true`,
      `grant:${NOW.getTime()}:true`,
      "query",
      "query",
    ]);

    scheduler.advanceTo(new Date(NOW.getTime() + 5_000));
    await drainMicrotasks();
    expect(events).toEqual([
      `autonomy:${NOW.getTime()}:true`,
      `grant:${NOW.getTime()}:true`,
      "query",
      "query",
      `autonomy:${NOW.getTime() + 5_000}:true`,
      `grant:${NOW.getTime() + 5_000}:true`,
      "query",
    ]);

    await coordinator.stopAuthorityExpiryOwnership();
    scheduler.advanceTo(new Date(NOW.getTime() + 10_000));
    await drainMicrotasks();
    expect(events).toHaveLength(7);
    expect(observer).toBeUndefined();
  });

test("keeps expiry ownership live when post-commit autonomy adoption fails", async () => {
    const scheduler = new ManualDeadlineScheduler(NOW);
    const events: string[] = [];
    let startup = true;
    let deadlineLive = true;
    const autonomyResult: DurableAutonomySessionEndResult = {
      response: create(RevokeAutonomySessionResponseSchema, {
        session: create(AutonomySessionSchema, {
          autonomySessionUid: "aut_00000000000070008000000000000002",
          state: AutonomyState.EXPIRED,
        }),
      }),
      replayed: false,
      grantAuditEnvelopes: [],
      leaseCutoffs: [],
      recoverySuccessorCutoffs: [],
    };
    const emptyGrantExpiry = {
      grantAuditEnvelopes: [],
      expiredGrantUids: [],
      leaseCutoffs: [],
      recoverySuccessorCutoffs: [],
      pendingGenerationTeardowns: [],
    };
    const repository = {
      observeGrantAuditCommits() {
        return () => {};
      },
      nextAuthorityExpiryDeadline() {
        events.push("query");
        return deadlineLive
          ? {
            source: "autonomy" as const,
            authorityUid: autonomyResult.response.session!.autonomySessionUid,
            expiresAt: timestamp(1),
          }
          : undefined;
      },
      materializeExpiredAutonomySessions() {
        if (startup) return [];
        deadlineLive = false;
        return [autonomyResult];
      },
      materializeExpiredGrantAuthority() {
        startup = false;
        return emptyGrantExpiry;
      },
    } as unknown as DurableSpaceLedgerRepository;
    const relay = {
      start() { throw new Error("unreachable"); },
      advance() { throw new Error("unreachable"); },
      interrupt() { throw new Error("unreachable"); },
      finish() { throw new Error("unreachable"); },
      abort() { throw new Error("unreachable"); },
    } as WorkerRelay;
    class AdoptionProbeCoordinator
      extends HostWorkerExecutionCoordinator {
      override adoptGrantExpiry(): void {
        events.push("adopt-grant");
      }
      override adoptAutonomySessionEnd(): void {
        events.push("adopt-autonomy");
        throw new Error("injected post-commit adoption failure");
      }
      override async deliverGrantExpiry(): Promise<
        readonly PromiseSettledResult<unknown>[]
      > {
        events.push("deliver-grant");
        return [];
      }
      override async deliverAutonomySessionEnd(): Promise<
        readonly PromiseSettledResult<unknown>[]
      > {
        events.push("deliver-autonomy");
        return [];
      }
    }
    const coordinator = new AdoptionProbeCoordinator(repository, relay, {
      scheduler,
      forceRetryMs: 100,
    });

    coordinator.startAuthorityExpiryOwnership();
    expect(events).toEqual(["adopt-grant", "deliver-grant", "query"]);
    scheduler.advanceTo(new Date(NOW.getTime() + 1_000));
    await drainMicrotasks();
    expect(events).toEqual([
      "adopt-grant",
      "deliver-grant",
      "query",
      "adopt-grant",
      "adopt-autonomy",
      "deliver-autonomy",
      "deliver-grant",
    ]);
    scheduler.advanceTo(new Date(NOW.getTime() + 1_100));
    await drainMicrotasks();
    expect(events.at(-1)).toBe("query");
    await coordinator.stopAuthorityExpiryOwnership();
  });

test("backs a failed due authority sweep off instead of hot-looping", async () => {
    const scheduler = new ManualDeadlineScheduler(NOW);
    let attempts = 0;
    const repository = {
      observeGrantAuditCommits() {
        return () => {};
      },
      nextAuthorityExpiryDeadline: () => ({
        source: "grant" as const,
        authorityUid: "grt_due",
        expiresAt: timestamp(1),
      }),
      materializeExpiredAutonomySessions(_forceAt: unknown, at: Date) {
        if (at.getTime() === NOW.getTime()) return [];
        attempts += 1;
        throw new Error("missing cleanup proof");
      },
      materializeExpiredGrantAuthority: () => ({
        grantAuditEnvelopes: [],
        expiredGrantUids: [],
        leaseCutoffs: [],
        recoverySuccessorCutoffs: [],
        pendingGenerationTeardowns: [],
      }),
    } as unknown as DurableSpaceLedgerRepository;
    const relay = {
      start() { throw new Error("unreachable"); },
      advance() { throw new Error("unreachable"); },
      interrupt() { throw new Error("unreachable"); },
      finish() { throw new Error("unreachable"); },
      abort() { throw new Error("unreachable"); },
    } as WorkerRelay;
    const coordinator = new HostWorkerExecutionCoordinator(
      repository,
      relay,
      { scheduler, forceRetryMs: 100 },
    );

    coordinator.startAuthorityExpiryOwnership();
    await drainMicrotasks();
    expect(attempts).toBe(0);
    scheduler.advanceTo(new Date(NOW.getTime() + 1_000));
    await drainMicrotasks();
    expect(attempts).toBe(1);
    await drainMicrotasks();
    expect(attempts).toBe(1);
    scheduler.advanceTo(new Date(NOW.getTime() + 1_099));
    await drainMicrotasks();
    expect(attempts).toBe(1);
    scheduler.advanceTo(new Date(NOW.getTime() + 1_100));
    await drainMicrotasks();
    expect(attempts).toBe(2);
    await coordinator.stopAuthorityExpiryOwnership();
  });

test("surfaces authority expiry loop failures through shutdown", async () => {
    const failure = new Error("deadline scheduler failed");
    const scheduler = {
      now: () => NOW,
      waitUntil: () => Promise.reject(failure),
    };
    const repository = {
      observeGrantAuditCommits() {
        return () => {};
      },
      nextAuthorityExpiryDeadline: () => ({
        source: "grant" as const,
        authorityUid: "grt_due",
        expiresAt: timestamp(1),
      }),
      materializeExpiredAutonomySessions: () => [],
      materializeExpiredGrantAuthority: () => ({
        grantAuditEnvelopes: [],
        expiredGrantUids: [],
        leaseCutoffs: [],
        recoverySuccessorCutoffs: [],
        pendingGenerationTeardowns: [],
      }),
    } as unknown as DurableSpaceLedgerRepository;
    const relay = {
      start() { throw new Error("unreachable"); },
      advance() { throw new Error("unreachable"); },
      interrupt() { throw new Error("unreachable"); },
      finish() { throw new Error("unreachable"); },
      abort() { throw new Error("unreachable"); },
    } as WorkerRelay;
    const coordinator = new HostWorkerExecutionCoordinator(
      repository,
      relay,
      { scheduler },
    );

    coordinator.startAuthorityExpiryOwnership();
    await drainMicrotasks();

    await expect(coordinator.stopAuthorityExpiryOwnership()).rejects.toBe(failure);
  });

test("clears authority expiry ownership after surfacing a loop failure", async () => {
    const failure = new Error("deadline scheduler failed");
    let observers = 0;
    const scheduler = {
      now: () => NOW,
      waitUntil: () => Promise.reject(failure),
    };
    const repository = {
      observeGrantAuditCommits() {
        observers += 1;
        return () => {};
      },
      nextAuthorityExpiryDeadline: () => ({
        source: "grant" as const,
        authorityUid: "grt_due",
        expiresAt: timestamp(1),
      }),
      materializeExpiredAutonomySessions: () => [],
      materializeExpiredGrantAuthority: () => ({
        grantAuditEnvelopes: [],
        expiredGrantUids: [],
        leaseCutoffs: [],
        recoverySuccessorCutoffs: [],
        pendingGenerationTeardowns: [],
      }),
    } as unknown as DurableSpaceLedgerRepository;
    const relay = {
      start() { throw new Error("unreachable"); },
      advance() { throw new Error("unreachable"); },
      interrupt() { throw new Error("unreachable"); },
      finish() { throw new Error("unreachable"); },
      abort() { throw new Error("unreachable"); },
    } as WorkerRelay;
    const coordinator = new HostWorkerExecutionCoordinator(
      repository,
      relay,
      { scheduler },
    );

    coordinator.startAuthorityExpiryOwnership();
    await drainMicrotasks();
    await expect(coordinator.stopAuthorityExpiryOwnership()).rejects.toBe(failure);

    coordinator.startAuthorityExpiryOwnership();

    expect(observers).toBe(2);
    await drainMicrotasks();
    await expect(coordinator.stopAuthorityExpiryOwnership()).rejects.toBe(failure);
  });

test("clears authority expiry ownership when commit observer subscription fails", () => {
    const failure = new Error("subscription failed");
    let attempts = 0;
    const repository = {
      observeGrantAuditCommits() {
        attempts += 1;
        throw failure;
      },
      nextAuthorityExpiryDeadline: () => undefined,
      materializeExpiredAutonomySessions: () => [],
      materializeExpiredGrantAuthority: () => ({
        grantAuditEnvelopes: [],
        expiredGrantUids: [],
        leaseCutoffs: [],
        recoverySuccessorCutoffs: [],
        pendingGenerationTeardowns: [],
      }),
    } as unknown as DurableSpaceLedgerRepository;
    const relay = {
      start() { throw new Error("unreachable"); },
      advance() { throw new Error("unreachable"); },
      interrupt() { throw new Error("unreachable"); },
      finish() { throw new Error("unreachable"); },
      abort() { throw new Error("unreachable"); },
    } as WorkerRelay;
    const coordinator = new HostWorkerExecutionCoordinator(
      repository,
      relay,
    );

    expect(() => coordinator.startAuthorityExpiryOwnership()).toThrow(failure);
    expect(() => coordinator.startAuthorityExpiryOwnership()).toThrow(failure);
    expect(attempts).toBe(2);
  });

test("ceilings a sub-millisecond authority deadline before sweeping", async () => {
    const scheduler = new ManualDeadlineScheduler(NOW);
    let sweeps = 0;
    let startup = true;
    let deadlineLive = true;
    const repository = {
      observeGrantAuditCommits() {
        return () => {};
      },
      nextAuthorityExpiryDeadline: () =>
        deadlineLive
          ? {
            source: "grant" as const,
            authorityUid: "grt_submillisecond",
            expiresAt: create(TimestampSchema, {
              seconds: BigInt(Math.floor(NOW.getTime() / 1_000)),
              nanos: 500_000_001,
            }),
          }
          : undefined,
      materializeExpiredAutonomySessions() {
        if (startup) return [];
        sweeps += 1;
        deadlineLive = false;
        return [];
      },
      materializeExpiredGrantAuthority() {
        startup = false;
        return {
          grantAuditEnvelopes: [],
          expiredGrantUids: [],
          leaseCutoffs: [],
          recoverySuccessorCutoffs: [],
          pendingGenerationTeardowns: [],
        };
      },
    } as unknown as DurableSpaceLedgerRepository;
    const relay = {
      start() { throw new Error("unreachable"); },
      advance() { throw new Error("unreachable"); },
      interrupt() { throw new Error("unreachable"); },
      finish() { throw new Error("unreachable"); },
      abort() { throw new Error("unreachable"); },
    } as WorkerRelay;
    const coordinator = new HostWorkerExecutionCoordinator(
      repository,
      relay,
      { scheduler },
    );

    coordinator.startAuthorityExpiryOwnership();
    scheduler.advanceTo(new Date(NOW.getTime() + 500));
    await drainMicrotasks();
    expect(sweeps).toBe(0);
    scheduler.advanceTo(new Date(NOW.getTime() + 501));
    await drainMicrotasks();
    expect(sweeps).toBe(1);
    await coordinator.stopAuthorityExpiryOwnership();
  });
});
