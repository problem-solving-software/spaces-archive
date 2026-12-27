import { describe, expect, test } from "bun:test";
import {
  deferred,
  drainMicrotasks,
  NOW,
  openPrepared,
  timestamp,
  TurnStatus,
  waitForCondition,
} from "./host-worker-execution-test-support.ts";
import {
  HostedAgentExecutionRuntime,
} from "./hosted-agent-execution-runtime.ts";
import {
  dispatchOptions,
  fakeExecution,
  inertBridge,
  observeStartup,
  patchStartup,
} from "./hosted-agent-execution-runtime-helpers.ts";

describe("HostedAgentExecutionRuntime", () => {
test("runs startup recovery before expiry ownership and dispatch exposure without owning bridge lifecycle", async () => {
    const repository = openPrepared();
    const events: string[] = [];
    observeStartup(repository, events);
    const runtime = new HostedAgentExecutionRuntime({
      bridge: inertBridge(events),
      repository,
      dispatch: dispatchOptions(repository),
    });
    patchStartup(runtime, events);

    expect(runtime.lifecycle).toBe("STOPPED");
    expect(runtime.coordinator.coordinatesRepository(repository)).toBe(true);
    await runtime.start();

    expect(runtime.lifecycle).toBe("STARTED");
    expect(events.slice(0, 5)).toEqual([
      "ask-recovery",
      "interruption-recovery",
      "expiry-start",
      "interruption-recovery",
      "dispatch-start",
    ]);
    expect(events).not.toContain("bridge-connect");
    expect(events).not.toContain("bridge-ready");
    expect(events).not.toContain("bridge-close");

    await runtime.stop();
    repository.close();
  });

test("awaits settled interruption recovery before expiry ownership and dispatch exposure", async () => {
    const repository = openPrepared();
    const events: string[] = [];
    observeStartup(repository, events);
    const recoveryBarrier = deferred<number>();
    const runtime = new HostedAgentExecutionRuntime({
      bridge: inertBridge(events),
      repository,
      dispatch: dispatchOptions(repository),
    });
    patchStartup(runtime, events, {
      pendingInterruptionRecovery: async () => {
        events.push("interruption-recovery-start");
        return recoveryBarrier.promise;
      },
    });

    const starting = runtime.start();
    await drainMicrotasks();

    expect(runtime.lifecycle).toBe("STARTING");
    expect(events).toEqual(["ask-recovery", "interruption-recovery-start"]);

    recoveryBarrier.resolve(1);
    await starting;

    expect(runtime.lifecycle).toBe("STARTED");
    expect(events.slice(0, 5)).toEqual([
      "ask-recovery",
      "interruption-recovery-start",
      "expiry-start",
      "interruption-recovery-start",
      "dispatch-start",
    ]);
    await runtime.stop();
    repository.close();
  });

test("rolls back expiry ownership and exposes no subscription when dispatch start fails", async () => {
    const repository = openPrepared();
    const failure = new Error("subscription failed");
    const events: string[] = [];
    observeStartup(repository, events, { throwOnObserve: failure });
    const runtime = new HostedAgentExecutionRuntime({
      bridge: inertBridge(events),
      repository,
      dispatch: dispatchOptions(repository),
    });
    patchStartup(runtime, events);

    await expect(runtime.start()).rejects.toBe(failure);

    expect(runtime.lifecycle).toBe("STOPPED");
    expect(events).toEqual([
      "ask-recovery",
      "interruption-recovery",
      "expiry-start",
      "interruption-recovery",
      "dispatch-start",
      "expiry-stop",
    ]);
    repository.close();
  });

test("shares in-flight start and stop promises", async () => {
    const repository = openPrepared();
    const events: string[] = [];
    observeStartup(repository, events);
    const askRecovery = deferred<number>();
    const stopAuthority = deferred<void>();
    const runtime = new HostedAgentExecutionRuntime({
      bridge: inertBridge(events),
      repository,
      dispatch: dispatchOptions(repository),
    });
    patchStartup(runtime, events, {
      askRecovery: async () => {
        events.push("ask-recovery");
        return askRecovery.promise;
      },
      stopAuthority: () => {
        events.push("expiry-stop");
        return stopAuthority.promise;
      },
    });

    const firstStart = runtime.start();
    const secondStart = runtime.start();
    expect(secondStart).toBe(firstStart);
    expect(runtime.lifecycle).toBe("STARTING");
    askRecovery.resolve(0);
    await firstStart;
    expect(runtime.lifecycle).toBe("STARTED");

    const firstStop = runtime.stop();
    const secondStop = runtime.stop();
    expect(secondStop).toBe(firstStop);
    expect(runtime.lifecycle).toBe("STOPPING");
    stopAuthority.resolve();
    await firstStop;
    expect(runtime.lifecycle).toBe("STOPPED");
    repository.close();
  });

test("rejects a new start while shutdown is draining", async () => {
    const repository = openPrepared();
    const events: string[] = [];
    observeStartup(repository, events);
    const stopAuthority = deferred<void>();
    const runtime = new HostedAgentExecutionRuntime({
      bridge: inertBridge(events),
      repository,
      dispatch: dispatchOptions(repository),
    });
    patchStartup(runtime, events, {
      stopAuthority: () => {
        events.push("expiry-stop");
        return stopAuthority.promise;
      },
    });

    await runtime.start();
    const stopping = runtime.stop();
    expect(runtime.lifecycle).toBe("STOPPING");

    await expect(runtime.start()).rejects.toThrow(/stopping/i);

    stopAuthority.resolve();
    await stopping;
    repository.close();
  });

test("stop during STARTING waits for startup cleanup and ends stopped", async () => {
    const repository = openPrepared();
    const events: string[] = [];
    observeStartup(repository, events);
    const askRecovery = deferred<number>();
    const runtime = new HostedAgentExecutionRuntime({
      bridge: inertBridge(events),
      repository,
      dispatch: dispatchOptions(repository),
    });
    patchStartup(runtime, events, {
      askRecovery: async () => {
        events.push("ask-recovery");
        return askRecovery.promise;
      },
    });

    const starting = runtime.start();
    const stopping = runtime.stop();
    expect(runtime.lifecycle).toBe("STOPPING");

    askRecovery.resolve(0);
    await expect(starting).rejects.toThrow("startup cancelled");
    await stopping;

    expect(runtime.lifecycle).toBe("STOPPED");
    expect(events).toEqual(["ask-recovery"]);
    repository.close();
  });

test("old stop-during-start cleanup cannot clear a newer restart", async () => {
    const repository = openPrepared();
    const events: string[] = [];
    observeStartup(repository, events);
    const firstAskRecovery = deferred<number>();
    let askRecoveries = 0;
    const runtime = new HostedAgentExecutionRuntime({
      bridge: inertBridge(events),
      repository,
      dispatch: dispatchOptions(repository),
    });
    patchStartup(runtime, events, {
      askRecovery: async () => {
        askRecoveries += 1;
        events.push(`ask-recovery:${askRecoveries}`);
        if (askRecoveries === 1) return firstAskRecovery.promise;
        return 0;
      },
    });

    const firstStart = runtime.start();
    const restart = firstStart.catch(() => runtime.start());
    const stopping = runtime.stop();
    firstAskRecovery.resolve(0);

    await expect(firstStart).rejects.toThrow("startup cancelled");
    await restart;
    await stopping;

    expect(runtime.lifecycle).toBe("STARTED");
    expect(events).toContain("dispatch-start");
    await runtime.stop();
    repository.close();
  });

test("waits for a second settled interruption barrier after expiry ownership before dispatch exposure", async () => {
    const repository = openPrepared();
    const events: string[] = [];
    observeStartup(repository, events);
    const postExpiryBarrier = deferred<number>();
    let barrierCalls = 0;
    const runtime = new HostedAgentExecutionRuntime({
      bridge: inertBridge(events),
      repository,
      dispatch: dispatchOptions(repository),
    });
    patchStartup(runtime, events, {
      pendingInterruptionRecovery: async () => {
        barrierCalls += 1;
        events.push(`interruption-recovery:${barrierCalls}`);
        if (barrierCalls === 2) return postExpiryBarrier.promise;
        return 0;
      },
    });

    const starting = runtime.start();
    await drainMicrotasks();

    expect(runtime.lifecycle).toBe("STARTING");
    expect(events).toEqual([
      "ask-recovery",
      "interruption-recovery:1",
      "expiry-start",
      "interruption-recovery:2",
    ]);

    postExpiryBarrier.resolve(0);
    await starting;

    expect(runtime.lifecycle).toBe("STARTED");
    expect(events.slice(0, 5)).toEqual([
      "ask-recovery",
      "interruption-recovery:1",
      "expiry-start",
      "interruption-recovery:2",
      "dispatch-start",
    ]);
    await runtime.stop();
    repository.close();
  });

test("reports authority expiry loop failure and auto-stops the runtime", async () => {
    const repository = openPrepared();
    const failure = new Error("deadline scheduler failed");
    const events: string[] = [];
    const failures: unknown[] = [];
    observeStartup(repository, events);
    repository.nextAuthorityExpiryDeadline = () => ({
      source: "grant" as const,
      authorityUid: "grt_due",
      expiresAt: timestamp(1),
    });
    const runtime = new HostedAgentExecutionRuntime({
      bridge: inertBridge(events),
      repository,
      coordinatorOptions: {
        scheduler: {
          now: () => NOW,
          waitUntil: () => Promise.reject(failure),
        },
      },
      dispatch: dispatchOptions(repository),
      onRuntimeFailed: (error) => {
        failures.push(error);
      },
    });
    runtime.coordinator.recoverLostAgentTurnAsksBeforePresence = async () => {
      events.push("ask-recovery");
      return 0;
    };
    runtime.coordinator.recoverPendingInterruptionsUntilSettled = async () => {
      events.push("interruption-recovery");
      return 0;
    };
    runtime.coordinator.execute = async () => fakeExecution();

    await runtime.start();
    await waitForCondition(() => failures.length === 1);
    await waitForCondition(() => runtime.lifecycle === "STOPPED");

    expect(failures).toEqual([failure]);
    expect(events).toContain("dispatch-unsubscribe");
    await runtime.stop();
    repository.close();
  });

test("contains a rejected async constructor failure diagnostic", async () => {
    const repository = openPrepared();
    const failure = new Error("deadline scheduler failed");
    const diagnosticFailure = new Error("diagnostic sink rejected");
    observeStartup(repository, []);
    repository.nextAuthorityExpiryDeadline = () => ({
      source: "grant" as const,
      authorityUid: "grt_due",
      expiresAt: timestamp(1),
    });
    const runtime = new HostedAgentExecutionRuntime({
      bridge: inertBridge(),
      repository,
      coordinatorOptions: {
        scheduler: {
          now: () => NOW,
          waitUntil: () => Promise.reject(failure),
        },
      },
      dispatch: dispatchOptions(repository),
      onRuntimeFailed: () => Promise.reject(diagnosticFailure),
    });
    runtime.coordinator.recoverLostAgentTurnAsksBeforePresence = async () => 0;
    runtime.coordinator.recoverPendingInterruptionsUntilSettled = async () => 0;
    runtime.coordinator.execute = async () => fakeExecution();

    await runtime.start();
    await waitForCondition(() => runtime.lifecycle === "STOPPED");
    await drainMicrotasks();

    expect(runtime.lifecycle).toBe("STOPPED");
    repository.close();
  });

test("replays a fatal authority expiry failure to observers registered after shutdown", async () => {
    const repository = openPrepared();
    const failure = new Error("deadline scheduler failed");
    observeStartup(repository, []);
    repository.nextAuthorityExpiryDeadline = () => ({
      source: "grant" as const,
      authorityUid: "grt_due",
      expiresAt: timestamp(1),
    });
    const runtime = new HostedAgentExecutionRuntime({
      bridge: inertBridge(),
      repository,
      coordinatorOptions: {
        scheduler: {
          now: () => NOW,
          waitUntil: () => Promise.reject(failure),
        },
      },
      dispatch: dispatchOptions(repository),
    });
    runtime.coordinator.recoverLostAgentTurnAsksBeforePresence = async () => 0;
    runtime.coordinator.recoverPendingInterruptionsUntilSettled = async () => 0;
    runtime.coordinator.execute = async () => fakeExecution();

    await runtime.start();
    await waitForCondition(() => runtime.lifecycle === "STOPPED");
    const observed: unknown[] = [];
    const unsubscribe = runtime.onRuntimeFailed((error) => {
      observed.push(error);
    });

    expect(observed).toEqual([failure]);
    unsubscribe();
    repository.close();
  });

test("ordinary fatal observer can call stop without deadlocking runtime shutdown", async () => {
    const repository = openPrepared();
    const failure = new Error("deadline scheduler failed");
    const expiryFailure = deferred<void>();
    const observed: unknown[] = [];
    observeStartup(repository, []);
    repository.nextAuthorityExpiryDeadline = () => ({
      source: "grant" as const,
      authorityUid: "grt_due",
      expiresAt: timestamp(1),
    });
    const runtime = new HostedAgentExecutionRuntime({
      bridge: inertBridge(),
      repository,
      coordinatorOptions: {
        scheduler: {
          now: () => NOW,
          waitUntil: () => expiryFailure.promise,
        },
      },
      dispatch: dispatchOptions(repository),
    });
    runtime.coordinator.recoverLostAgentTurnAsksBeforePresence = async () => 0;
    runtime.coordinator.recoverPendingInterruptionsUntilSettled = async () => 0;
    runtime.coordinator.execute = async () => fakeExecution();
    runtime.onRuntimeFailed((error) => {
      observed.push(error);
      return runtime.stop();
    });

    await runtime.start();
    expiryFailure.reject(failure);

    await waitForCondition(() => observed.length === 1);
    await waitForCondition(() => runtime.lifecycle === "STOPPED", 10);

    expect(observed).toEqual([failure]);
    repository.close();
  });

test("runs fatal pre-stop phase before ordinary failure observers", async () => {
    const repository = openPrepared();
    const failure = new Error("deadline scheduler failed");
    const expiryFailure = deferred<void>();
    const listenerStopped = deferred<void>();
    const events: string[] = [];
    observeStartup(repository, []);
    repository.nextAuthorityExpiryDeadline = () => ({
      source: "grant" as const,
      authorityUid: "grt_due",
      expiresAt: timestamp(1),
    });
    const runtime = new HostedAgentExecutionRuntime({
      bridge: inertBridge(),
      repository,
      coordinatorOptions: {
        scheduler: {
          now: () => NOW,
          waitUntil: () => expiryFailure.promise,
        },
      },
      dispatch: dispatchOptions(repository),
    });
    runtime.coordinator.recoverLostAgentTurnAsksBeforePresence = async () => 0;
    runtime.coordinator.recoverPendingInterruptionsUntilSettled = async () => 0;
    runtime.coordinator.execute = async () => fakeExecution();
    runtime.onRuntimeFailureBeforeStop(() => {
      events.push("prestop-start");
      return listenerStopped.promise;
    });
    runtime.onRuntimeFailed(() => {
      events.push("ordinary-observer");
    });

    await runtime.start();
    expiryFailure.reject(failure);
    await waitForCondition(() => events.includes("ordinary-observer"));
    await waitForCondition(() => events.includes("prestop-start"));

    expect(events.indexOf("prestop-start")).toBeLessThan(
      events.indexOf("ordinary-observer"),
    );

    listenerStopped.resolve();
    await waitForCondition(() => runtime.lifecycle === "STOPPED");
    repository.close();
  });

test("fatal authority expiry waits for listener-stop phase before dispatch drain", async () => {
    const repository = openPrepared();
    const failure = new Error("deadline scheduler failed");
    const expiryFailure = deferred<void>();
    const listenerStopped = deferred<void>();
    const events: string[] = [];
    observeStartup(repository, events);
    repository.nextAuthorityExpiryDeadline = () => ({
      source: "grant" as const,
      authorityUid: "grt_due",
      expiresAt: timestamp(1),
    });
    const runtime = new HostedAgentExecutionRuntime({
      bridge: inertBridge(events),
      repository,
      coordinatorOptions: {
        scheduler: {
          now: () => NOW,
          waitUntil: () => expiryFailure.promise,
        },
      },
      dispatch: dispatchOptions(repository),
    });
    runtime.coordinator.recoverLostAgentTurnAsksBeforePresence = async () => 0;
    runtime.coordinator.recoverPendingInterruptionsUntilSettled = async () => 0;
    runtime.coordinator.execute = async () => fakeExecution();
    runtime.coordinator.stopAuthorityExpiryOwnership = async () => {
      events.push("expiry-stop");
    };
    runtime.onRuntimeFailureBeforeStop(async () => {
      events.push("listener-stop-start");
      await listenerStopped.promise;
      events.push("listener-stop-finish");
    });

    await runtime.start();
    expiryFailure.reject(failure);
    await waitForCondition(() => events.includes("listener-stop-start"));
    await drainMicrotasks();

    expect(events).not.toContain("dispatch-unsubscribe");
    expect(events).not.toContain("expiry-stop");

    listenerStopped.resolve();
    await waitForCondition(() => runtime.lifecycle === "STOPPED");

    expect(events.slice(events.indexOf("listener-stop-start"))).toEqual([
      "listener-stop-start",
      "listener-stop-finish",
      "dispatch-unsubscribe",
      "expiry-stop",
    ]);
    repository.close();
  });

test("keeps expiry ownership live while dispatch stop drains issued work", async () => {
    const repository = openPrepared();
    const events: string[] = [];
    observeStartup(repository, events);
    const releaseExecution = deferred<void>();
    const runtime = new HostedAgentExecutionRuntime({
      bridge: inertBridge(events),
      repository,
      dispatch: dispatchOptions(repository),
    });
    patchStartup(runtime, events, {
      execute: async () => {
        events.push("execute-start");
        await releaseExecution.promise;
        events.push("execute-finish");
        return fakeExecution();
      },
    });

    await runtime.start();
    await waitForCondition(() => events.includes("execute-start"));
    const stopping = runtime.stop();
    await Promise.resolve();

    expect(runtime.lifecycle).toBe("STOPPING");
    expect(events).not.toContain("expiry-stop");
    expect(repository.snapshot("spc_alpha").turns.find((turn) => turn.turnUid === "trn_agent")
      ?.status).toBe(TurnStatus.QUEUED);

    releaseExecution.resolve();
    await stopping;

    expect(events.slice(events.indexOf("execute-start"))).toEqual([
      "execute-start",
      "dispatch-unsubscribe",
      "execute-finish",
      "expiry-stop",
    ]);
    expect(runtime.lifecycle).toBe("STOPPED");
    repository.close();
  });
});
