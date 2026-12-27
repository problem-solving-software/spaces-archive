import { expect, test } from "bun:test";
import {
  deferred,
  drainMicrotasks,
  dispatchOptions,
  HostedAgentExecutionRuntime,
  inertBridge,
  observeStartup,
  openPrepared,
  patchStartup,
} from "./hosted-agent-execution-runtime-helpers.ts";

test("runs recovery before the pre-dispatch hook and dispatch start", async () => {
  const repository = openPrepared();
  const events: string[] = [];
  observeStartup(repository, events);
  const runtime = new HostedAgentExecutionRuntime({
    bridge: inertBridge(events), repository, dispatch: dispatchOptions(repository),
    beforeDispatchStart: () => { events.push("before-dispatch"); },
  });
  patchStartup(runtime, events);
  await runtime.start();
  expect(events.slice(0, 6)).toEqual([
    "ask-recovery", "interruption-recovery", "expiry-start", "interruption-recovery",
    "before-dispatch", "dispatch-start",
  ]);
  await runtime.stop();
  repository.close();
});

test("keeps dispatch blocked while the pre-dispatch hook is pending", async () => {
  const repository = openPrepared();
  const events: string[] = [];
  observeStartup(repository, events);
  const hook = deferred<void>();
  const runtime = new HostedAgentExecutionRuntime({
    bridge: inertBridge(events), repository, dispatch: dispatchOptions(repository),
    beforeDispatchStart: async () => { events.push("before-dispatch-start"); await hook.promise; events.push("before-dispatch-end"); },
  });
  patchStartup(runtime, events);
  const starting = runtime.start();
  await drainMicrotasks();
  expect(runtime.lifecycle).toBe("STARTING");
  expect(events).toContain("before-dispatch-start");
  expect(events).not.toContain("dispatch-start");
  hook.resolve();
  await starting;
  expect(events).toContain("dispatch-start");
  await runtime.stop();
  repository.close();
});

test("stop during the pre-dispatch hook prevents dispatch exposure", async () => {
  const repository = openPrepared();
  const events: string[] = [];
  observeStartup(repository, events);
  const hook = deferred<void>();
  const runtime = new HostedAgentExecutionRuntime({
    bridge: inertBridge(events), repository, dispatch: dispatchOptions(repository),
    beforeDispatchStart: () => hook.promise,
  });
  patchStartup(runtime, events);
  const starting = runtime.start();
  await drainMicrotasks();
  const stopping = runtime.stop();
  hook.resolve();
  await expect(starting).rejects.toThrow("startup cancelled");
  await stopping;
  expect(events).not.toContain("dispatch-start");
  expect(runtime.lifecycle).toBe("STOPPED");
  repository.close();
});

test("a rejected pre-dispatch hook rolls back expiry ownership", async () => {
  const repository = openPrepared();
  const events: string[] = [];
  observeStartup(repository, events);
  const failure = new Error("preflight failed");
  const runtime = new HostedAgentExecutionRuntime({
    bridge: inertBridge(events), repository, dispatch: dispatchOptions(repository),
    beforeDispatchStart: () => { throw failure; },
  });
  patchStartup(runtime, events);
  await expect(runtime.start()).rejects.toBe(failure);
  expect(events).not.toContain("dispatch-start");
  expect(events).toContain("expiry-stop");
  expect(runtime.lifecycle).toBe("STOPPED");
  repository.close();
});
