const CACHE_MILLISECONDS = 5_000;
const RATE_WINDOW_MILLISECONDS = 60_000;

export class HarnessProbeAdmissionError extends Error {
  constructor(readonly retryAfterMilliseconds: number) {
    super("account probe launch limit exhausted");
    this.name = "HarnessProbeAdmissionError";
  }
}

export class HarnessProbeAdmission<T> {
  #inFlight: { readonly epoch: number; readonly promise: Promise<T> } | undefined;
  #queued: Promise<T> | undefined;
  #cache: { readonly response: T; readonly at: number } | undefined;
  #epoch = 0;
  readonly #principalLaunches = new Map<string, number[]>();
  readonly #hostLaunches: number[] = [];

  invalidate(): void {
    this.#cache = undefined;
    this.#epoch += 1;
  }

  run(
    principalUid: string,
    now: number,
    operation: () => Promise<T>,
    currentNow: () => number = () => now,
  ): Promise<T> {
    if (this.#cache !== undefined && now - this.#cache.at <= CACHE_MILLISECONDS) {
      return Promise.resolve(this.#cache.response);
    }
    if (this.#queued !== undefined) return this.#queued;
    if (this.#inFlight?.epoch === this.#epoch) return this.#inFlight.promise;
    if (this.#inFlight !== undefined) {
      this.#checkAdmission(principalUid, now);
      const preceding = this.#inFlight.promise;
      let queued!: Promise<T>;
      const launch = () => {
        if (this.#queued === queued) this.#queued = undefined;
        const launchNow = currentNow();
        this.#recordLaunch(principalUid, launchNow);
        return this.#start(principalUid, launchNow, operation, currentNow, false);
      };
      queued = preceding.then(launch, launch);
      this.#queued = queued;
      return queued;
    }
    return this.#start(principalUid, now, operation, currentNow);
  }

  #start(
    principalUid: string,
    now: number,
    operation: () => Promise<T>,
    currentNow: () => number,
    admit = true,
  ): Promise<T> {
    if (admit) this.#admit(principalUid, now);
    const epoch = this.#epoch;
    let pending!: Promise<T>;
    pending = operation().then((response) => {
      if (epoch === this.#epoch) this.#cache = { response, at: currentNow() };
      return response;
    }).finally(() => {
      if (this.#inFlight?.promise === pending) this.#inFlight = undefined;
    });
    this.#inFlight = { epoch, promise: pending };
    return pending;
  }

  #admit(principalUid: string, now: number): void {
    this.#checkAdmission(principalUid, now);
    this.#recordLaunch(principalUid, now);
  }

  #checkAdmission(principalUid: string, now: number): void {
    const floor = now - RATE_WINDOW_MILLISECONDS;
    const principal = (this.#principalLaunches.get(principalUid) ?? []).filter((at) => at > floor);
    this.#principalLaunches.set(principalUid, principal);
    while (this.#hostLaunches[0] !== undefined && this.#hostLaunches[0]! <= floor) {
      this.#hostLaunches.shift();
    }
    if (principal.length >= 6 || this.#hostLaunches.length >= 30) {
      const retryAfter = Math.max(
        principal.length >= 6 ? principal[0]! + RATE_WINDOW_MILLISECONDS - now : 1,
        this.#hostLaunches.length >= 30
          ? this.#hostLaunches[0]! + RATE_WINDOW_MILLISECONDS - now
          : 1,
      );
      throw new HarnessProbeAdmissionError(
        Math.min(RATE_WINDOW_MILLISECONDS, Math.max(1, retryAfter)),
      );
    }
  }

  #recordLaunch(principalUid: string, now: number): void {
    const principal = this.#principalLaunches.get(principalUid) ?? [];
    principal.push(now);
    this.#principalLaunches.set(principalUid, principal);
    this.#hostLaunches.push(now);
  }
}
