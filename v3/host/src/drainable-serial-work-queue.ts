export class DrainableSerialWorkQueue {
  private tail: Promise<void> = Promise.resolve();
  private outstanding = 0;
  private drainWaiters: Array<() => void> = [];

  enqueue(work: () => Promise<void>): void {
    this.outstanding += 1;
    this.tail = this.tail.then(work).then(
      () => this.finishWork(),
      () => this.finishWork(),
    );
  }

  drain(): Promise<void> {
    if (this.outstanding === 0) {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      this.drainWaiters.push(resolve);
    });
  }

  private finishWork(): void {
    this.outstanding -= 1;
    if (this.outstanding !== 0) {
      return;
    }

    const waiters = this.drainWaiters;
    this.drainWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }
}
