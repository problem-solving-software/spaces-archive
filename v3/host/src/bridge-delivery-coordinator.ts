import { DurableBridgeService } from "./durable-bridge-service.ts";
import {
  type BridgeLeaseExecutor,
  BridgeGrantDeniedError,
  BridgeTransitionError,
} from "./bridge-service-contracts.ts";

export class BridgeDeliveryCoordinator {
  readonly #service: DurableBridgeService;
  readonly #executor: BridgeLeaseExecutor;
  readonly #clock: () => Date;
  readonly #controllers = new Map<string, AbortController>();
  readonly #unsubscribeMutation: () => void;
  #unsubscribeSource: (() => void) | undefined;
  #started = false;
  #stopping = false;
  #pending = false;
  #pump: Promise<void> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    service: DurableBridgeService,
    executor: BridgeLeaseExecutor,
    options: { readonly clock?: () => Date } = {},
  ) {
    this.#service = service;
    this.#executor = executor;
    this.#clock = options.clock ?? (() => new Date());
    this.#unsubscribeMutation = service.observeMutations((bridgeUid) => {
      this.#controllers.get(bridgeUid)?.abort();
      this.wake();
    });
    this.#unsubscribeSource = service.observeSource(() => this.wake());
  }

  get activeDeliveryCount(): number { return this.#controllers.size; }

  start(): void {
    if (this.#stopping) throw new Error("Bridge coordinator is stopped");
    if (this.#started) return;
    this.#started = true;
    this.wake();
  }

  wake(): void {
    if (!this.#started || this.#stopping) return;
    this.#pending = true;
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    if (this.#pump === undefined) {
      this.#pump = this.#pumpLoop().finally(() => {
        this.#pump = undefined;
        if (this.#pending && !this.#stopping) this.wake();
      });
    }
  }

  async runOnce(): Promise<void> {
    if (!this.#started || this.#stopping) return;
    this.#pending = true;
    this.wake();
    await this.drain();
  }

  async drain(): Promise<void> {
    while (this.#pump !== undefined) await this.#pump;
  }

  async stop(): Promise<void> {
    if (this.#stopping) {
      if (this.#pump !== undefined) await this.#pump;
      return;
    }
    this.#stopping = true;
    this.#started = false;
    this.#pending = false;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#unsubscribeMutation();
    this.#unsubscribeSource?.();
    for (const controller of this.#controllers.values()) controller.abort();
    if (this.#pump !== undefined) await this.#pump;
    if (this.#controllers.size !== 0) {
      throw new Error("Bridge coordinator stopped with active deliveries");
    }
  }

  async #pumpLoop(): Promise<void> {
    while (this.#pending && !this.#stopping) {
      this.#pending = false;
      await this.#onePass();
    }
  }

  async #onePass(): Promise<void> {
    for (const bridge of this.#service.listDeliverableBridges()) {
      if (this.#stopping) break;
      let prepared: ReturnType<DurableBridgeService["prepareDelivery"]>;
      try {
        prepared = this.#service.prepareDelivery(bridge.bridgeUid);
      } catch (error) {
        if (error instanceof BridgeGrantDeniedError || error instanceof BridgeTransitionError) {
          continue;
        }
        throw error;
      }
      if (prepared.case === "none") continue;
      if (prepared.case === "gap") {
        this.#service.degradeForGap(prepared.bridge);
        continue;
      }
      if (prepared.case === "filtered") {
        this.#service.acknowledgeFiltered(prepared.bridge, prepared.seq);
        this.#pending = true;
        continue;
      }
      if (prepared.case === "failed") {
        this.#service.recordPreparationFailure(prepared.bridge, prepared.seq);
        continue;
      }
      const controller = new AbortController();
      this.#controllers.set(bridge.bridgeUid, controller);
      try {
        await this.#executor.executeLease(prepared.executionLeaseFrame, controller.signal);
        if (!controller.signal.aborted) this.#pending = true;
      } catch {
        // A transport error may mean the authenticated completion committed and only its
        // acknowledgement was lost. Durable lease/cursor truth is therefore the sole arbiter;
        // this path never manufactures an unauthenticated failure result.
      } finally {
        if (this.#controllers.get(bridge.bridgeUid) === controller) {
          this.#controllers.delete(bridge.bridgeUid);
        }
      }
    }
    this.#scheduleNextPoll();
  }

  #scheduleNextPoll(): void {
    if (this.#stopping || !this.#started || this.#pending || this.#timer !== undefined) return;
    // Commit observers normally wake delivery immediately. This bounded poll is the restart-safe
    // fallback for sources owned by another process/connection.
    const delay = Math.max(10, Math.min(1_000, this.#clock().getTime() + 1_000 - this.#clock().getTime()));
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.wake();
    }, delay);
  }
}
