import { describe, expect, test } from "bun:test";
import {
  CodexEnrollmentSession,
  EnrollmentTransportFactoryError,
  type EnrollmentTransport,
} from "./codex-enrollment-session.ts";

class FakeTransport implements EnrollmentTransport {
  readonly requests: Array<{ method: string; params: unknown }> = [];
  readonly responses = new Map<string, unknown[]>();
  readonly listeners = new Set<(event: { method: string; params: unknown }) => void>();
  readonly eofListeners = new Set<() => void>();
  reapCount = 0;
  reaped = true;
  readonly deferredMethods = new Set<string>();
  readonly pending = new Map<string, (value: unknown) => void>();
  shutdownGate: Promise<void> | undefined;
  releaseShutdown: (() => void) | undefined;
  shutdownDeadlineMs: number | undefined;

  async request(method: string, params: unknown): Promise<unknown> {
    this.requests.push({ method, params });
    if (this.deferredMethods.has(method)) {
      return new Promise((resolve) => this.pending.set(method, resolve));
    }
    const values = this.responses.get(method);
    if (values === undefined || values.length === 0) throw new Error(`no response for ${method}`);
    return values.shift();
  }
  subscribe(listener: (event: { method: string; params: unknown }) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  onEof(listener: () => void): () => void {
    this.eofListeners.add(listener);
    return () => this.eofListeners.delete(listener);
  }
  async shutdown(deadlineMs: number): Promise<{ reaped: boolean }> {
    this.reapCount += 1;
    this.shutdownDeadlineMs = deadlineMs;
    if (this.shutdownGate !== undefined) await this.shutdownGate;
    return { reaped: this.reaped };
  }
  defer(method: string): void { this.deferredMethods.add(method); }
  resolve(method: string, value: unknown): void { this.pending.get(method)?.(value); this.pending.delete(method); }
  blockShutdown(): void {
    this.shutdownGate = new Promise((resolve) => { this.releaseShutdown = resolve; });
  }
  unblockShutdown(): void { this.releaseShutdown?.(); this.shutdownGate = undefined; }
  emit(method: string, params: unknown): void {
    for (const listener of this.listeners) listener({ method, params });
  }
  emitEof(): void {
    for (const listener of this.eofListeners) listener();
  }
}

const emptyAccount = { account: null, requiresOpenaiAuth: true };
const login = { type: "chatgpt", loginId: "provider-private", authUrl: "https://chatgpt.com/login" };
const account = { account: { type: "chatgpt", email: "owner@example.test", planType: "plus" }, requiresOpenaiAuth: true };

function makeSession(transport: FakeTransport, now = 1_000): { session: CodexEnrollmentSession; clock: { value: number } } {
  const clock = { value: now };
  return {
    session: new CodexEnrollmentSession({
      transportFactory: async () => transport,
      authenticationRefFactory: () => "worker-auth-1",
      now: () => clock.value,
    }),
    clock,
  };
}

function setupWaiting(transport: FakeTransport): void {
  transport.responses.set("account/read", [emptyAccount]);
  transport.responses.set("account/login/start", [login]);
}

describe("one-flow enrollment session", () => {
  test("mints the opaque authentication ref inside the Worker adapter", async () => {
    const transport = new FakeTransport(); setupWaiting(transport);
    const minted = new CodexEnrollmentSession({
      transportFactory: async () => transport,
      authenticationRefFactory: () => "worker-auth-1",
      now: () => 1_000,
    });
    await expect(minted.begin()).resolves.toMatchObject({ authenticationRef: "worker-auth-1" });
  });

  test("cancels during startup and reaps even before a provider login id exists", async () => {
    const transport = new FakeTransport();
    transport.responses.set("account/read", [emptyAccount]);
    transport.defer("account/read");
    const session = new CodexEnrollmentSession({
      transportFactory: async () => transport,
      authenticationRefFactory: () => "starting-auth",
    });
    const begin = session.begin().catch(() => undefined);
    await Bun.sleep(0);
    await expect(session.cancel("starting-auth")).resolves.toMatchObject({ state: "cancelled" });
    expect(transport.requests).toHaveLength(1);
    expect(transport.reapCount).toBe(1);
    transport.resolve("account/read", emptyAccount);
    await begin;
  });

  test("does not publish a terminal snapshot or settle before positive reap", async () => {
    const transport = new FakeTransport(); setupWaiting(transport); transport.blockShutdown();
    const { session } = makeSession(transport);
    await session.begin();
    transport.emit("account/login/completed", { loginId: "provider-private", success: false, error: "cancelled" });
    await Bun.sleep(0);
    expect(session.snapshot().state).toBe("waiting_for_user");
    let settled = false;
    const wait = session.waitForSettled().then(() => { settled = true; });
    await Bun.sleep(0);
    expect(settled).toBe(false);
    transport.unblockShutdown();
    await expect(wait).resolves.toBeUndefined();
    expect(session.snapshot().state).toBe("failed");
  });

  test.each([
    ["empty", ""],
    ["over 128 UTF-8 bytes", "é".repeat(65)],
  ])("rejects a %s minted authentication ref", async (_name, value) => {
    const transport = new FakeTransport(); setupWaiting(transport);
    const session = new CodexEnrollmentSession({
      transportFactory: async () => transport,
      authenticationRefFactory: () => value,
    });
    await expect(session.begin()).rejects.toMatchObject({ code: "ENROLLMENT_AUTHENTICATION_REF_INVALID" });
    expect(transport.requests).toHaveLength(0);
  });

  test("begins browser login and returns only opaque correlation and bounded URL", async () => {
    const transport = new FakeTransport(); setupWaiting(transport);
    const { session } = makeSession(transport);
    await expect(session.begin()).resolves.toMatchObject({
      state: "waiting_for_user",
      authenticationRef: "worker-auth-1",
      authorizationUrl: "https://chatgpt.com/login",
    });
    expect(JSON.stringify(session.snapshot())).not.toContain("provider-private");
    expect(transport.requests.map((request) => request.method)).toEqual([
      "account/read", "account/login/start",
    ]);
  });

  test("exact begin replay is stable and does not mint a second ref", async () => {
    const transport = new FakeTransport(); setupWaiting(transport);
    const { session } = makeSession(transport);
    const first = await session.begin();
    await expect(session.begin()).resolves.toEqual(first);
    expect(transport.requests).toHaveLength(2);
  });

  test("requires matching successful completion and authoritative account read", async () => {
    const transport = new FakeTransport(); setupWaiting(transport);
    transport.responses.set("account/read", [emptyAccount, account]);
    const { session } = makeSession(transport);
    await session.begin();
    transport.emit("account/login/completed", { loginId: "provider-private", success: true, error: null });
    await expect(session.waitForSettled()).resolves.toMatchObject({ state: "completed", accountDisplayName: "owner@example.test" });
    expect(transport.requests.map((request) => request.method)).toEqual([
      "account/read", "account/login/start", "account/read",
    ]);
  });

  test("mints before account/read and returns an already-authenticated terminal snapshot without URL", async () => {
    const transport = new FakeTransport();
    transport.responses.set("account/read", [account]);
    let minted = false;
    const session = new CodexEnrollmentSession({
      transportFactory: async () => transport,
      authenticationRefFactory: () => { minted = true; return "worker-auth-present"; },
      now: () => 10_000,
    });
    const snapshot = await session.begin();
    expect(minted).toBe(true);
    expect(snapshot).toMatchObject({ state: "completed", authenticationRef: "worker-auth-present", accountDisplayName: "owner@example.test", expiresAt: 10_000 });
    expect(snapshot.authorizationUrl).toBeUndefined();
    expect(transport.requests[0]?.method).toBe("account/read");
  });

  test("keeps a late duplicate terminal notification fail-closed during teardown", async () => {
    const transport = new FakeTransport(); setupWaiting(transport);
    transport.responses.set("account/read", [emptyAccount, account]);
    const { session } = makeSession(transport);
    await session.begin();
    const completion = { loginId: "provider-private", success: true, error: null };
    transport.emit("account/login/completed", completion);
    transport.emit("account/login/completed", completion);
    await Bun.sleep(0);
    await Bun.sleep(0);
    expect(session.snapshot().state).toBe("completed");
  });

  test("account updated refresh alone cannot prove completion", async () => {
    const transport = new FakeTransport(); setupWaiting(transport);
    transport.responses.set("account/read", [emptyAccount, account]);
    const { session } = makeSession(transport);
    await session.begin();
    transport.emit("account/updated", { authMode: "chatgpt", planType: "plus" });
    await Bun.sleep(0);
    expect(session.snapshot().state).toBe("waiting_for_user");
  });

  test("duplicate terminal, wrong login id, malformed payload, and EOF fail closed", async () => {
    for (const event of [
      { method: "account/login/completed", params: { loginId: "other", success: true, error: null } },
      { method: "account/login/completed", params: { loginId: "provider-private", success: true, error: null, token: "secret" } },
    ]) {
      const transport = new FakeTransport(); setupWaiting(transport);
      const { session } = makeSession(transport); await session.begin();
      transport.emit(event.method, event.params);
      await expect(session.waitForSettled()).resolves.toMatchObject({ state: "failed" });
      expect(session.snapshot().state).toBe("failed");
    }
    const transport = new FakeTransport(); setupWaiting(transport);
    const { session } = makeSession(transport); await session.begin();
    transport.emitEof();
    await expect(session.waitForSettled()).resolves.toMatchObject({ state: "failed" });
    expect(session.snapshot().state).toBe("failed");
  });

  test("cancels the exact private login and is idempotent", async () => {
    const transport = new FakeTransport(); setupWaiting(transport);
    transport.responses.set("account/login/cancel", [{ status: "canceled" }]);
    const { session } = makeSession(transport); await session.begin();
    await expect(session.cancel("worker-auth-1")).resolves.toMatchObject({ state: "cancelled" });
    await expect(session.cancel("worker-auth-1")).resolves.toMatchObject({ state: "cancelled" });
    expect(transport.requests.at(-1)).toEqual({ method: "account/login/cancel", params: { loginId: "provider-private" } });
  });

  test("native shutdown deadline owns cancellation when provider cancel hangs", async () => {
    const transport = new FakeTransport(); setupWaiting(transport);
    transport.defer("account/login/cancel");
    const session = new CodexEnrollmentSession({
      transportFactory: async () => transport,
      authenticationRefFactory: () => "worker-auth-1",
      shutdownDeadlineMs: 5,
    });
    await session.begin();
    await expect(session.cancel("worker-auth-1")).resolves.toMatchObject({ state: "cancelled" });
    expect(transport.shutdownDeadlineMs).toBe(5);
    expect(transport.reapCount).toBe(1);
  });

  test("factory rejection must explicitly prove no child custody before terminal failure", async () => {
    const session = new CodexEnrollmentSession({
      transportFactory: async () => { throw new Error("ambiguous factory failure"); },
      authenticationRefFactory: () => "worker-auth-rejected",
      factorySettlementTimeoutMs: 5,
    });
    const begin = session.begin().catch(() => undefined);
    await begin;
    expect(session.snapshot().state).toBe("starting");
  });

  test("explicit no-child factory rejection is terminalized after custody proof", async () => {
    const session = new CodexEnrollmentSession({
      transportFactory: async () => { throw new EnrollmentTransportFactoryError("no_child"); },
      authenticationRefFactory: () => "worker-auth-no-child",
    });
    await expect(session.begin()).rejects.toThrow();
    await expect(session.waitForSettled()).resolves.toMatchObject({ state: "failed" });
    expect(session.snapshot().state).toBe("failed");
  });

  test("replays the same terminal snapshot for an exact begin replay", async () => {
    const transport = new FakeTransport(); setupWaiting(transport);
    const { session } = makeSession(transport);
    await session.begin();
    transport.emit("account/login/completed", { loginId: "provider-private", success: false, error: "cancelled" });
    await session.waitForSettled();
    await expect(session.begin()).resolves.toEqual(session.snapshot());
  });

  test("expires and shuts down with ownership proof", async () => {
    const transport = new FakeTransport(); setupWaiting(transport);
    const { session, clock } = makeSession(transport); await session.begin();
    clock.value += 601_000;
    expect(session.snapshot().state).toBe("waiting_for_user");
    await expect(session.waitForSettled()).resolves.toMatchObject({ state: "expired" });
    expect(transport.reapCount).toBe(1);
  });

  test("bounds startup while account/read is pending and owns expiry reap", async () => {
    const transport = new FakeTransport();
    transport.defer("account/read");
    const clock = { value: 1_000 };
    const session = new CodexEnrollmentSession({
      transportFactory: async () => transport,
      authenticationRefFactory: () => "worker-auth-starting",
      now: () => clock.value,
      deadlineMs: 100,
    });
    const begin = session.begin().catch(() => undefined);
    await Bun.sleep(0);
    clock.value += 101;
    expect(session.snapshot().state).toBe("starting");
    await expect(session.waitForSettled()).resolves.toMatchObject({ state: "expired" });
    expect(transport.reapCount).toBe(1);
    transport.resolve("account/read", emptyAccount);
    await begin;
  });

  test("does not publish expiry before a deferred transport factory is owned and reaped", async () => {
    const transport = new FakeTransport(); setupWaiting(transport);
    let resolveTransport!: (value: EnrollmentTransport) => void;
    const factory = new Promise<EnrollmentTransport>((resolve) => { resolveTransport = resolve; });
    const clock = { value: 1_000 };
    const session = new CodexEnrollmentSession({
      transportFactory: () => factory,
      authenticationRefFactory: () => "worker-auth-factory",
      now: () => clock.value,
      deadlineMs: 10,
      factorySettlementTimeoutMs: 5,
    });
    const begin = session.begin().catch(() => undefined);
    await Bun.sleep(0);
    clock.value += 11;
    expect(session.snapshot().state).toBe("starting");
    await Bun.sleep(10);
    expect(session.snapshot().state).toBe("starting");
    resolveTransport(transport);
    await begin;
    await Bun.sleep(0);
    expect(transport.reapCount).toBe(1);
    expect(session.snapshot().state).toBe("expired");
  });

  test("bounds cancellation before factory settlement and reaps a late transport", async () => {
    const transport = new FakeTransport(); setupWaiting(transport);
    let resolveTransport!: (value: EnrollmentTransport) => void;
    const factory = new Promise<EnrollmentTransport>((resolve) => { resolveTransport = resolve; });
    const session = new CodexEnrollmentSession({
      transportFactory: () => factory,
      authenticationRefFactory: () => "worker-auth-cancel-factory",
      factorySettlementTimeoutMs: 5,
      shutdownDeadlineMs: 7,
    });
    const begin = session.begin().catch(() => undefined);
    await Bun.sleep(0);
    const startedAt = performance.now();
    await expect(session.cancel("worker-auth-cancel-factory")).rejects.toMatchObject({ code: "ENROLLMENT_TRANSPORT_CUSTODY_UNPROVEN" });
    expect(performance.now() - startedAt).toBeLessThan(500);
    resolveTransport(transport);
    await begin;
    await Bun.sleep(0);
    expect(transport.reapCount).toBe(1);
    expect(transport.shutdownDeadlineMs).toBe(7);
    expect(session.snapshot().state).toBe("cancelled");
  });

  test("late factory rejection must carry a positive reaped custody proof", async () => {
    let rejectTransport!: (error: unknown) => void;
    const factory = new Promise<EnrollmentTransport>((_resolve, reject) => { rejectTransport = reject; });
    const session = new CodexEnrollmentSession({
      transportFactory: () => factory,
      authenticationRefFactory: () => "worker-auth-reaped-factory",
      factorySettlementTimeoutMs: 5,
    });
    const begin = session.begin().catch(() => undefined);
    await Bun.sleep(0);
    await expect(session.cancel("worker-auth-reaped-factory")).rejects.toMatchObject({ code: "ENROLLMENT_TRANSPORT_CUSTODY_UNPROVEN" });
    rejectTransport(new EnrollmentTransportFactoryError("reaped"));
    await begin;
    await expect(session.waitForSettled()).resolves.toMatchObject({ state: "cancelled" });
  });

  test("keeps pending terminal intent nonterminal when late reap is unproven", async () => {
    const transport = new FakeTransport(); transport.reaped = false; setupWaiting(transport);
    let resolveTransport!: (value: EnrollmentTransport) => void;
    const factory = new Promise<EnrollmentTransport>((resolve) => { resolveTransport = resolve; });
    const session = new CodexEnrollmentSession({
      transportFactory: () => factory,
      authenticationRefFactory: () => "worker-auth-late-fail",
      factorySettlementTimeoutMs: 5,
    });
    const begin = session.begin().catch(() => undefined);
    await Bun.sleep(0);
    await expect(session.cancel("worker-auth-late-fail")).rejects.toMatchObject({ code: "ENROLLMENT_TRANSPORT_CUSTODY_UNPROVEN" });
    resolveTransport(transport);
    await begin;
    await Bun.sleep(0);
    expect(transport.reapCount).toBe(1);
    expect(session.snapshot().state).toBe("starting");
  });

  test("does not treat a failed reap as a completed shutdown", async () => {
    const transport = new FakeTransport(); transport.reaped = false; setupWaiting(transport);
    const { session } = makeSession(transport); await session.begin();
    await expect(session.shutdown()).rejects.toMatchObject({ code: "ENROLLMENT_REAP_UNPROVEN" });
    expect(session.snapshot().state).toBe("waiting_for_user");
    await expect(session.begin()).rejects.toMatchObject({ code: "ENROLLMENT_SHUTDOWN" });
  });
});
