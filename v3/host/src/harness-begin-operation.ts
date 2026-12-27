export interface HarnessBeginOperationContext {
  readonly viewer: {
    readonly principalUid: string;
    readonly sessionUid: string;
    readonly clientUid?: string;
  };
  readonly requestBytes: Uint8Array;
}

export class HarnessBeginOperationConflict extends Error {
  constructor() {
    super("Harness Begin operation conflicts with the active binding");
    this.name = "HarnessBeginOperationConflict";
  }
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength &&
    left.every((value, index) => value === right[index]);
}

function sameContext(left: HarnessBeginOperationContext, right: HarnessBeginOperationContext): boolean {
  return left.viewer.principalUid === right.viewer.principalUid &&
    left.viewer.sessionUid === right.viewer.sessionUid &&
    left.viewer.clientUid === right.viewer.clientUid &&
    sameBytes(left.requestBytes, right.requestBytes);
}

interface PendingOperation<T, R> {
  readonly context: T;
  readonly promise: Promise<R>;
  grantUid?: string;
  cutoff: boolean;
  fencePromise?: Promise<void>;
  readonly matchedCutoffs: Array<{
    readonly resolve: (matched: boolean) => void;
    readonly reject: (reason: unknown) => void;
  }>;
  readonly waitingCutoffs: Array<{
    readonly grantUid: string;
    readonly resolve: (matched: boolean) => void;
    readonly reject: (reason: unknown) => void;
  }>;
}

export class HarnessBeginOperation<T extends HarnessBeginOperationContext, R> {
  #pending: PendingOperation<T, R> | undefined;

  current(): T | undefined {
    return this.#pending?.context;
  }

  run(context: T, operation: (context: T) => Promise<R>): Promise<R> {
    const active = this.#pending;
    if (active !== undefined) {
      if (sameContext(active.context, context)) return active.promise;
      throw new HarnessBeginOperationConflict();
    }
    let pending!: PendingOperation<T, R>;
    const promise = Promise.resolve().then(() => operation(context)).finally(() => {
      if (this.#pending === pending) {
        for (const cutoff of pending.matchedCutoffs.splice(0)) cutoff.resolve(true);
        for (const cutoff of pending.waitingCutoffs.splice(0)) cutoff.resolve(false);
        this.#pending = undefined;
      }
    });
    pending = { context, promise, cutoff: false, matchedCutoffs: [], waitingCutoffs: [] };
    this.#pending = pending;
    return promise;
  }

  bindGrant(
    context: T,
    grantUid: string,
    fence: () => Promise<void>,
  ): void {
    const pending = this.#pending;
    if (pending === undefined || pending.context !== context) {
      throw new HarnessBeginOperationConflict();
    }
    pending.grantUid = grantUid;
    const cutoffs = pending.waitingCutoffs.splice(0);
    const matched = cutoffs.filter((cutoff) => cutoff.grantUid === grantUid);
    for (const cutoff of cutoffs) {
      if (cutoff.grantUid !== grantUid) cutoff.resolve(false);
    }
    if (matched.length === 0) return;
    try {
      const fenced = this.#fence(pending, fence);
      pending.matchedCutoffs.push(...matched);
      void fenced.catch(() => undefined);
    } catch (error) {
      for (const cutoff of matched) cutoff.reject(error);
      throw error;
    }
  }

  cutoff(grantUid: string, fence: () => Promise<void>): Promise<boolean> | undefined {
    const pending = this.#pending;
    if (pending === undefined) return undefined;
    if (pending.grantUid === undefined) {
      return new Promise<boolean>((resolve, reject) => {
        pending.waitingCutoffs.push({ grantUid, resolve, reject });
      });
    }
    if (pending.grantUid !== grantUid) return Promise.resolve(false);
    return this.#fence(pending, fence).then(() => true);
  }

  grantIsLive(context: T, grantUid: string): boolean {
    const pending = this.#pending;
    return pending !== undefined && pending.context === context &&
      pending.grantUid === grantUid && !pending.cutoff;
  }

  #fence(pending: PendingOperation<T, R>, fence: () => Promise<void>): Promise<void> {
    pending.cutoff = true;
    pending.fencePromise ??= fence();
    return pending.fencePromise;
  }
}
