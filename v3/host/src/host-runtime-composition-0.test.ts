import { describe, expect, test } from "bun:test";
import type {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  bindPrincipalAuthorizationGrantAskController,
  bindRecoveredAgentTurnAskController,
  bindRecoveredAutonomySessionRevocationController,
  bindRecoveredBudgetUpdateController,
  bindRecoveredGrantRevocationController,
  bindRecoveredPrincipalReadController,
  bindRecoveredWireAskController,
  composeRecoveredHostRuntime,
  ownRecoveredHostListenerLifecycle,
  preparePrincipalAuthorizationGrantAskController,
  serveRecoveredSpacesWebSocket,
  type HostRecoveredRuntimeLifecycle,
  type HostStartupRecovery,
} from "./host-runtime-composition.ts";
import type {
  HostRouterConfiguration,
} from "./host-router.ts";
import type {
  DurableHostSecurityStore,
} from "./durable-host-security.ts";
import {
  DurablePrincipalAuthorizationCoordinator,
} from "./principal-authorization-coordinator.ts";
import {
  DurableWireAskController,
} from "./durable-wire-ask-controller.ts";
import {
  HostWorkerExecutionCoordinator,
} from "./host-worker-execution-coordinator.ts";
import {
  deferred,
  repositoryIdentity,
} from "./host-runtime-composition-helpers.ts";

describe("Host runtime composition", () => {
test("binds Budget updates to the exact recovered Worker coordinator", () => {
    const repository = repositoryIdentity();
    const coordinator = {
      coordinatesRepository: (candidate: DurableSpaceLedgerRepository) =>
        candidate === repository,
    } as HostWorkerExecutionCoordinator;
    const configuration = {
      repository,
    } as HostRouterConfiguration;

    const bound = bindRecoveredBudgetUpdateController(
      configuration,
      coordinator,
    );
    expect(bound.budgetUpdateController).toBe(coordinator);
    expect(bindRecoveredBudgetUpdateController(bound, coordinator)).toBe(bound);
    expect(() => bindRecoveredBudgetUpdateController(
      {
        ...configuration,
        repository: repositoryIdentity(),
      },
      coordinator,
    )).toThrow("must coordinate the Router repository");
    expect(() => bindRecoveredBudgetUpdateController(
      {
        ...configuration,
        budgetUpdateController: {} as NonNullable<
          HostRouterConfiguration["budgetUpdateController"]
        >,
      },
      coordinator,
    )).toThrow("conflicting Budget update controller");
  });

test("binds the exact repository-owned durable wire Ask controller", () => {
    const repository = repositoryIdentity();
    const controller = new DurableWireAskController(repository);
    const configuration = {
      repository,
    } as HostRouterConfiguration;

    const bound = bindRecoveredWireAskController(
      configuration,
      controller,
    );
    expect(bound.askMutationController).toBe(controller);
    expect(bindRecoveredWireAskController(bound, controller)).toBe(bound);
    expect(() => bindRecoveredWireAskController(
      {
        ...configuration,
        repository: repositoryIdentity(),
      },
      controller,
    )).toThrow("must coordinate the Router repository");
    expect(() => bindRecoveredWireAskController(
      {
        ...configuration,
        askMutationController: {
          raiseAsk() {
            throw new Error("split owner");
          },
          answerAsk() {
            throw new Error("split owner");
          },
          cancelAsk() {
            throw new Error("split owner");
          },
        },
      },
      controller,
    )).toThrow("conflicting Ask mutation controller");
  });

test("synchronizes and proves the exact Principal Host before Router exposure", () => {
    const hostUid = "host_018f0e7e2a0b70008000000000000001";
    const digest = new Uint8Array(32).fill(0x41);
    const head = { hostUid, lastSeq: 0, lastDigestSha256: digest };
    const events: string[] = [];
    let ready = false;
    const security = {
      principalAuthorizationHead() {
        events.push("source");
        return head;
      },
    } as unknown as DurableHostSecurityStore;
    const repository = {
      principalAuthorizationReady() {
        events.push("ready");
        return ready;
      },
      invalidatePrincipalAuthorizationReadiness() {
        events.push("invalidate");
        ready = false;
      },
      principalAuthorizationMirrorHead() {
        events.push("mirror");
        return head;
      },
      activatePrincipalAuthorizationMirror() {
        events.push("activate");
        ready = true;
      },
    } as unknown as DurableSpaceLedgerRepository;
    const coordinator = new DurablePrincipalAuthorizationCoordinator(
      security,
      repository,
    );
    const configuration = {
      repository,
      trustStore: security,
      serverHello: { hostUid },
    } as unknown as HostRouterConfiguration;

    const prepared = preparePrincipalAuthorizationGrantAskController(
      configuration,
      coordinator,
    );
    expect(prepared.grantAskAnswerController).toBe(coordinator);
    expect(prepared.principalReadController).toBe(coordinator);
    expect(events).toEqual([
      "invalidate",
      "source",
      "mirror",
      "source",
      "mirror",
      "activate",
      "ready",
      "source",
      "mirror",
    ]);

    expect(() => preparePrincipalAuthorizationGrantAskController(
      {
        ...configuration,
        serverHello: { hostUid: "host_018f0e7e2a0b70008000000000000002" },
      } as HostRouterConfiguration,
      coordinator,
    )).toThrow("not ready for the Router Host");
  });

test("binds Principal reads only to the exact durable security and ledger coordinator", () => {
    const repository = repositoryIdentity();
    const security = {} as DurableHostSecurityStore;
    const coordinator = new DurablePrincipalAuthorizationCoordinator(
      security,
      repository,
    );
    const configuration = {
      repository,
      trustStore: security,
    } as unknown as HostRouterConfiguration;

    const bound = bindRecoveredPrincipalReadController(
      configuration,
      coordinator,
    );
    expect(bound.principalReadController).toBe(coordinator);
    expect(bindRecoveredPrincipalReadController(bound, coordinator)).toBe(bound);

    expect(() => bindRecoveredPrincipalReadController(
      {
        ...configuration,
        repository: repositoryIdentity(),
      },
      coordinator,
    )).toThrow("must coordinate the Router repository");
    expect(() => bindRecoveredPrincipalReadController(
      {
        ...configuration,
        trustStore: {} as DurableHostSecurityStore,
      },
      coordinator,
    )).toThrow("must own the Router durable trust store");
    expect(() => bindRecoveredPrincipalReadController(
      {
        ...configuration,
        principalReadController: {} as NonNullable<
          HostRouterConfiguration["principalReadController"]
        >,
      },
      coordinator,
    )).toThrow("conflicting Principal read controller");
  });

test("binds Grant answers only to the exact durable security and ledger coordinator", () => {
    const repository = repositoryIdentity();
    const security = {} as DurableHostSecurityStore;
    const coordinator = new DurablePrincipalAuthorizationCoordinator(
      security,
      repository,
    );
    const configuration = {
      repository,
      trustStore: security,
    } as unknown as HostRouterConfiguration;

    const bound = bindPrincipalAuthorizationGrantAskController(
      configuration,
      coordinator,
    );
    expect(bound.grantAskAnswerController).toBe(coordinator);
    expect(bound.grantCreationController).toBe(coordinator);
    expect(
      bindPrincipalAuthorizationGrantAskController(bound, coordinator),
    ).toBe(bound);

    expect(() => bindPrincipalAuthorizationGrantAskController(
      {
        ...configuration,
        repository: repositoryIdentity(),
      },
      coordinator,
    )).toThrow("must coordinate the Router repository");
    expect(() => bindPrincipalAuthorizationGrantAskController(
      {
        ...configuration,
        trustStore: {} as DurableHostSecurityStore,
      },
      coordinator,
    )).toThrow("must own the Router durable trust store");
    expect(() => bindPrincipalAuthorizationGrantAskController(
      {
        ...configuration,
        grantAskAnswerController: {
          answerGrantAsk() {
            throw new Error("split owner");
          },
        },
      },
      coordinator,
    )).toThrow("conflicting Grant Ask controller");
    expect(() => bindPrincipalAuthorizationGrantAskController(
      {
        ...configuration,
        grantCreationController: {
          createGrant() {
            throw new Error("split owner");
          },
        },
      },
      coordinator,
    )).toThrow("conflicting Grant creation controller");
  });

test("binds the exact recovered coordinator as the ordinary Ask answer owner", () => {
    const repository = repositoryIdentity();
    const coordinator = {
      coordinatesRepository: (candidate: DurableSpaceLedgerRepository) =>
        candidate === repository,
      supportsAgentTurnAsks: () => true,
      answerAsk: () => {
        throw new Error("not exercised");
      },
    } as unknown as HostWorkerExecutionCoordinator;
    const configuration = {
      repository,
    } as HostRouterConfiguration;

    const bound = bindRecoveredAgentTurnAskController(
      configuration,
      coordinator,
    );
    expect(bound).not.toBe(configuration);
    expect(bound.askAnswerController).toBe(coordinator);
    expect(
      bindRecoveredAgentTurnAskController(bound, coordinator),
    ).toBe(bound);

    expect(() => bindRecoveredAgentTurnAskController(
      {
        ...configuration,
        askAnswerController: {
          answerAsk() {
            throw new Error("split owner");
          },
        },
      },
      coordinator,
    )).toThrow("conflicting Ask answer controller");
  });

test("binds Grant revocation to the recovered Worker coordinator", () => {
    const repository = repositoryIdentity();
    const coordinator = {
      coordinatesRepository: (candidate: DurableSpaceLedgerRepository) =>
        candidate === repository,
      revokeGrant() {
        throw new Error("not exercised");
      },
      deliverGrantRevocation() {
        throw new Error("not exercised");
      },
    } as unknown as HostWorkerExecutionCoordinator;
    const configuration = {
      repository,
    } as HostRouterConfiguration;
    const bound = bindRecoveredGrantRevocationController(
      configuration,
      coordinator,
    );
    expect(bound.grantRevocationController).toBe(coordinator);
    expect(bound.grantExpiryController).toBe(coordinator);
    expect(bindRecoveredGrantRevocationController(bound, coordinator))
      .toBe(bound);
    expect(() => bindRecoveredGrantRevocationController(
      {
        ...configuration,
        repository: repositoryIdentity(),
      },
      coordinator,
    )).toThrow("must coordinate the Router repository");
    expect(() => bindRecoveredGrantRevocationController(
      {
        ...configuration,
        grantRevocationController: {
          revokeGrant() {
            throw new Error("split owner");
          },
          adoptGrantRevocation() {
            throw new Error("split owner");
          },
          adoptGrantExpiry() {
            throw new Error("split owner");
          },
          deliverGrantExpiry() {
            throw new Error("split owner");
          },
          deliverGrantRevocation() {
            throw new Error("split owner");
          },
        },
      },
      coordinator,
    )).toThrow("conflicting Grant revocation controller");
    expect(() => bindRecoveredGrantRevocationController(
      {
        ...configuration,
        grantExpiryController: {
          adoptGrantExpiry() {
            throw new Error("split owner");
          },
          deliverGrantExpiry() {
            throw new Error("split owner");
          },
        },
      },
      coordinator,
    )).toThrow("conflicting Grant expiry controller");
  });

test("binds AutonomySession revocation to the recovered Worker coordinator", () => {
    const repository = repositoryIdentity();
    const coordinator = {
      coordinatesRepository: (candidate: DurableSpaceLedgerRepository) =>
        candidate === repository,
    } as unknown as HostWorkerExecutionCoordinator;
    const configuration = {
      repository,
    } as HostRouterConfiguration;
    const bound = bindRecoveredAutonomySessionRevocationController(
      configuration,
      coordinator,
    );
    expect(bound.autonomySessionRevocationController).toBe(coordinator);
    expect(
      bindRecoveredAutonomySessionRevocationController(bound, coordinator),
    ).toBe(bound);
    expect(() => bindRecoveredAutonomySessionRevocationController(
      {
        ...configuration,
        repository: repositoryIdentity(),
      },
      coordinator,
    )).toThrow("must coordinate the Router repository");
    expect(() => bindRecoveredAutonomySessionRevocationController(
      {
        ...configuration,
        autonomySessionRevocationController: {
          endAutonomySession() {
            throw new Error("split owner");
          },
          adoptAutonomySessionEnd() {
            throw new Error("split owner");
          },
          deliverAutonomySessionEnd() {
            throw new Error("split owner");
          },
        },
      },
      coordinator,
    )).toThrow("conflicting AutonomySession revocation controller");
  });

test("rejects an unavailable or different-repository Agent-Turn Ask owner", () => {
    const repository = repositoryIdentity();
    const configuration = {
      repository,
    } as HostRouterConfiguration;
    const coordinator = (
      coordinates: boolean,
      supported: boolean,
    ) => ({
      coordinatesRepository: () => coordinates,
      supportsAgentTurnAsks: () => supported,
    }) as unknown as HostWorkerExecutionCoordinator;

    expect(() => bindRecoveredAgentTurnAskController(
      configuration,
      coordinator(false, true),
    )).toThrow("must coordinate the Router repository");
    expect(() => bindRecoveredAgentTurnAskController(
      configuration,
      coordinator(true, false),
    )).toThrow("requires the Agent-Turn Ask lane");
  });

test("does not construct Router/Attention or bind a listener while Ask recovery is pending", async () => {
    const repository = repositoryIdentity();
    const askRecovery = deferred<number>();
    const interruptionRecovery = deferred<number>();
    const events: string[] = [];
    const recovery: HostStartupRecovery = {
      coordinatesRepository: (candidate) => candidate === repository,
      recoverLostAgentTurnAsksBeforePresence: () => {
        events.push("ask-recovery-start");
        return askRecovery.promise;
      },
      recoverPendingInterruptionsUntilSettled: () => {
        events.push("interruption-recovery-start");
        return interruptionRecovery.promise;
      },
    };

    const composition = composeRecoveredHostRuntime({
      repository,
      recovery,
      createRouter: () => {
        events.push("router");
        return { kind: "router" };
      },
      serve: (router) => {
        events.push(`listener:${router.kind}`);
        return { kind: "listener" };
      },
    });

    await Promise.resolve();
    expect(events).toEqual(["ask-recovery-start"]);

    askRecovery.resolve(2);
    await Promise.resolve();
    expect(events).toEqual([
      "ask-recovery-start",
      "interruption-recovery-start",
    ]);

    interruptionRecovery.resolve(3);
    await expect(composition).resolves.toEqual({
      router: { kind: "router" },
      listener: { kind: "listener" },
      recovery: {
        recoveredLostAgentTurnAsks: 2,
        recoveredPendingInterruptions: 3,
      },
    });
    expect(events).toEqual([
      "ask-recovery-start",
      "interruption-recovery-start",
      "router",
      "listener:router",
    ]);
  });

test("fails closed before Router/Attention and listener exposure when Ask recovery fails", async () => {
    const repository = repositoryIdentity();
    const failure = new Error("absence proof failed");
    let routerConstructed = false;
    let listenerBound = false;

    await expect(composeRecoveredHostRuntime({
      repository,
      recovery: {
        coordinatesRepository: (candidate) => candidate === repository,
        recoverLostAgentTurnAsksBeforePresence: async () => {
          throw failure;
        },
        recoverPendingInterruptionsUntilSettled: () => {
          throw new Error("must not run");
        },
      },
      createRouter: () => {
        routerConstructed = true;
        return {};
      },
      serve: () => {
        listenerBound = true;
        return {};
      },
    })).rejects.toBe(failure);

    expect(routerConstructed).toBe(false);
    expect(listenerBound).toBe(false);
  });

test("starts background ownership before serving and stops it on serve failure", async () => {
    const repository = repositoryIdentity();
    const events: string[] = [];
    const failure = new Error("listener failed");

    await expect(composeRecoveredHostRuntime({
      repository,
      recovery: {
        coordinatesRepository: (candidate) => candidate === repository,
        recoverLostAgentTurnAsksBeforePresence: async () => {
          events.push("ask-recovery");
          return 0;
        },
        recoverPendingInterruptionsUntilSettled: async () => {
          events.push("interruption-recovery");
          return 0;
        },
      },
      createRouter: () => {
        events.push("router");
        return {};
      },
      lifecycle: {
        start() {
          events.push("lifecycle-start");
        },
        stop() {
          events.push("lifecycle-stop");
        },
      },
      serve: () => {
        events.push("listener");
        throw failure;
      },
    })).rejects.toBe(failure);

    expect(events).toEqual([
      "ask-recovery",
      "interruption-recovery",
      "router",
      "lifecycle-start",
      "listener",
      "lifecycle-stop",
    ]);
  });

test("stops the listener before its recovered background ownership exactly once", async () => {
    const events: string[] = [];
    const listener = {
      value: 7,
      read() {
        return this.value;
      },
      async stop(closeActiveConnections?: boolean) {
        events.push(`listener-stop:${closeActiveConnections}`);
      },
    };
    const owned = ownRecoveredHostListenerLifecycle(listener, {
      start() {
        throw new Error("already started by composition");
      },
      stop() {
        events.push("lifecycle-stop");
      },
    });

    expect(owned.read()).toBe(7);
    const first = owned.stop(true);
    const second = owned.stop(false);
    await Promise.all([first, second]);
    expect(events).toEqual([
      "listener-stop:true",
      "lifecycle-stop",
    ]);
  });

test("auto-closes the listener when the recovered runtime reports a fatal failure", async () => {
    const events: string[] = [];
    let fatal:
      | ((error: unknown) => void | Promise<void>)
      | undefined;
    const listener = {
      async stop(closeActiveConnections?: boolean) {
        events.push(`listener-stop:${closeActiveConnections}`);
      },
    };
    ownRecoveredHostListenerLifecycle(listener, {
      start() {
        throw new Error("already started by composition");
      },
      stop() {
        events.push("lifecycle-stop");
      },
      onRuntimeFailureBeforeStop(
        callback: (error: unknown) => void | Promise<void>,
      ) {
        fatal = async (error: unknown) => {
          await callback(error);
          events.push("lifecycle-stop");
        };
        return () => {
          events.push("fatal-unsubscribe");
        };
      },
    } as HostRecoveredRuntimeLifecycle & {
      onRuntimeFailureBeforeStop(
        callback: (error: unknown) => void | Promise<void>,
      ): () => void;
    });

    await fatal?.(new Error("expiry loop failed"));

    expect(events).toEqual([
      "listener-stop:true",
      "fatal-unsubscribe",
      "lifecycle-stop",
    ]);
  });

test("refuses to bind a public listener unless hosted runtime startup reaches STARTED", async () => {
    const repository = repositoryIdentity();
    const events: string[] = [];
    const runtime = {
      lifecycle: "STOPPING",
      coordinator: {
        coordinatesRepository: (candidate: DurableSpaceLedgerRepository) =>
          candidate === repository,
      },
      async start() {
        events.push("runtime-start");
      },
      async stop() {
        events.push("runtime-stop");
      },
      onRuntimeFailureBeforeStop() {
        return () => {};
      },
    };
    const wireAskController = {
      recoverPendingDeadlines() {
        events.push("wire-deadlines");
      },
    };

    await expect(serveRecoveredSpacesWebSocket({
      routerConfiguration: { repository } as HostRouterConfiguration,
      hostedAgentRuntime: runtime,
      principalAuthorizationCoordinator: {} as DurablePrincipalAuthorizationCoordinator,
      wireAskController: wireAskController as DurableWireAskController,
      frameUid: () => "frm_refuse_runtime",
    } as unknown as Parameters<
      typeof serveRecoveredSpacesWebSocket
    >[0])).rejects.toThrow("did not reach STARTED");

    expect(events).toEqual(["runtime-start", "runtime-stop"]);
  });
});
