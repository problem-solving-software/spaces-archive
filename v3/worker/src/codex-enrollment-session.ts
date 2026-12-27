import {
  decodeAccountRead,
  decodeEnrollmentNotification,
  decodeLoginStart,
  decodeLoginCancel,
  displayAccountName,
  encodeAccountReadRequest,
  encodeLoginCancelRequest,
  encodeLoginStartRequest,
  MAXIMUM_AUTHENTICATION_REF_BYTES,
  type EnrollmentNotification,
  type LoginCancel,
} from "./codex-enrollment-protocol.ts";
import { randomUUID } from "node:crypto";

export type EnrollmentState =
  | "starting"
  | "waiting_for_user"
  | "verifying_account"
  | "completed"
  | "cancelled"
  | "expired"
  | "failed";

export interface EnrollmentSnapshot {
  readonly state: EnrollmentState;
  readonly authenticationRef: string;
  readonly authorizationUrl?: string;
  readonly accountDisplayName?: string;
  readonly failureCode?: string;
  readonly expiresAt: number;
}

export interface EnrollmentTransport {
  /** JSON-RPC requests may hang; op21/native shutdown owns TERM → KILL → exact reap. */
  request(method: string, params: unknown): Promise<unknown>;
  subscribe(listener: (event: { readonly method: string; readonly params: unknown }) => void): () => void;
  onEof(listener: () => void): () => void;
  /** Native op21 owns TERM → KILL → exact reap; it does not wait on JSON-RPC. */
  shutdown(deadlineMs: number): Promise<{ readonly reaped: boolean }>;
}

export type EnrollmentTransportFactoryCustody = "no_child" | "reaped";

/** A rejected factory is terminally safe only when it carries one of these proofs. */
export class EnrollmentTransportFactoryError extends Error {
  constructor(readonly custody: EnrollmentTransportFactoryCustody, message = custody) {
    super(message);
    this.name = "EnrollmentTransportFactoryError";
  }
}

export interface CodexEnrollmentSessionOptions {
  /**
   * A rejection must be EnrollmentTransportFactoryError("no_child"|"reaped").
   * Any other rejection leaves custody unproven and cannot publish a terminal state.
   */
  readonly transportFactory: () => Promise<EnrollmentTransport> | EnrollmentTransport;
  readonly authenticationRefFactory?: () => string;
  readonly now?: () => number;
  readonly deadlineMs?: number;
  readonly factorySettlementTimeoutMs?: number;
  readonly shutdownDeadlineMs?: number;
}

export class CodexEnrollmentSessionError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "CodexEnrollmentSessionError";
  }
}

export class CodexEnrollmentSession {
  private readonly now: () => number;
  private readonly deadlineMs: number;
  private readonly authenticationRefFactory: () => string;
  private readonly factorySettlementTimeoutMs: number;
  private readonly shutdownDeadlineMs: number;
  private transport: EnrollmentTransport | undefined;
  private unsubscribe: (() => void) | undefined;
  private unsubscribeEof: (() => void) | undefined;
  private beginPromise: Promise<EnrollmentSnapshot> | undefined;
  private settlePromise: Promise<EnrollmentSnapshot> | undefined;
  private settleResolve: ((snapshot: EnrollmentSnapshot) => void) | undefined;
  private privateLoginId: string | undefined;
  private snapshotValue: EnrollmentSnapshot | undefined;
  private shutdownPromise: Promise<void> | undefined;
  private terminalPromise: Promise<void> | undefined;
  private tearingDown = false;
  private reapFailed = false;
  private transportFactoryPromise: Promise<EnrollmentTransport> | undefined;
  private transportFactorySettled = false;
  private transportFactoryCustody: EnrollmentTransportFactoryCustody | "unknown" = "unknown";
  private pendingTerminal: {
    readonly state: Extract<EnrollmentState, "completed" | "cancelled" | "expired" | "failed">;
    readonly patch: Partial<EnrollmentSnapshot>;
  } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private processingNotification = Promise.resolve();

  constructor(private readonly options: CodexEnrollmentSessionOptions) {
    this.now = options.now ?? Date.now;
    this.authenticationRefFactory = options.authenticationRefFactory ?? randomUUID;
    this.deadlineMs = options.deadlineMs ?? 10 * 60 * 1_000;
    this.factorySettlementTimeoutMs = options.factorySettlementTimeoutMs ?? 1_000;
    this.shutdownDeadlineMs = options.shutdownDeadlineMs ?? 1_000;
    if (!Number.isSafeInteger(this.deadlineMs) || this.deadlineMs < 1) {
      throw new CodexEnrollmentSessionError("ENROLLMENT_DEADLINE_INVALID");
    }
    if (!Number.isSafeInteger(this.factorySettlementTimeoutMs) || this.factorySettlementTimeoutMs < 1) {
      throw new CodexEnrollmentSessionError("ENROLLMENT_FACTORY_TIMEOUT_INVALID");
    }
    if (!Number.isSafeInteger(this.shutdownDeadlineMs) || this.shutdownDeadlineMs < 1) {
      throw new CodexEnrollmentSessionError("ENROLLMENT_SHUTDOWN_DEADLINE_INVALID");
    }
  }

  snapshot(): EnrollmentSnapshot {
    this.expireIfNeeded();
    if (this.snapshotValue === undefined) {
      throw new CodexEnrollmentSessionError("ENROLLMENT_NOT_STARTED");
    }
    return this.snapshotValue;
  }

  async begin(): Promise<EnrollmentSnapshot> {
    if (this.reapFailed) throw new CodexEnrollmentSessionError("ENROLLMENT_SHUTDOWN");
    if (this.snapshotValue !== undefined) {
      if (this.snapshotValue.state !== "starting") return this.snapshot();
      if (this.terminalPromise !== undefined) {
        throw new CodexEnrollmentSessionError("ENROLLMENT_SHUTDOWN");
      }
    } else if (this.terminalPromise !== undefined || this.reapFailed) {
      throw new CodexEnrollmentSessionError("ENROLLMENT_SHUTDOWN");
    }
    if (this.beginPromise !== undefined) return this.beginPromise;
    const authenticationRef = this.authenticationRefFactory();
    const refBytes = new TextEncoder().encode(authenticationRef).byteLength;
    if (authenticationRef.length === 0 || refBytes > MAXIMUM_AUTHENTICATION_REF_BYTES) {
      throw new CodexEnrollmentSessionError("ENROLLMENT_AUTHENTICATION_REF_INVALID");
    }
    const expiresAt = this.now() + this.deadlineMs;
    this.setSnapshot({ state: "starting", authenticationRef, expiresAt });
    this.scheduleExpiry();
    this.settlePromise = new Promise((resolve) => {
      this.settleResolve = resolve;
    });
    this.beginPromise = this.start().finally(() => { this.beginPromise = undefined; });
    return this.beginPromise;
  }

  async waitForSettled(): Promise<EnrollmentSnapshot> {
    if (this.settlePromise === undefined) throw new CodexEnrollmentSessionError("ENROLLMENT_NOT_STARTED");
    return this.settlePromise;
  }

  async cancel(authenticationRef: string): Promise<EnrollmentSnapshot> {
    const current = this.snapshot();
    if (current.authenticationRef !== authenticationRef) throw new CodexEnrollmentSessionError("ENROLLMENT_CONFLICT");
    if (current.state === "cancelled" || current.state === "expired") return current;
    if (current.state === "completed" || current.state === "failed") return current;
    if (this.privateLoginId === undefined) {
      await this.finishTerminal("cancelled");
      return this.snapshot();
    }
    if (this.transport === undefined) throw new CodexEnrollmentSessionError("ENROLLMENT_NOT_READY");
    let cancel: LoginCancel;
    try {
      const request = this.transport.request("account/login/cancel", encodeLoginCancelRequest(this.privateLoginId));
      cancel = decodeLoginCancel(await this.withDeadline(request, this.shutdownDeadlineMs, "ENROLLMENT_CANCEL_DEADLINE"));
    } catch (error) {
      if (error instanceof CodexEnrollmentSessionError && error.code === "ENROLLMENT_CANCEL_DEADLINE") {
        await this.finishTerminal("cancelled");
        return this.snapshot();
      }
      try { await this.finishTerminal("failed", { failureCode: "ENROLLMENT_PROTOCOL_MALFORMED" }); } catch { /* reap failure remains nonterminal */ }
      throw error;
    }
    if (cancel.status !== "canceled" && cancel.status !== "notFound") {
      throw new CodexEnrollmentSessionError("ENROLLMENT_CANCEL_REJECTED");
    }
    await this.finishTerminal("cancelled");
    return this.snapshot();
  }

  async shutdown(): Promise<void> {
    if (this.snapshotValue === undefined) return;
    await this.finishTerminal("failed", { failureCode: "ENROLLMENT_SHUTDOWN" });
  }

  private async reapTransport(): Promise<void> {
    if (this.shutdownPromise !== undefined) return this.shutdownPromise;
    if (this.transport === undefined && this.transportFactoryPromise !== undefined && !this.transportFactorySettled) {
      try {
        await this.withFactoryDeadline(this.transportFactoryPromise);
        await Promise.resolve();
      } catch {
        throw new CodexEnrollmentSessionError("ENROLLMENT_TRANSPORT_CUSTODY_UNPROVEN");
      }
    }
    const transport = this.transport;
    if (transport === undefined) {
      if (this.transportFactorySettled && this.transportFactoryCustody === "unknown") {
        throw new CodexEnrollmentSessionError("ENROLLMENT_TRANSPORT_CUSTODY_UNPROVEN");
      }
      return;
    }
    this.shutdownPromise = (async () => {
      this.unsubscribe?.(); this.unsubscribe = undefined;
      this.unsubscribeEof?.(); this.unsubscribeEof = undefined;
      if (this.timer !== undefined) clearTimeout(this.timer);
      const result = await transport.shutdown(this.shutdownDeadlineMs);
      if (!result.reaped) {
        throw new CodexEnrollmentSessionError("ENROLLMENT_REAP_UNPROVEN");
      }
      this.transport = undefined;
    })();
    return this.shutdownPromise;
  }

  private finishTerminal(
    state: Extract<EnrollmentState, "completed" | "cancelled" | "expired" | "failed">,
    patch: Partial<EnrollmentSnapshot> = {},
  ): Promise<void> {
    if (this.terminalPromise !== undefined) return this.terminalPromise;
    this.pendingTerminal = { state, patch };
    this.tearingDown = true;
    this.terminalPromise = (async () => {
      try {
        await this.reapTransport();
      } catch (error) {
        this.reapFailed = true;
        throw error;
      }
      if (this.snapshotValue === undefined) return;
      this.setSnapshot({ ...this.snapshotValue, ...patch, state });
      this.pendingTerminal = undefined;
      this.resolveSettled();
    })();
    return this.terminalPromise;
  }

  private async start(): Promise<EnrollmentSnapshot> {
    try {
      this.transportFactoryPromise = Promise.resolve().then(() => this.options.transportFactory());
      try {
        this.transport = await this.transportFactoryPromise;
      } catch (error) {
        if (error instanceof EnrollmentTransportFactoryError) this.transportFactoryCustody = error.custody;
        throw error;
      } finally {
        this.transportFactorySettled = true;
      }
      if (this.tearingDown) {
        if (this.reapFailed && this.transport !== undefined) {
          await this.reapLateTransport(this.transport);
          this.reapFailed = false;
          this.commitPendingTerminal();
        }
        await this.terminalPromise?.catch(() => undefined);
        return this.snapshot();
      }
      this.unsubscribe = this.transport.subscribe((event) => {
        this.processingNotification = this.processingNotification.then(() => this.handleNotification(event.method, event.params));
      });
      this.unsubscribeEof = this.transport.onEof(() => {
        const terminal = this.finishTerminal("failed", { failureCode: "ENROLLMENT_EOF" });
        void terminal.catch(() => undefined);
      });
      const account = decodeAccountRead(await this.transport.request("account/read", encodeAccountReadRequest()));
      if (this.tearingDown) {
        await this.terminalPromise?.catch(() => undefined);
        return this.snapshot();
      }
      this.expireIfNeeded();
      if (this.snapshot().state === "expired") throw new CodexEnrollmentSessionError("ENROLLMENT_EXPIRED");
      if (account.account !== null) {
        await this.finishTerminal("completed", {
          accountDisplayName: displayAccountName(account.account),
          expiresAt: this.now(),
        });
        return this.snapshot();
      }
      const login = decodeLoginStart(await this.transport.request("account/login/start", encodeLoginStartRequest()));
      if (this.tearingDown) {
        await this.terminalPromise?.catch(() => undefined);
        return this.snapshot();
      }
      if (this.snapshot().state === "expired") throw new CodexEnrollmentSessionError("ENROLLMENT_EXPIRED");
      this.privateLoginId = login.loginId;
      this.setSnapshot({ ...this.snapshot(), state: "waiting_for_user", authorizationUrl: login.authorizationUrl });
      return this.snapshot();
    } catch (error) {
      if (this.tearingDown && this.reapFailed && this.transportFactoryCustody !== "unknown") {
        this.reapFailed = false;
        this.commitPendingTerminal();
      }
      const failureCode = error instanceof Error && error.name === "EnrollmentProtocolError"
        ? (error as { code?: string }).code ?? "ENROLLMENT_PROTOCOL"
        : "ENROLLMENT_START_FAILED";
      try { await this.finishTerminal("failed", { failureCode }); } catch { /* reap failure remains nonterminal */ }
      throw error;
    }
  }

  private async handleNotification(method: string, params: unknown): Promise<void> {
    if (this.snapshotValue === undefined || this.tearingDown) return;
    if (["completed", "cancelled", "expired", "failed"].includes(this.snapshotValue.state)) return;
    let notification: EnrollmentNotification;
    try {
      notification = decodeEnrollmentNotification(method, params);
    } catch {
      try { await this.finishTerminal("failed", { failureCode: "ENROLLMENT_PROTOCOL_MALFORMED" }); } catch { /* reap failure remains nonterminal */ }
      return;
    }
    if (notification.method === "account/updated") {
      if (this.transport === undefined) return;
      try {
        const account = decodeAccountRead(await this.transport.request("account/read", encodeAccountReadRequest()));
        if (account.account !== null) {
          this.setSnapshot({ ...this.snapshot(), accountDisplayName: displayAccountName(account.account) });
        }
      } catch {
        try { await this.finishTerminal("failed", { failureCode: "ENROLLMENT_PROTOCOL_MALFORMED" }); } catch { /* reap failure remains nonterminal */ }
      }
      return;
    }
    if (notification.value.loginId !== this.privateLoginId) {
      try { await this.finishTerminal("failed", { failureCode: "ENROLLMENT_WRONG_LOGIN_ID" }); } catch { /* reap failure remains nonterminal */ }
      return;
    }
    if (!notification.value.success) {
      try { await this.finishTerminal("failed", { failureCode: "ENROLLMENT_PROVIDER_LOGIN_FAILED" }); } catch { /* reap failure remains nonterminal */ }
      return;
    }
    this.setSnapshot({ ...this.snapshot(), state: "verifying_account" });
    if (this.transport === undefined) return;
    try {
      const account = decodeAccountRead(await this.transport.request("account/read", encodeAccountReadRequest()));
      if (account.account === null) {
        await this.finishTerminal("failed", { failureCode: "ENROLLMENT_ACCOUNT_NOT_AUTHENTICATED" });
      } else {
        await this.finishTerminal("completed", { accountDisplayName: displayAccountName(account.account) });
      }
    } catch {
      try { await this.finishTerminal("failed", { failureCode: "ENROLLMENT_PROTOCOL_MALFORMED" }); } catch { /* reap failure remains nonterminal */ }
    }
  }

  private expireIfNeeded(): void {
    const snapshot = this.snapshotValue;
    if (snapshot === undefined || !["starting", "waiting_for_user", "verifying_account"].includes(snapshot.state)) return;
    if (this.now() < snapshot.expiresAt) return;
    void this.finishTerminal("expired").catch(() => undefined);
  }

  private scheduleExpiry(): void {
    const delay = Math.max(0, this.snapshot().expiresAt - this.now());
    this.timer = setTimeout(() => this.expireIfNeeded(), delay);
    if (typeof this.timer === "object" && "unref" in this.timer) this.timer.unref();
  }

  private async withFactoryDeadline(factory: Promise<EnrollmentTransport>): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        factory.then(() => undefined, () => undefined),
        new Promise<void>((_, reject) => {
          timeout = setTimeout(
            () => reject(new CodexEnrollmentSessionError("ENROLLMENT_TRANSPORT_CUSTODY_UNPROVEN")),
            this.factorySettlementTimeoutMs,
          );
          if (typeof timeout === "object" && "unref" in timeout) timeout.unref();
        }),
      ]);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }

  private async withDeadline<T>(promise: Promise<T>, deadlineMs: number, code: string): Promise<T> {
    promise.catch(() => undefined);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_, reject) => {
          timeout = setTimeout(() => reject(new CodexEnrollmentSessionError(code)), deadlineMs);
          if (typeof timeout === "object" && "unref" in timeout) timeout.unref();
        }),
      ]);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
  }

  private async reapLateTransport(transport: EnrollmentTransport): Promise<void> {
    const result = await transport.shutdown(this.shutdownDeadlineMs);
    if (!result.reaped) throw new CodexEnrollmentSessionError("ENROLLMENT_REAP_UNPROVEN");
    this.transport = undefined;
  }

  private commitPendingTerminal(): void {
    const pending = this.pendingTerminal;
    if (pending === undefined || this.snapshotValue === undefined) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.setSnapshot({ ...this.snapshotValue, ...pending.patch, state: pending.state });
    this.pendingTerminal = undefined;
    this.terminalPromise = Promise.resolve();
    this.resolveSettled();
  }

  private setSnapshot(snapshot: EnrollmentSnapshot): void {
    this.snapshotValue = snapshot;
  }

  private resolveSettled(): void {
    if (this.settleResolve !== undefined && this.snapshotValue !== undefined) {
      const resolve = this.settleResolve; this.settleResolve = undefined; resolve(this.snapshotValue);
    }
  }
}
