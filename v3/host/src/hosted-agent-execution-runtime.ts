import type { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import {
  HostWorkerExecutionCoordinator,
  type HostWorkerExecutionCoordinatorOptions,
} from "./host-worker-execution-coordinator.ts";
import {
  NativeHostWorkerRelay,
  type NativeWorkerBridge,
} from "./native-host-worker-relay.ts";
import {
  HostedAgentDispatchService,
  type HostedAgentDispatchServiceOptions,
} from "./hosted-agent-dispatch-service.ts";

export type HostedAgentExecutionRuntimeLifecycle =
  | "STOPPED"
  | "STARTING"
  | "STARTED"
  | "STOPPING";

export interface HostedAgentExecutionRuntimeOptions {
  readonly bridge: NativeWorkerBridge;
  /** Exact operation-19 seal admitted for this runtime; never re-read at dispatch time. */
  readonly installedCodexSeal?: Uint8Array<ArrayBufferLike>;
  /** Exact operation-27 seal admitted for this runtime; never re-read at dispatch time. */
  readonly installedClaudeCodeSeal?: Uint8Array<ArrayBufferLike>;
  readonly repository: DurableSpaceLedgerRepository;
  readonly coordinatorOptions?: HostWorkerExecutionCoordinatorOptions;
  /** Runs after startup recovery and before dispatch becomes observable. */
  readonly beforeDispatchStart?: () => void | Promise<void>;
  readonly onRuntimeFailed?: (error: unknown) => void | Promise<void>;
  readonly dispatch: Omit<
    HostedAgentDispatchServiceOptions,
    "repository" | "coordinator"
  >;
}

/**
 * Standalone composition root for hosted-agent execution.
 *
 * This runtime is the top-level owner of Worker recovery, temporal authority
 * expiry, and hosted Dispatch adoption. It must not be layered underneath an
 * already recovered public Host listener, because that would create duplicate
 * recovery passes and competing expiry owners.
 */
export class HostedAgentExecutionRuntime {
  readonly coordinator: HostWorkerExecutionCoordinator;
  readonly #repository: DurableSpaceLedgerRepository;
  readonly #dispatchService: HostedAgentDispatchService;
  readonly #onRuntimeFailed:
    | ((error: unknown) => void | Promise<void>)
    | undefined;
  readonly #beforeDispatchStart: (() => void | Promise<void>) | undefined;
  readonly #runtimeFailureObservers = new Set<
    (error: unknown) => void | Promise<void>
  >();
  #runtimeFailureBeforeStopObserver:
    | ((error: unknown) => void | Promise<void>)
    | undefined;
  #lifecycle: HostedAgentExecutionRuntimeLifecycle = "STOPPED";
  #startPromise: Promise<void> | undefined;
  #stopPromise: Promise<void> | undefined;
  #authorityExpiryFailure: Promise<void> | undefined;
  #runtimeFailureListenerStopPromise: Promise<void> | undefined;
  #lifecycleAttempt = 0;
  #expiryStarted = false;
  #dispatchStartAttempted = false;
  #dispatchStarted = false;
  #stopRequestedDuringStart = false;
  #runtimeFailureReported = false;
  #runtimeFailure: unknown;

  constructor(options: HostedAgentExecutionRuntimeOptions) {
    this.#repository = options.repository;
    this.#onRuntimeFailed = options.onRuntimeFailed;
    this.#beforeDispatchStart = options.beforeDispatchStart;
    const relay = new NativeHostWorkerRelay(
      options.bridge,
      options.installedCodexSeal,
      options.installedClaudeCodeSeal,
    );
    this.coordinator = new HostWorkerExecutionCoordinator(
      options.repository,
      relay,
      options.coordinatorOptions,
    );
    this.#dispatchService = new HostedAgentDispatchService({
      ...options.dispatch,
      repository: options.repository,
      coordinator: this.coordinator,
    });
  }

  get lifecycle(): HostedAgentExecutionRuntimeLifecycle {
    return this.#lifecycle;
  }

  retryPendingDispatches(): void {
    if (this.#lifecycle === "STARTED") this.#dispatchService.retryPending();
  }

  onRuntimeFailed(callback: (error: unknown) => void | Promise<void>): () => void {
    this.#runtimeFailureObservers.add(callback);
    if (this.#runtimeFailureReported) {
      this.#notifyRuntimeFailureObserver(callback, this.#runtimeFailure);
    }
    return () => {
      this.#runtimeFailureObservers.delete(callback);
    };
  }

  onRuntimeFailureBeforeStop(
    callback: (error: unknown) => void | Promise<void>,
  ): () => void {
    if (
      this.#runtimeFailureBeforeStopObserver !== undefined &&
      this.#runtimeFailureBeforeStopObserver !== callback
    ) {
      throw new Error(
        "hosted agent execution runtime already has a failure pre-stop phase",
      );
    }
    this.#runtimeFailureBeforeStopObserver = callback;
    if (this.#runtimeFailureReported) {
      this.#runtimeFailureListenerStopPromise ??=
        this.#notifyRuntimeFailureBeforeStop(this.#runtimeFailure);
    }
    return () => {
      if (this.#runtimeFailureBeforeStopObserver === callback) {
        this.#runtimeFailureBeforeStopObserver = undefined;
      }
    };
  }

  start(): Promise<void> {
    if (this.#lifecycle === "STARTING" || this.#lifecycle === "STARTED") {
      return this.#startPromise ?? Promise.resolve();
    }
    if (this.#lifecycle === "STOPPING") {
      return Promise.reject(
        new Error("hosted agent execution runtime is stopping"),
      );
    }
    this.#lifecycle = "STARTING";
    this.#stopRequestedDuringStart = false;
    this.#runtimeFailureReported = false;
    this.#runtimeFailure = undefined;
    const attempt = ++this.#lifecycleAttempt;
    const start = this.#startOnce(attempt);
    this.#startPromise = start;
    return start;
  }

  stop(): Promise<void> {
    if (this.#lifecycle === "STOPPED") return Promise.resolve();
    if (this.#lifecycle === "STOPPING") {
      return this.#stopPromise ?? Promise.resolve();
    }
    if (this.#lifecycle === "STARTING") {
      this.#stopRequestedDuringStart = true;
      this.#lifecycle = "STOPPING";
      const stop = this.#stopAfterStartSettles(this.#lifecycleAttempt);
      this.#stopPromise = stop;
      return stop;
    }
    this.#lifecycle = "STOPPING";
    const stop = this.#stopStartedRuntime(this.#lifecycleAttempt);
    this.#stopPromise = stop;
    return stop;
  }

  #startOnce(attempt: number): Promise<void> {
    return (async () => {
      try {
        await this.coordinator.recoverLostAgentTurnAsksBeforePresence();
        this.#throwIfStartupCancelled();
        await this.coordinator.recoverPendingInterruptionsUntilSettled();
        this.#throwIfStartupCancelled();
        this.coordinator.startAuthorityExpiryOwnership();
        this.#expiryStarted = true;
        this.#observeAuthorityExpiryFailure();
        await this.coordinator.recoverPendingInterruptionsUntilSettled();
        this.#throwIfStartupCancelled();
        const intelligenceRecovery = this.#repository.failStaleIntelligenceAgentTurnsOnRestart(this.#repository.hostGeneration);
        if (intelligenceRecovery.failedTurnUids.length !== 0) {
          try {
            this.#onRuntimeFailed?.({
              kind: "intelligence_reconciliation_failure",
              failedTurnUids: intelligenceRecovery.failedTurnUids,
            });
          } catch {
            // Recovery diagnostics must never prevent the remaining runtime from starting.
          }
        }
        await this.#beforeDispatchStart?.();
        this.#throwIfStartupCancelled();
        this.#dispatchStartAttempted = true;
        this.#dispatchService.start();
        this.#dispatchStarted = true;
        if (
          attempt === this.#lifecycleAttempt &&
          !this.#stopRequestedDuringStart &&
          this.#lifecycle === "STARTING"
        ) {
          this.#lifecycle = "STARTED";
        }
      } catch (error) {
        await this.#rollbackStartup(attempt);
        throw error;
      }
    })();
  }

  #stopAfterStartSettles(attempt: number): Promise<void> {
    return (async () => {
      try {
        await this.#startPromise;
      } catch {
        this.#clearStopped(attempt);
        return;
      }
      await this.#stopStartedRuntime(attempt);
    })();
  }

  #stopStartedRuntime(attempt: number): Promise<void> {
    return (async () => {
      try {
        await this.#runtimeFailureListenerStopPromise;
        if (this.#dispatchStarted) {
          await this.#dispatchService.stop();
          this.#dispatchStarted = false;
        }
        if (this.#expiryStarted) {
          await this.coordinator.stopAuthorityExpiryOwnership();
          this.#expiryStarted = false;
        }
      } finally {
        this.#clearStopped(attempt);
      }
    })();
  }

  async #rollbackStartup(attempt: number): Promise<void> {
    try {
      if (this.#dispatchStarted || this.#dispatchStartAttempted) {
        await this.#dispatchService.stop();
      }
    } finally {
      this.#dispatchStarted = false;
      this.#dispatchStartAttempted = false;
      try {
        if (this.#expiryStarted) {
          await this.coordinator.stopAuthorityExpiryOwnership();
        }
      } finally {
        this.#expiryStarted = false;
        this.#clearStopped(attempt);
      }
    }
  }

  #clearStopped(attempt?: number): void {
    if (attempt !== undefined && attempt !== this.#lifecycleAttempt) return;
    this.#lifecycle = "STOPPED";
    this.#startPromise = undefined;
    this.#stopPromise = undefined;
    this.#authorityExpiryFailure = undefined;
    this.#runtimeFailureListenerStopPromise = undefined;
    this.#stopRequestedDuringStart = false;
    this.#dispatchStartAttempted = false;
  }

  #throwIfStartupCancelled(): void {
    if (this.#stopRequestedDuringStart || this.#lifecycle === "STOPPING") {
      throw new Error("hosted agent execution runtime startup cancelled");
    }
  }

  #observeAuthorityExpiryFailure(): void {
    const failure = this.coordinator.authorityExpiryOwnershipFailure();
    if (failure === undefined) return;
    this.#authorityExpiryFailure = failure;
    void failure.catch((error) => {
      if (this.#authorityExpiryFailure !== failure) return;
      void this.#reportRuntimeFailure(error);
    });
  }

  async #reportRuntimeFailure(error: unknown): Promise<void> {
    if (this.#runtimeFailureReported) return;
    this.#runtimeFailureReported = true;
    this.#runtimeFailure = error;
    this.#runtimeFailureListenerStopPromise =
      this.#notifyRuntimeFailureBeforeStop(error);
    if (this.#onRuntimeFailed !== undefined) {
      this.#notifyRuntimeFailureObserver(this.#onRuntimeFailed, error);
    }
    for (const observer of [...this.#runtimeFailureObservers]) {
      this.#notifyRuntimeFailureObserver(observer, error);
    }
    await this.#runtimeFailureListenerStopPromise;
    await this.stop().catch(() => {});
  }

  #notifyRuntimeFailureBeforeStop(error: unknown): Promise<void> {
    const observer = this.#runtimeFailureBeforeStopObserver;
    if (observer === undefined) return Promise.resolve();
    try {
      return Promise.resolve(observer(error)).catch(() => {
        // Listener close failures must not prevent fail-closed runtime cleanup.
      });
    } catch {
      return Promise.resolve();
    }
  }

  #notifyRuntimeFailureObserver(
    observer: (error: unknown) => void | Promise<void>,
    error: unknown,
  ): void {
    try {
      void Promise.resolve(observer(error)).catch(() => {});
    } catch {
      // Diagnostic observers must not throw from registration or shutdown.
    }
  }
}
