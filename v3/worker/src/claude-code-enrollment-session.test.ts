import { expect, test } from "bun:test";
import { ClaudeCodeEnrollmentSession } from "./claude-code-enrollment-session.ts";
import type { ClaudeCodeLoginChild } from "./verified-claude-code-login.ts";
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: Error) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; }
const url = "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback";
function fixture() {
  const exit = deferred<number>(); let terminated = 0; let disposed = 0;
  const child: ClaudeCodeLoginChild = { authorizationUrl: Promise.resolve(url),
    stdin: { write() {}, flush() {}, end() {} },
    stdout: new ReadableStream({ start(c) { c.close(); } }), stderr: new ReadableStream({ start(c) { c.close(); } }),
    exited: exit.promise, interrupt() {}, terminate() { terminated++; exit.resolve(137); },
    async dispose() { await exit.promise; disposed++; } };
  return { child, exit, counts: () => ({ terminated, disposed }) };
}
test("already authenticated avoids login and completes only after the account probe", async () => {
  let launches = 0;
  const session = new ClaudeCodeEnrollmentSession({ probe: async () => ({ accountPresent: true }),
    spawn: async () => { launches++; throw Error("must not launch"); } });
  expect((await session.begin()).state).toBe("completed"); expect(launches).toBe(0);
});
test("successful login requires exact child disposal and a fresh authenticated account", async () => {
  const f = fixture(); const account = deferred<{ accountPresent: boolean }>(); let probes = 0;
  const session = new ClaudeCodeEnrollmentSession({ spawn: async () => f.child,
    probe: async () => ++probes === 1 ? { accountPresent: false } : account.promise });
  expect((await session.begin()).authorizationUrl).toBe(url);
  f.exit.resolve(0);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(session.snapshot().state).toBe("verifying_account"); expect(f.counts().disposed).toBe(1);
  account.resolve({ accountPresent: true });
  expect((await session.waitForSettled()).state).toBe("completed"); expect(probes).toBe(2);
});
test("cancellation retains custody until a pending factory returns and its exact child is disposed", async () => {
  const f = fixture(); const factory = deferred<ClaudeCodeLoginChild>();
  const session = new ClaudeCodeEnrollmentSession({ probe: async () => ({ accountPresent: false }), spawn: () => factory.promise });
  const begin = session.begin().catch(() => undefined);
  await new Promise(resolve => setTimeout(resolve, 0));
  const cancel = session.cancel(session.snapshot().authenticationRef);
  expect(session.snapshot().state).toBe("starting");
  factory.resolve(f.child); await begin;
  expect((await cancel).state).toBe("cancelled"); expect(f.counts()).toEqual({ terminated: 1, disposed: 1 });
  expect(session.snapshot().authorizationUrl).toBeUndefined();
});
test("a clean login exit with no authenticated account fails", async () => {
  const f = fixture(); const session = new ClaudeCodeEnrollmentSession({ spawn: async () => f.child,
    probe: async () => ({ accountPresent: false }) });
  await session.begin(); f.exit.resolve(0);
  expect((await session.waitForSettled()).failureCode).toBe("account_not_authenticated");
});
test("unproven disposal cannot become a terminal cancellation", async () => {
  const f = fixture(); f.child.dispose = async () => { throw Error("reap unknown"); };
  const session = new ClaudeCodeEnrollmentSession({ spawn: async () => f.child, probe: async () => ({ accountPresent: false }) });
  await session.begin();
  await expect(session.cancel(session.snapshot().authenticationRef)).rejects.toThrow("CLAUDE_ENROLLMENT_CLEANUP_UNPROVEN");
  expect(() => session.snapshot()).toThrow("CLAUDE_ENROLLMENT_CLEANUP_UNPROVEN");
  await expect(session.waitForSettled()).rejects.toThrow("CLAUDE_ENROLLMENT_CLEANUP_UNPROVEN");
});

test("expiry cancels a pending browser request and never reports login completion", async () => {
  const f = fixture(); const browser = deferred<string>();
  const child = { ...f.child, authorizationUrl: browser.promise,
    terminate() { f.child.terminate(); browser.reject(Error("cancelled")); } };
  const session = new ClaudeCodeEnrollmentSession({ deadlineMs: 10, spawn: async () => child,
    probe: async () => ({ accountPresent: false }) });
  const begin = session.begin().catch(() => undefined);
  expect((await session.waitForSettled()).state).toBe("expired"); await begin;
  expect(f.counts()).toEqual({ terminated: 1, disposed: 1 });
});
test("account-probe rejection during cancellation is unproven custody, never a cancelled receipt", async () => {
  const f = fixture(); let probes = 0;
  const session = new ClaudeCodeEnrollmentSession({ spawn: async () => f.child,
    probe: async signal => {
      if (++probes === 1) return { accountPresent: false };
      return new Promise((_, reject) => signal.addEventListener("abort", () => reject(Error("unknown reap")), { once: true }));
    } });
  await session.begin(); f.exit.resolve(0); await new Promise(resolve => setTimeout(resolve, 0));
  const ref = session.snapshot().authenticationRef;
  await expect(session.cancel(ref)).rejects.toThrow("CLAUDE_ENROLLMENT_CLEANUP_UNPROVEN");
  await expect(session.waitForSettled()).rejects.toThrow("CLAUDE_ENROLLMENT_CLEANUP_UNPROVEN");
});
