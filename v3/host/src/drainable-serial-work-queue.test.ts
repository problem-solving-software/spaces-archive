import { describe, expect, test } from "bun:test";

import { DrainableSerialWorkQueue } from "./drainable-serial-work-queue";

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe("DrainableSerialWorkQueue", () => {
  test("drain resolves while the queue is idle", async () => {
    const queue = new DrainableSerialWorkQueue();

    await expect(queue.drain()).resolves.toBeUndefined();
  });

  test("drain stays pending for current work and later queued work", async () => {
    const queue = new DrainableSerialWorkQueue();
    const currentStarted = deferred();
    const releaseCurrent = deferred();
    const laterStarted = deferred();
    const releaseLater = deferred();
    const order: string[] = [];

    queue.enqueue(async () => {
      order.push("current:start");
      currentStarted.resolve();
      await releaseCurrent.promise;
      order.push("current:end");
    });
    queue.enqueue(async () => {
      order.push("later:start");
      laterStarted.resolve();
      await releaseLater.promise;
      order.push("later:end");
    });

    await currentStarted.promise;
    let drained = false;
    const drain = queue.drain().then(() => {
      drained = true;
    });

    await Promise.resolve();
    expect(drained).toBe(false);

    releaseCurrent.resolve();
    await laterStarted.promise;
    expect(drained).toBe(false);

    releaseLater.resolve();
    await drain;
    expect(order).toEqual([
      "current:start",
      "current:end",
      "later:start",
      "later:end",
    ]);
  });

  test("work runs in FIFO order", async () => {
    const queue = new DrainableSerialWorkQueue();
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const order: string[] = [];

    queue.enqueue(async () => {
      order.push("first:start");
      firstStarted.resolve();
      await releaseFirst.promise;
      order.push("first:end");
    });
    queue.enqueue(async () => {
      order.push("second");
    });
    queue.enqueue(async () => {
      order.push("third");
    });

    await firstStarted.promise;
    expect(order).toEqual(["first:start"]);

    releaseFirst.resolve();
    await queue.drain();
    expect(order).toEqual(["first:start", "first:end", "second", "third"]);
  });

  test("synchronous throws and asynchronous rejections do not poison later work", async () => {
    const queue = new DrainableSerialWorkQueue();
    const order: string[] = [];

    queue.enqueue(() => {
      order.push("sync throw");
      throw new Error("sync failure");
    });
    queue.enqueue(async () => {
      order.push("async rejection");
      throw new Error("async failure");
    });
    queue.enqueue(async () => {
      order.push("later success");
    });

    await queue.drain();
    expect(order).toEqual(["sync throw", "async rejection", "later success"]);
  });

  test("simultaneous drain calls resolve from the same idle transition", async () => {
    const queue = new DrainableSerialWorkQueue();
    const started = deferred();
    const release = deferred();

    queue.enqueue(async () => {
      started.resolve();
      await release.promise;
    });
    await started.promise;

    let firstDrained = false;
    let secondDrained = false;
    const firstDrain = queue.drain().then(() => {
      firstDrained = true;
    });
    const secondDrain = queue.drain().then(() => {
      secondDrained = true;
    });

    await Promise.resolve();
    expect([firstDrained, secondDrained]).toEqual([false, false]);

    release.resolve();
    await Promise.all([firstDrain, secondDrain]);
    expect([firstDrained, secondDrained]).toEqual([true, true]);
  });

  test("work enqueued during an in-flight drain extends that drain", async () => {
    const queue = new DrainableSerialWorkQueue();
    const firstStarted = deferred();
    const releaseFirst = deferred();
    const laterStarted = deferred();
    const releaseLater = deferred();

    queue.enqueue(async () => {
      firstStarted.resolve();
      await releaseFirst.promise;
      queue.enqueue(async () => {
        laterStarted.resolve();
        await releaseLater.promise;
      });
    });
    await firstStarted.promise;

    let drained = false;
    const drain = queue.drain().then(() => {
      drained = true;
    });

    releaseFirst.resolve();
    await laterStarted.promise;
    await Promise.resolve();
    expect(drained).toBe(false);

    releaseLater.resolve();
    await drain;
    expect(drained).toBe(true);
  });
});
