import type { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import {
  recoverHarnessEnrollments,
  type HarnessEnrollmentRecoveryControl,
} from "./harness-enrollment-recovery.ts";

/** One coalesced recovery barrier for all provider runtimes sharing a store. */
export class HarnessEnrollmentRecoveryOwner {
  readonly #store: DurableHarnessEnrollmentStore;
  readonly #worker: HarnessEnrollmentRecoveryControl;
  readonly #now: () => number;
  #recovered = false;
  #pending: Promise<number> | undefined;

  constructor(options: {
    readonly store: DurableHarnessEnrollmentStore;
    readonly worker: HarnessEnrollmentRecoveryControl;
    readonly now: () => number;
  }) {
    this.#store = options.store;
    this.#worker = options.worker;
    this.#now = options.now;
  }

  get recovered(): boolean { return this.#recovered; }

  ownsStore(store: DurableHarnessEnrollmentStore): boolean { return store === this.#store; }

  recover(): Promise<number> {
    if (this.#recovered) return Promise.resolve(0);
    if (this.#pending !== undefined) return this.#pending;
    const operation = recoverHarnessEnrollments(this.#store, this.#worker, this.#now);
    this.#pending = operation;
    void operation.then(
      () => {
        if (this.#pending === operation) this.#pending = undefined;
        this.#recovered = true;
      },
      () => {
        if (this.#pending === operation) this.#pending = undefined;
      },
    );
    return operation;
  }
}
