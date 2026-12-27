import {
  type SpacesWebSocketServerConfiguration,
  serveSpacesWebSocket,
} from "./bun-websocket-server.ts";
import type { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import {
  createRecoveredHostRouter,
  type HostRouterConfiguration,
} from "./host-router.ts";
import type {
  HostWorkerExecutionCoordinator,
} from "./host-worker-execution-coordinator.ts";
import type {
  HostedAgentExecutionRuntime,
} from "./hosted-agent-execution-runtime.ts";
import {
  DurablePrincipalAuthorizationCoordinator,
} from "./principal-authorization-coordinator.ts";
import {
  DurableWireAskController,
} from "./durable-wire-ask-controller.ts";

export interface HostStartupRecovery {
  coordinatesRepository(repository: DurableSpaceLedgerRepository): boolean;
  recoverLostAgentTurnAsksBeforePresence(): Promise<number>;
  recoverPendingInterruptionsUntilSettled(): Promise<number>;
}

export interface HostStartupRecoveryResult {
  readonly recoveredLostAgentTurnAsks: number;
  readonly recoveredPendingInterruptions: number;
}

export interface RecoveredHostRuntime<Router, Listener> {
  readonly router: Router;
  readonly listener: Listener;
  readonly recovery: HostStartupRecoveryResult;
}

export interface HostRecoveredRuntimeLifecycle {
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
  onRuntimeFailed?(
    callback: (error: unknown) => void | Promise<void>,
  ): () => void;
  onRuntimeFailureBeforeStop?(
    callback: (error: unknown) => void | Promise<void>,
  ): () => void;
}

/**
 * The single startup ordering boundary for any public Host transport.
 *
 * No Router (and therefore no Attention epoch) or listener may be exposed
 * until lost Agent-Turn Asks are positively reconciled and durable
 * interruption cleanup has been re-armed.
 */
export async function composeRecoveredHostRuntime<Router, Listener>(input: {
  readonly repository: DurableSpaceLedgerRepository;
  readonly recovery: HostStartupRecovery;
  readonly createRouter: () => Router;
  readonly lifecycle?: HostRecoveredRuntimeLifecycle;
  readonly serve: (router: Router) => Listener | Promise<Listener>;
}): Promise<RecoveredHostRuntime<Router, Listener>> {
  if (!input.recovery.coordinatesRepository(input.repository)) {
    throw new TypeError(
      "Host startup recovery must coordinate the Router repository",
    );
  }
  const recoveredLostAgentTurnAsks =
    await input.recovery.recoverLostAgentTurnAsksBeforePresence();
  const recoveredPendingInterruptions =
    await input.recovery.recoverPendingInterruptionsUntilSettled();
  const router = input.createRouter();
  const lifecycle = input.lifecycle;
  let lifecycleStarted = false;
  let listener: Listener;
  try {
    if (lifecycle !== undefined) {
      await lifecycle.start();
      lifecycleStarted = true;
    }
    listener = await input.serve(router);
  } catch (error) {
    if (lifecycleStarted) await lifecycle?.stop();
    throw error;
  }
  return {
    router,
    listener,
    recovery: {
      recoveredLostAgentTurnAsks,
      recoveredPendingInterruptions,
    },
  };
}

export interface RecoveredSpacesWebSocketServerConfiguration
  extends Omit<SpacesWebSocketServerConfiguration, "router"> {
  readonly routerConfiguration: HostRouterConfiguration;
  readonly hostedAgentRuntime: HostedAgentExecutionRuntime;
  readonly principalAuthorizationCoordinator:
    DurablePrincipalAuthorizationCoordinator;
  readonly wireAskController: DurableWireAskController;
}

/**
 * Binds ordinary Agent-Turn answers to the same long-lived coordinator that
 * owns execution, interruption, and startup recovery. This remains inert
 * while the Router's complete core.asks/1 capability fence is closed.
 */
export function bindRecoveredAgentTurnAskController(
  configuration: HostRouterConfiguration,
  workerCoordinator: HostWorkerExecutionCoordinator,
): HostRouterConfiguration {
  if (!workerCoordinator.coordinatesRepository(configuration.repository)) {
    throw new TypeError(
      "Agent-Turn Ask controller must coordinate the Router repository",
    );
  }
  if (!workerCoordinator.supportsAgentTurnAsks()) {
    throw new TypeError(
      "recovered Host runtime requires the Agent-Turn Ask lane",
    );
  }
  if (
    configuration.askAnswerController !== undefined &&
    configuration.askAnswerController !== workerCoordinator
  ) {
    throw new TypeError(
      "recovered Host runtime has a conflicting Ask answer controller",
    );
  }
  if (configuration.askAnswerController === workerCoordinator) {
    return configuration;
  }
  return {
    ...configuration,
    askAnswerController: workerCoordinator,
  };
}

/**
 * Binds live Budget cap changes to the recovered Worker coordinator that owns
 * generation fencing, durable interruption adoption, and restart cleanup.
 */
export function bindRecoveredBudgetUpdateController(
  configuration: HostRouterConfiguration,
  workerCoordinator: HostWorkerExecutionCoordinator,
): HostRouterConfiguration {
  if (!workerCoordinator.coordinatesRepository(configuration.repository)) {
    throw new TypeError(
      "Budget update controller must coordinate the Router repository",
    );
  }
  if (
    configuration.budgetUpdateController !== undefined &&
    configuration.budgetUpdateController !== workerCoordinator
  ) {
    throw new TypeError(
      "recovered Host runtime has a conflicting Budget update controller",
    );
  }
  if (configuration.budgetUpdateController === workerCoordinator) {
    return configuration;
  }
  return {
    ...configuration,
    budgetUpdateController: workerCoordinator,
  };
}

/**
 * Binds Grant revocation to the same recovered Worker coordinator that owns
 * interruption delivery and issued-generation teardown recovery.
 */
export function bindRecoveredGrantRevocationController(
  configuration: HostRouterConfiguration,
  workerCoordinator: HostWorkerExecutionCoordinator,
): HostRouterConfiguration {
  if (!workerCoordinator.coordinatesRepository(configuration.repository)) {
    throw new TypeError(
      "Grant revocation controller must coordinate the Router repository",
    );
  }
  if (
    configuration.grantRevocationController !== undefined &&
    configuration.grantRevocationController !== workerCoordinator
  ) {
    throw new TypeError(
      "recovered Host runtime has a conflicting Grant revocation controller",
    );
  }
  if (
    configuration.grantExpiryController !== undefined &&
    configuration.grantExpiryController !== workerCoordinator
  ) {
    throw new TypeError(
      "recovered Host runtime has a conflicting Grant expiry controller",
    );
  }
  if (
    configuration.grantRevocationController === workerCoordinator &&
    configuration.grantExpiryController === workerCoordinator
  ) {
    return configuration;
  }
  return {
    ...configuration,
    grantExpiryController: workerCoordinator,
    grantRevocationController: workerCoordinator,
  };
}

/**
 * Binds AutonomySession Stop to the recovered Worker coordinator that owns
 * synchronous interruption adoption and post-commit teardown delivery.
 */
export function bindRecoveredAutonomySessionRevocationController(
  configuration: HostRouterConfiguration,
  workerCoordinator: HostWorkerExecutionCoordinator,
): HostRouterConfiguration {
  if (!workerCoordinator.coordinatesRepository(configuration.repository)) {
    throw new TypeError(
      "AutonomySession revocation controller must coordinate the Router repository",
    );
  }
  if (
    configuration.autonomySessionRevocationController !== undefined &&
    configuration.autonomySessionRevocationController !== workerCoordinator
  ) {
    throw new TypeError(
      "recovered Host runtime has a conflicting AutonomySession revocation controller",
    );
  }
  if (
    configuration.autonomySessionRevocationController === workerCoordinator
  ) {
    return configuration;
  }
  return {
    ...configuration,
    autonomySessionRevocationController: workerCoordinator,
  };
}

/**
 * Binds Grant answers and creation only to the concrete source-first
 * authorization coordinator that owns this Router's exact ledger and durable
 * trust store.
 */
export function bindPrincipalAuthorizationGrantAskController(
  configuration: HostRouterConfiguration,
  coordinator: DurablePrincipalAuthorizationCoordinator,
): HostRouterConfiguration {
  if (!(coordinator instanceof DurablePrincipalAuthorizationCoordinator)) {
    throw new TypeError(
      "Grant Ask controller must be a durable Principal authorization coordinator",
    );
  }
  if (!coordinator.coordinatesRepository(configuration.repository)) {
    throw new TypeError(
      "Grant Ask controller must coordinate the Router repository",
    );
  }
  if (!coordinator.coordinatesTrustStore(configuration.trustStore)) {
    throw new TypeError(
      "Grant Ask controller must own the Router durable trust store",
    );
  }
  if (
    configuration.grantAskAnswerController !== undefined &&
    configuration.grantAskAnswerController !== coordinator
  ) {
    throw new TypeError(
      "recovered Host runtime has a conflicting Grant Ask controller",
    );
  }
  if (
    configuration.grantCreationController !== undefined &&
    configuration.grantCreationController !== coordinator
  ) {
    throw new TypeError(
      "recovered Host runtime has a conflicting Grant creation controller",
    );
  }
  if (
    configuration.grantAskAnswerController === coordinator &&
    configuration.grantCreationController === coordinator
  ) {
    return configuration;
  }
  return {
    ...configuration,
    grantAskAnswerController: coordinator,
    grantCreationController: coordinator,
  };
}

/**
 * Binds Principal directory reads only to the recovered source-first
 * authorization coordinator that owns this Router's exact ledger and durable
 * trust store.
 */
export function bindRecoveredPrincipalReadController(
  configuration: HostRouterConfiguration,
  coordinator: DurablePrincipalAuthorizationCoordinator,
): HostRouterConfiguration {
  if (!(coordinator instanceof DurablePrincipalAuthorizationCoordinator)) {
    throw new TypeError(
      "Principal read controller must be a durable Principal authorization coordinator",
    );
  }
  if (!coordinator.coordinatesRepository(configuration.repository)) {
    throw new TypeError(
      "Principal read controller must coordinate the Router repository",
    );
  }
  if (!coordinator.coordinatesTrustStore(configuration.trustStore)) {
    throw new TypeError(
      "Principal read controller must own the Router durable trust store",
    );
  }
  if (
    configuration.principalReadController !== undefined &&
    configuration.principalReadController !== coordinator
  ) {
    throw new TypeError(
      "recovered Host runtime has a conflicting Principal read controller",
    );
  }
  if (configuration.principalReadController === coordinator) {
    return configuration;
  }
  return {
    ...configuration,
    principalReadController: coordinator,
  };
}

export function bindRecoveredWireAskController(
  configuration: HostRouterConfiguration,
  controller: DurableWireAskController,
): HostRouterConfiguration {
  if (!(controller instanceof DurableWireAskController)) {
    throw new TypeError(
      "wire Ask controller must be the durable production controller",
    );
  }
  if (!controller.coordinatesRepository(configuration.repository)) {
    throw new TypeError(
      "wire Ask controller must coordinate the Router repository",
    );
  }
  if (
    configuration.askMutationController !== undefined &&
    configuration.askMutationController !== controller
  ) {
    throw new TypeError(
      "recovered Host runtime has a conflicting Ask mutation controller",
    );
  }
  if (configuration.askMutationController === controller) {
    return configuration;
  }
  return {
    ...configuration,
    askMutationController: controller,
  };
}

/**
 * Establishes the exact Principal source/mirror head before Router exposure.
 * This is called from the recovery-gated createRouter phase, never after the
 * listener has been bound.
 */
export function preparePrincipalAuthorizationGrantAskController(
  configuration: HostRouterConfiguration,
  coordinator: DurablePrincipalAuthorizationCoordinator,
): HostRouterConfiguration {
  const bound = bindRecoveredPrincipalReadController(
    bindPrincipalAuthorizationGrantAskController(
      configuration,
      coordinator,
    ),
    coordinator,
  );
  coordinator.synchronize();
  if (
    !coordinator.coordinatesReadyHost(
      configuration.serverHello.hostUid,
    )
  ) {
    throw new TypeError(
      "Principal authorization coordinator is not ready for the Router Host",
    );
  }
  return bound;
}

/**
 * Constructs the production Router and binds loopback transport only after
 * mandatory pre-presence recovery succeeds.
 *
 * This does not relax the DurableHostRouter production capability fences.
 */
export function serveRecoveredSpacesWebSocket(
  configuration: RecoveredSpacesWebSocketServerConfiguration,
) {
  const {
    routerConfiguration,
    hostedAgentRuntime,
    principalAuthorizationCoordinator,
    wireAskController,
    ...webSocketConfiguration
  } = configuration;
  const workerCoordinator = hostedAgentRuntime.coordinator;
  if (!workerCoordinator.coordinatesRepository(routerConfiguration.repository)) {
    throw new TypeError(
      "hosted Agent execution runtime must coordinate the Router repository",
    );
  }
  return (async () => {
    let runtimeStarted = false;
    const listenerReady =
      deferredRawListener<Awaited<ReturnType<typeof serveSpacesWebSocket>>>();
    let fatalDuringListenerCreation = false;
    let fatalRuntimeFailure: unknown;
    let fatalListenerStop: Promise<void> | undefined;
    const unsubscribeListenerCreationFailure =
      hostedAgentRuntime.onRuntimeFailureBeforeStop((error) => {
        fatalDuringListenerCreation = true;
        fatalRuntimeFailure = error;
        fatalListenerStop ??= listenerReady.promise.then(
          (listener) => listener.stop(true),
          () => {},
        );
        return fatalListenerStop;
      });
    try {
      await hostedAgentRuntime.start();
      runtimeStarted = true;
      if (hostedAgentRuntime.lifecycle !== "STARTED") {
        throw new Error("hosted Agent execution runtime did not reach STARTED");
      }
      wireAskController.recoverPendingDeadlines();
      const router = createRecoveredHostRouter(
        preparePrincipalAuthorizationGrantAskController(
          bindRecoveredWireAskController(
            bindRecoveredAgentTurnAskController(
              bindRecoveredBudgetUpdateController(
                bindRecoveredAutonomySessionRevocationController(
                  bindRecoveredGrantRevocationController(
                    routerConfiguration,
                    workerCoordinator,
                  ),
                  workerCoordinator,
                ),
                workerCoordinator,
              ),
              workerCoordinator,
            ),
            wireAskController,
          ),
          principalAuthorizationCoordinator,
        ),
      );
      const listener = await serveSpacesWebSocket({
        ...webSocketConfiguration,
        router,
      });
      listenerReady.resolve(listener);
      if (fatalDuringListenerCreation) {
        await fatalListenerStop?.catch(() => {});
        throw fatalRuntimeFailure ??
          new Error(
            "hosted Agent execution runtime failed while binding listener",
          );
      }
      unsubscribeListenerCreationFailure();
      return {
        router,
        listener: ownRecoveredHostListenerLifecycle(
          listener,
          hostedAgentRuntime,
        ),
      };
    } catch (error) {
      listenerReady.reject(error);
      unsubscribeListenerCreationFailure();
      if (runtimeStarted) await hostedAgentRuntime.stop();
      throw error;
    }
  })();
}

export function ownRecoveredHostListenerLifecycle<
  Listener extends {
    stop(closeActiveConnections?: boolean): void | Promise<void>;
  },
>(
  listener: Listener,
  lifecycle: HostRecoveredRuntimeLifecycle,
): Listener {
  let stopping: Promise<void> | undefined;
  let listenerStopping: Promise<void> | undefined;
  let unsubscribeFailure: (() => void) | undefined;
  const closeListener = (closeActiveConnections?: boolean): Promise<void> => {
    listenerStopping ??= Promise.resolve().then(() =>
      listener.stop(closeActiveConnections),
    );
    return listenerStopping;
  };
  const stopOwned = (closeActiveConnections?: boolean): Promise<void> => {
    stopping ??= (async () => {
      try {
        await closeListener(closeActiveConnections);
      } finally {
        unsubscribeFailure?.();
        await lifecycle.stop();
      }
    })();
    return stopping;
  };
  unsubscribeFailure = lifecycle.onRuntimeFailureBeforeStop?.(() => {
    return closeListener(true).finally(() => {
      unsubscribeFailure?.();
    });
  });
  return new Proxy(listener, {
    get(target, property) {
      if (property === "stop") {
        return (closeActiveConnections?: boolean): Promise<void> =>
          stopOwned(closeActiveConnections);
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function deferredRawListener<Listener>(): {
  readonly promise: Promise<Listener>;
  resolve(value: Listener): void;
  reject(error: unknown): void;
} {
  let resolve!: (value: Listener) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Listener>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}
