import { randomUUID } from "node:crypto";
import type { EnrollmentSnapshot, EnrollmentState } from "./codex-enrollment-session.ts";
import type { ClaudeCodeLoginChild } from "./verified-claude-code-login.ts";

interface Options {
  /** Resolves only after the account child has been positively reaped and disposed. */
  readonly probe: (signal: AbortSignal) => Promise<{ readonly accountPresent: boolean }>;
  readonly spawn: () => Promise<ClaudeCodeLoginChild>;
  readonly now?: () => number;
  readonly deadlineMs?: number;
}
type Terminal = Extract<EnrollmentState, "completed" | "cancelled" | "expired" | "failed">;
const error = (code = "CLAUDE_ENROLLMENT_UNAVAILABLE") => new Error(code);

/** Provider-specific login sequence; the native supervisor owns outer generation recovery.
 * An unknown factory/probe/reap failure never manufactures terminal cleanup evidence. */
export class ClaudeCodeEnrollmentSession {
  readonly #options: Options;
  readonly #abort = new AbortController();
  readonly #now: () => number;
  readonly #deadline: number;
  #snapshot: EnrollmentSnapshot | undefined;
  #begin: Promise<EnrollmentSnapshot> | undefined;
  #settled: Promise<EnrollmentSnapshot>;
  #fault: Error | undefined;
  #rejectSettled!: (error: Error) => void;
  #resolveSettled!: (snapshot: EnrollmentSnapshot) => void;
  #stage: Promise<unknown> = Promise.resolve();
  #child: ClaudeCodeLoginChild | undefined;
  #exitObserved = false;
  #stopping = false;
  #cleanup: Promise<void> | undefined;
  #finish: Promise<void> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: Options) {
    this.#options = options; this.#now = options.now ?? Date.now;
    this.#deadline = options.deadlineMs ?? 600_000;
    if (!Number.isSafeInteger(this.#deadline) || this.#deadline < 1 || this.#deadline > 600_000) throw error();
    this.#settled = new Promise((resolve, reject) => { this.#resolveSettled = resolve; this.#rejectSettled = reject; });
    void this.#settled.catch(() => {});
  }
  snapshot(): EnrollmentSnapshot {
    if (this.#fault) throw this.#fault;
    if (!this.#snapshot) throw error();
    return { ...this.#snapshot };
  }
  begin(): Promise<EnrollmentSnapshot> {
    if (this.#begin) return this.#begin;
    this.#snapshot = { state: "starting", authenticationRef: randomUUID(), expiresAt: this.#now() + this.#deadline };
    this.#timer = setTimeout(() => { void this.#terminal("expired").catch(() => {}); }, this.#deadline);
    this.#timer.unref?.();
    this.#begin = this.#start();
    return this.#begin;
  }
  waitForSettled(): Promise<EnrollmentSnapshot> { return this.#settled; }
  async cancel(authenticationRef: string): Promise<EnrollmentSnapshot> {
    if (authenticationRef !== this.snapshot().authenticationRef) throw error("CLAUDE_ENROLLMENT_CONFLICT");
    if (!this.#isTerminal()) await this.#terminal("cancelled");
    return this.snapshot();
  }
  async shutdown(): Promise<void> {
    if (this.#snapshot && !this.#isTerminal()) await this.#terminal("failed", "provider_unavailable");
  }
  #isTerminal(): boolean {
    return !!this.#snapshot && ["completed", "cancelled", "expired", "failed"].includes(this.#snapshot.state);
  }
  async #probe(): Promise<{ readonly accountPresent: boolean }> {
    const probe = this.#options.probe(this.#abort.signal);
    this.#stage = probe;
    return await probe;
  }
  async #start(): Promise<EnrollmentSnapshot> {
    const account = await this.#probe();
    if (this.#stopping) throw error();
    if (account.accountPresent) {
      await this.#terminal("completed");
      return this.snapshot();
    }
    const factory = this.#options.spawn();
    this.#stage = factory;
    this.#child = await factory;
    if (this.#stopping) throw error();
    const child = this.#child;
    child.stdin.end(); // No pasted code or manual completion channel.
    void this.#watch(child).catch(() => {
      // Outer supervisor must recover an unproven cleanup; retain nonterminal state.
    });
    try {
      const authorizationUrl = await child.authorizationUrl;
      if (this.#now() >= this.snapshot().expiresAt) {
        await this.#terminal("expired"); throw error();
      }
      if (this.#stopping || this.snapshot().state !== "starting") throw error();
      this.#snapshot = { ...this.snapshot(), state: "waiting_for_user", authorizationUrl };
      return this.snapshot();
    } catch {
      if (!this.#stopping) await this.#terminal("failed", "provider_unavailable");
      throw error();
    }
  }
  async #watch(child: ClaudeCodeLoginChild): Promise<void> {
    try {
      const [, , code] = await Promise.all([
        discardOutput(child.stdout), discardOutput(child.stderr),
        child.exited.then(code => { this.#exitObserved = true; return code; }),
      ]);
      await this.#disposeChild();
      if (this.#stopping) return;
      if (code !== 0) { await this.#terminal("failed", "provider_login_failed"); return; }
      // The fixed login owns the loopback callback. Exit alone never proves an account.
      const { authorizationUrl: _, ...snapshot } = this.snapshot();
      this.#snapshot = { ...snapshot, state: "verifying_account" };
      const account = await this.#probe();
      if (this.#stopping) return;
      await this.#terminal(account.accountPresent ? "completed" : "failed",
        account.accountPresent ? undefined : "account_not_authenticated");
    } catch {
      if (!this.#stopping) await this.#terminal("failed", "provider_unavailable");
    }
  }
  #disposeChild(): Promise<void> {
    if (this.#cleanup) return this.#cleanup;
    this.#cleanup = (async () => {
      // Cancellation may arrive while the initial probe/factory is unresolved.
      // Await that custody owner before disposing or publishing terminal state.
      try { await this.#stage; } catch { throw error("CLAUDE_ENROLLMENT_CLEANUP_UNPROVEN"); }
      const child = this.#child;
      if (!child) return;
      if (!this.#exitObserved) { try { child.terminate(); } catch { /* exact reap decides */ } }
      try { await child.dispose(); } catch { throw error("CLAUDE_ENROLLMENT_CLEANUP_UNPROVEN"); }
      this.#child = undefined;
    })();
    return this.#cleanup;
  }
  #terminal(state: Terminal, failureCode?: string): Promise<void> {
    if (this.#finish) return this.#finish;
    this.#stopping = true;
    this.#abort.abort();
    if (this.#timer) clearTimeout(this.#timer);
    this.#finish = (async () => {
      await this.#disposeChild();
      // A post-login account probe is a separate sequential child, even after login disposal.
      try { await this.#stage; } catch { throw error("CLAUDE_ENROLLMENT_CLEANUP_UNPROVEN"); }
      const { authorizationUrl: _, failureCode: __, ...snapshot } = this.snapshot();
      this.#snapshot = { ...snapshot, state, ...(failureCode ? { failureCode } : {}) };
      this.#resolveSettled(this.snapshot());
    })().catch(() => {
      this.#fault = error("CLAUDE_ENROLLMENT_CLEANUP_UNPROVEN");
      this.#rejectSettled(this.#fault);
      throw this.#fault;
    });
    return this.#finish;
  }
}

async function discardOutput(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader(); let count = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) return;
      count += value.byteLength;
      value.fill(0);
      if (count > 65_536) throw error();
    }
  } finally { reader.releaseLock(); }
}
