import { expect, test } from "bun:test";

import {
  HarnessProbeAdmission,
  HarnessProbeAdmissionError,
} from "./harness-probe-admission.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  return {
    promise: new Promise<T>((complete) => { resolve = complete; }),
    resolve,
  };
}

test("post-invalidation callers wait without overlap and join one fresh probe epoch", async () => {
  const admission = new HarnessProbeAdmission<string>();
  const oldEpoch = deferred<string>();
  const newEpoch = deferred<string>();
  let launches = 0;
  let active = 0;
  let maximumActive = 0;
  const launch = () => {
    launches += 1;
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    return (launches === 1 ? oldEpoch.promise : newEpoch.promise).finally(() => {
      active -= 1;
    });
  };

  const oldCaller = admission.run("prn_old", 1_000, launch);
  admission.invalidate();
  const newCaller = admission.run("prn_new", 1_001, launch);
  const joinedNewCaller = admission.run("prn_join", 1_002, launch);
  expect(launches).toBe(1);
  expect(newCaller).toBe(joinedNewCaller);
  expect(maximumActive).toBe(1);

  oldEpoch.resolve("stale");
  await expect(oldCaller).resolves.toBe("stale");
  for (let turn = 0; turn < 10 && launches < 2; turn += 1) await Promise.resolve();
  expect(launches).toBe(2);
  expect(maximumActive).toBe(1);

  newEpoch.resolve("fresh");
  await expect(newCaller).resolves.toBe("fresh");
  await expect(joinedNewCaller).resolves.toBe("fresh");
  await expect(admission.run("prn_cached", 1_004, launch)).resolves.toBe("fresh");
  expect(launches).toBe(2);
  expect(maximumActive).toBe(1);
});

test("post-invalidation exhaustion rejects immediately instead of queueing", async () => {
  const admission = new HarnessProbeAdmission<string>();
  const currentNow = { value: 1_000 };
  for (let launch = 0; launch < 6; launch += 1) {
    if (launch > 0) admission.invalidate();
    currentNow.value = 1_000 + launch;
    await admission.run(
      "prn_exhausted",
      currentNow.value,
      async () => `launch-${launch}`,
      () => currentNow.value,
    );
  }

  admission.invalidate();
  const stale = deferred<string>();
  currentNow.value = 2_000;
  const staleCaller = admission.run(
    "prn_other",
    currentNow.value,
    () => stale.promise,
    () => currentNow.value,
  );
  admission.invalidate();
  currentNow.value = 2_001;

  let rejection: unknown;
  try {
    admission.run(
      "prn_exhausted",
      currentNow.value,
      async () => "must-not-queue",
      () => currentNow.value,
    );
  } catch (error) {
    rejection = error;
  }
  expect(rejection).toBeInstanceOf(HarnessProbeAdmissionError);
  expect((rejection as HarnessProbeAdmissionError).retryAfterMilliseconds).toBe(58_999);

  stale.resolve("stale");
  await expect(staleCaller).resolves.toBe("stale");
});

test("queued fresh probe records its rolling-window launch at actual start time", async () => {
  const admission = new HarnessProbeAdmission<string>();
  const stale = deferred<string>();
  const currentNow = { value: 1_000 };
  const staleCaller = admission.run(
    "prn_other",
    currentNow.value,
    () => stale.promise,
    () => currentNow.value,
  );
  admission.invalidate();

  currentNow.value = 2_000;
  const freshCaller = admission.run(
    "prn_delayed",
    currentNow.value,
    async () => "fresh",
    () => currentNow.value,
  );
  currentNow.value = 70_000;
  stale.resolve("stale");
  await expect(staleCaller).resolves.toBe("stale");
  await expect(freshCaller).resolves.toBe("fresh");

  for (let launch = 1; launch <= 5; launch += 1) {
    admission.invalidate();
    currentNow.value = 70_000 + launch;
    await admission.run(
      "prn_delayed",
      currentNow.value,
      async () => `fresh-${launch}`,
      () => currentNow.value,
    );
  }
  admission.invalidate();
  currentNow.value = 70_006;

  expect(() => admission.run(
    "prn_delayed",
    currentNow.value,
    async () => "seventh",
    () => currentNow.value,
  )).toThrow(HarnessProbeAdmissionError);
});

test("successful probe cache age starts at completion instead of launch", async () => {
  const admission = new HarnessProbeAdmission<string>();
  const operation = deferred<string>();
  const currentNow = { value: 1_000 };
  let launches = 0;
  const first = admission.run(
    "prn_delayed",
    currentNow.value,
    () => { launches += 1; return operation.promise; },
    () => currentNow.value,
  );

  currentNow.value = 10_000;
  operation.resolve("fresh");
  await expect(first).resolves.toBe("fresh");
  currentNow.value = 14_000;
  await expect(admission.run(
    "prn_cached",
    currentNow.value,
    async () => { launches += 1; return "new"; },
    () => currentNow.value,
  )).resolves.toBe("fresh");
  expect(launches).toBe(1);
});
