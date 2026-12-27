import {
  CODEX_LOGIN_MODE_REF,
  type CodexEnrollmentBeginRequest,
  type CodexEnrollmentCancelRequest,
  type CodexEnrollmentFlowState,
  type CodexEnrollmentSnapshot,
  type CodexHarnessState,
  type CodexProfileLayout,
  type CodexEnrollmentViewer,
  type CodexWorkerControl,
  type CodexEnrollmentTerminalCommitIntent,
  type CodexEnrollmentCleanupCommitReceipt,
} from "../../shared/ts/codex-enrollment-state.ts";
import { CodexEnrollmentError } from "./codex-enrollment-error.ts";
import { bindEnrollmentProvider } from "./harness-enrollment-provider.ts";
import type { ClaudeCodeEnrollmentFlowOptions, CodexEnrollmentAdmission, CodexEnrollmentFlowOptions } from "./codex-enrollment-options.ts";
import type {
  CodexEnrollmentActiveFlow as ActiveFlow,
  CodexEnrollmentTerminalTombstone as TerminalTombstone,
} from "./codex-enrollment-internal.ts";
import {
  safeDisplayName,
  sameTerminal,
  sanitizeLayout,
  toMilliseconds,
  validateAuthenticationRef,
  validateCancelResult,
  validatePollResult,
  validateWorkerStartResult,
} from "./codex-enrollment-validation.ts";

const DEFAULT_HOST_DEADLINE_MS = 10 * 60 * 1000;

export { CodexEnrollmentError, type CodexEnrollmentErrorCode } from "./codex-enrollment-error.ts";
export type { CodexEnrollmentAdmission, CodexEnrollmentFlowOptions } from "./codex-enrollment-options.ts";
/**
 * Host-owned enrollment lifecycle with a fixed provider binding.
 *
 * This class deliberately accepts no provider login id, path, argv,
 * environment, token, or credential-store data. The Worker owns those values
 * and is reached only through the narrow injected control interface.
 */
export class CodexEnrollmentFlow {
  readonly #worker: Pick<CodexWorkerControl, "cancel" | "poll">;
  readonly #provider: ReturnType<typeof bindEnrollmentProvider>;
  readonly #sealSha256: Uint8Array;
  readonly #now: () => number;
  readonly #hostDeadlineMs: number;
  readonly #authorizeBegin: CodexEnrollmentFlowOptions["authorizeBegin"];
  readonly #authorizeCancel: CodexEnrollmentFlowOptions["authorizeCancel"];
  readonly #durableCommit: CodexEnrollmentFlowOptions["durableCommit"];
  readonly #durableCommitCleanup: CodexEnrollmentFlowOptions["durableCommitCleanup"];
  readonly #recordActivation: CodexEnrollmentFlowOptions["recordActivation"];
  #localOwnerPrincipalUid: string | undefined;
  #layout: CodexProfileLayout;
  #installationTrusted: boolean;
  #flowState: CodexEnrollmentFlowState = "idle";
  #flow: ActiveFlow | undefined = undefined;
  #generation = 1;
  #epoch = 0;
  #beginPromise: Promise<CodexEnrollmentSnapshot> | undefined;
  #pendingBeginRequest: CodexEnrollmentBeginRequest | undefined;
  #executionFenced = false;
  #accountDisplayName: string | undefined = undefined;
  #errorReasonRef: "worker_unavailable" | "invalid_worker_response" | undefined = undefined;
  #mutationTail: Promise<void> = Promise.resolve();
  #tombstone: TerminalTombstone | undefined;
  #probePending = false;
  #cutoffGeneration: number | undefined;

  constructor(options: CodexEnrollmentFlowOptions | ClaudeCodeEnrollmentFlowOptions) {
    this.#provider = bindEnrollmentProvider(options);
    if (!Number.isSafeInteger(options.hostDeadlineMs ?? DEFAULT_HOST_DEADLINE_MS) ||
      (options.hostDeadlineMs ?? DEFAULT_HOST_DEADLINE_MS) <= 0) {
      throw new TypeError("host deadline is invalid");
    }
    if (!(options.sealSha256 instanceof Uint8Array) || options.sealSha256.byteLength !== 32) {
      throw new TypeError("Codex enrollment seal digest is invalid");
    }
    if (typeof options.durableCommit !== "function" || typeof options.durableCommitCleanup !== "function" ||
      typeof options.recordActivation !== "function") {
      throw new TypeError("Codex enrollment durable owners are required");
    }
    this.#worker = options.worker;
    this.#sealSha256 = options.sealSha256.slice();
    this.#now = options.now ?? (() => Date.now());
    this.#hostDeadlineMs = options.hostDeadlineMs ?? DEFAULT_HOST_DEADLINE_MS;
    this.#authorizeBegin = options.authorizeBegin;
    this.#authorizeCancel = options.authorizeCancel;
    this.#durableCommit = options.durableCommit;
    this.#durableCommitCleanup = options.durableCommitCleanup;
    this.#recordActivation = options.recordActivation;
    this.#layout = sanitizeLayout(options.layout ?? { state: "absent" });
    this.#installationTrusted = options.installationTrusted ?? false;
  }

  snapshot(viewer?: CodexEnrollmentViewer): CodexEnrollmentSnapshot {
    const snapshot: CodexEnrollmentSnapshot = {
      flowState: this.#flowState,
      layout: this.#layout,
      harness: this.#descriptor(viewer),
    };
    if (this.#flow !== undefined) {
      const result = {
        ...snapshot,
      };
      const activeState = this.#flowState === "starting" || this.#flowState === "waiting_for_user" ||
        this.#flowState === "cancelling" || this.#flowState === "verifying_account";
      if (activeState && this.#canViewAuthentication(viewer) && this.#flow.authenticationRef !== undefined) {
        result.authenticationRef = this.#flow.authenticationRef;
      }
      const waiting = this.#flowState === "waiting_for_user" || this.#flowState === "starting";
      if (waiting && this.#authorizationUrl !== undefined) result.authorizationUrl = this.#authorizationUrl;
      if (waiting || this.#flowState === "verifying_account") result.expiresAt = this.#flow.expiresAt;
      return result;
    }
    return snapshot;
  }

  #authorizationUrl: string | undefined = undefined;

  #canViewAuthentication(viewer: CodexEnrollmentViewer | undefined): boolean {
    return viewer !== undefined && this.#flow !== undefined &&
      (viewer.principalUid === this.#flow.request.principalUid ||
        viewer.principalUid === this.#localOwnerPrincipalUid);
  }

  async begin(request: CodexEnrollmentBeginRequest): Promise<CodexEnrollmentSnapshot> {
    if (this.#beginPromise !== undefined) {
      if (this.#pendingBeginRequest !== undefined && this.#sameRequest(this.#pendingBeginRequest, request)) {
        return this.#beginPromise;
      }
      throw new CodexEnrollmentError("FLOW_CONFLICT");
    }
    if (this.#flow !== undefined && this.#sameRequest(this.#flow.request, request)) {
      if (!(this.#flowState === "failed" && !this.#flow.committed)) {
        return this.snapshot({ principalUid: request.principalUid, sessionUid: request.sessionUid });
      }
    }
    const operation = this.#beginInternal(request);
    this.#beginPromise = operation;
    this.#pendingBeginRequest = { ...request };
    try {
      return await operation;
    } finally {
      if (this.#beginPromise === operation) {
        this.#beginPromise = undefined;
        this.#pendingBeginRequest = undefined;
      }
    }
  }

  async #beginInternal(request: CodexEnrollmentBeginRequest): Promise<CodexEnrollmentSnapshot> {
    if (this.#executionFenced) throw new CodexEnrollmentError("WORKER_UNAVAILABLE");
    if (this.#probePending) throw new CodexEnrollmentError("FLOW_CONFLICT");
    if (!this.#installationTrusted || !this.#provider.canBeginWithLayout(this.#layout)) {
      throw new CodexEnrollmentError("INSTALLATION_UNAVAILABLE");
    }
    const admissionEpoch = this.#epoch;
    const admission = await this.#validateAdmission(request);
    if (admissionEpoch !== this.#epoch) throw new CodexEnrollmentError("FLOW_RESTARTED");
    const cutoffCompletion = this.#flowState === "completed" && this.#flow?.activationSucceeded === false &&
      this.#flow.reaped && this.#flow.committed;
    if (this.#flow !== undefined && !["failed", "cancelled", "expired"].includes(this.#flowState) && !cutoffCompletion) {
      throw new CodexEnrollmentError("FLOW_CONFLICT");
    }

    const generation = this.#generation;
    const epoch = ++this.#epoch;
    this.#flowState = "starting";
    this.#flow = undefined;
    this.#authorizationUrl = undefined;
    this.#errorReasonRef = undefined;
    this.#accountDisplayName = undefined;
    this.#flow = {
      generation,
      epoch,
      authenticationRef: undefined,
      request: { ...request },
      expiresAt: this.#now() + this.#hostDeadlineMs,
      accountVerified: false,
      activationSucceeded: false,
      reaped: false,
      committed: false,
      pendingTerminal: undefined,
    };
    this.#localOwnerPrincipalUid = admission.localOwnerPrincipalUid ?? request.principalUid;
    return this.#startWorker(this.#flow);
  }

  async #startWorker(active: ActiveFlow): Promise<CodexEnrollmentSnapshot> {
    const startingLayout = this.#layout;
    try {
      const result = await this.#provider.begin(active.generation, this.#sealSha256.slice());
      const provisionalRef = result !== null && typeof result === "object"
        ? (result as Record<string, unknown>).authenticationRef
        : undefined;
      const authenticationRef = validateAuthenticationRef(provisionalRef);
      active.authenticationRef = authenticationRef;
      const start = validateWorkerStartResult(result, this.#provider.validateAuthorizationUrl);
      if (this.#flow !== active || active.epoch !== this.#epoch || this.#flowState !== "starting") {
        if (!active.reaped) {
          const reap = await this.#worker.cancel({ generation: active.generation, authenticationRef });
          await this.#commitCleanup(active, reap, "failed_start", authenticationRef);
          active.reaped = true;
        }
        throw new CodexEnrollmentError("FLOW_RESTARTED");
      }
      const providerExpiry = toMilliseconds(start.expiresAt);
      const now = this.#now();
      const expiresAt = Math.min(providerExpiry, now + this.#hostDeadlineMs);
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0 ||
        (start.state === "WAITING_FOR_USER" && expiresAt <= now)) {
        throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
      }
      // A valid native Begin requires profile validation before Worker launch.
      if (this.#layout === startingLayout && startingLayout.state === "absent") {
        this.#layout = sanitizeLayout({ state: "ready" });
      }
      active.expiresAt = expiresAt;
      if (start.state === "ACCOUNT_ALREADY_PRESENT") {
        this.#flowState = "verifying_account";
        this.#accountDisplayName = safeDisplayName(start.accountDisplayName);
        return this.#pollWorker(active);
      }
      const authorizationUrl = this.#provider.validateAuthorizationUrl(start.authorizationUrl);
      this.#authorizationUrl = authorizationUrl;
      active.committed = true;
      this.#flowState = "waiting_for_user";
      return this.snapshot({ principalUid: active.request.principalUid, sessionUid: active.request.sessionUid });
    } catch (error) {
      if (error instanceof CodexEnrollmentError && error.code === "FLOW_RESTARTED") throw error;
      if (!active.reaped) {
        try {
          const reap = active.authenticationRef === undefined
            ? await this.#worker.cancel({ generation: active.generation })
            : await this.#worker.cancel({ generation: active.generation, authenticationRef: active.authenticationRef });
          await this.#commitCleanup(active, reap, "failed_start", active.authenticationRef);
          if (!reap.reaped) this.#executionFenced = true;
          else {
            active.reaped = true;
            this.#generation = Math.max(this.#generation, active.generation + 1);
          }
        } catch {
          this.#executionFenced = true;
        }
      }
      if (!this.#owns(active)) throw new CodexEnrollmentError("FLOW_RESTARTED");
      if (this.#executionFenced) {
        this.#flowState = "cancelling";
        this.#errorReasonRef = "worker_unavailable";
        throw new CodexEnrollmentError("WORKER_UNAVAILABLE");
      }
      this.#flowState = "failed";
      this.#errorReasonRef = error instanceof CodexEnrollmentError &&
          error.code === "INVALID_WORKER_RESPONSE"
        ? "invalid_worker_response"
        : "worker_unavailable";
      if (error instanceof CodexEnrollmentError) throw error;
      throw new CodexEnrollmentError("WORKER_UNAVAILABLE");
    }
  }

  async #pollWorker(active: ActiveFlow, acknowledgeTerminal = false): Promise<CodexEnrollmentSnapshot> {
    if (active.authenticationRef === undefined) throw new CodexEnrollmentError("WORKER_UNAVAILABLE");
    const epoch = active.epoch;
    const result = validatePollResult(await this.#worker.poll({
      generation: active.generation,
      authenticationRef: active.authenticationRef,
      acknowledgeTerminal,
    }));
    if (!this.#owns(active, epoch)) throw new CodexEnrollmentError("FLOW_RESTARTED");
    if (result.generation !== active.generation || result.authenticationRef !== active.authenticationRef) {
      throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
    }
    if (!result.reaped) {
      if (this.#flowState !== "cancelling") {
        if (result.state === "STARTING") this.#flowState = "starting";
        else if (result.state === "WAITING_FOR_USER") this.#flowState = "waiting_for_user";
        else this.#flowState = "verifying_account";
      }
      return this.snapshot({ principalUid: active.request.principalUid, sessionUid: active.request.sessionUid });
    }
    const intent = {
      generation: active.generation,
      authenticationRef: active.authenticationRef,
      epoch,
      state: result.state,
      accountPresent: result.accountPresent,
      ...(result.accountDisplayName === undefined ? {} : { accountDisplayName: safeDisplayName(result.accountDisplayName) }),
      ...(result.failureReason === undefined ? {} : { failureReason: result.failureReason }),
    } as CodexEnrollmentTerminalCommitIntent;
    active.pendingTerminal = intent;
    active.accountVerified = result.accountPresent;
    active.reaped = result.reaped;
    if (result.accountDisplayName !== undefined) this.#accountDisplayName = safeDisplayName(result.accountDisplayName);
    this.#flowState = result.state === "COMPLETED" ? "verifying_account" : "cancelling";
    if (acknowledgeTerminal) return this.snapshot();
    return this.snapshot({ principalUid: active.request.principalUid, sessionUid: active.request.sessionUid });
  }

  #owns(active: ActiveFlow, epoch = active.epoch): boolean {
    return this.#flow === active && active.epoch === epoch && this.#epoch === epoch;
  }

  async poll(): Promise<CodexEnrollmentSnapshot> {
    const active = this.#requireActiveFlow();
    return this.#enqueueMutation(() => this.#pollWorker(active));
  }

  terminalCommitIntent(): CodexEnrollmentTerminalCommitIntent | undefined {
    return this.#flow?.pendingTerminal;
  }

  async commitTerminal(intent: CodexEnrollmentTerminalCommitIntent): Promise<CodexEnrollmentSnapshot> {
    return this.#enqueueMutation(async () => {
      if (this.#tombstone !== undefined && this.#sameIntent(this.#tombstone.intent, intent)) {
        return this.snapshot();
      }
      const active = this.#flow;
      if (active === undefined || active.pendingTerminal === undefined || !this.#sameIntent(active.pendingTerminal, intent) || !this.#owns(active, intent.epoch)) {
        throw new CodexEnrollmentError("FLOW_RESTARTED");
      }
      const durableReceipt = await this.#durableCommit(intent);
      if (durableReceipt?.committed !== true) throw new CodexEnrollmentError("WORKER_UNAVAILABLE");
      if (!this.#owns(active, intent.epoch)) throw new CodexEnrollmentError("FLOW_RESTARTED");
      const terminal = validatePollResult(await this.#worker.poll({
        generation: intent.generation,
        authenticationRef: intent.authenticationRef,
        acknowledgeTerminal: true,
      }));
      if (!this.#owns(active, intent.epoch)) throw new CodexEnrollmentError("FLOW_RESTARTED");
      if (!sameTerminal(terminal, intent)) {
        this.#executionFenced = true;
        throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
      }
      active.reaped = true;
      if (intent.state === "COMPLETED") {
        if (this.#cutoffGeneration === active.generation) {
          active.activationSucceeded = false;
        } else {
          const activation = await this.#recordActivation({
            generation: intent.generation,
            authenticationRef: intent.authenticationRef,
            ...(intent.accountDisplayName === undefined ? {} : { accountDisplayName: intent.accountDisplayName }),
          });
          if (!this.#owns(active, intent.epoch)) throw new CodexEnrollmentError("FLOW_RESTARTED");
          if (activation === null || typeof activation !== "object" || typeof activation.activated !== "boolean") {
            throw new CodexEnrollmentError("WORKER_UNAVAILABLE");
          }
          active.activationSucceeded = activation.activated;
        }
        active.accountVerified = intent.accountPresent;
        this.#accountDisplayName = intent.accountDisplayName;
        this.#flowState = "completed";
      } else {
        this.#flowState = intent.state === "CANCELLED" ? "cancelled" : intent.state === "EXPIRED" ? "expired" : "failed";
        this.#errorReasonRef = intent.state === "FAILED" ? "worker_unavailable" : undefined;
      }
      this.#tombstone = {
        generation: intent.generation,
        authenticationRef: intent.authenticationRef,
        principalUid: active.request.principalUid,
        intent: { ...intent },
      };
      active.pendingTerminal = undefined;
      active.authenticationRef = undefined;
      active.committed = true;
      this.#authorizationUrl = undefined;
      this.#executionFenced = false;
      this.#generation = Math.max(this.#generation, active.generation + 1);
      if (this.#cutoffGeneration === active.generation) this.#cutoffGeneration = undefined;
      return this.snapshot();
    });
  }

  acceptTerminalCommit(intent: CodexEnrollmentTerminalCommitIntent): Promise<CodexEnrollmentSnapshot> {
    return this.commitTerminal(intent);
  }

  async probeAccount(): Promise<CodexEnrollmentSnapshot> {
    if (this.#probePending) throw new CodexEnrollmentError("FLOW_CONFLICT");
    this.#probePending = true;
    try {
      return await this.#enqueueMutation(async () => {
        if ((this.#flow !== undefined && !["cancelled", "expired", "failed", "completed"].includes(this.#flowState)) ||
          this.#executionFenced) throw new CodexEnrollmentError("FLOW_CONFLICT");
        const generation = this.#generation;
        const result = await this.#provider.probe(generation, this.#sealSha256.slice());
        if (result === null || typeof result !== "object" || typeof result.accountPresent !== "boolean" ||
          Object.keys(result).some((key) => !["accountPresent", "accountDisplayName"].includes(key))) {
          throw new CodexEnrollmentError("INVALID_WORKER_RESPONSE");
        }
        this.#accountDisplayName = result.accountPresent ? safeDisplayName(result.accountDisplayName) : undefined;
        this.#generation = Math.max(this.#generation, generation + 1);
        return this.snapshot();
      });
    } finally {
      this.#probePending = false;
    }
  }

  async systemCutoff(): Promise<CodexEnrollmentSnapshot> {
    const active = this.#flow;
    if (active === undefined) this.#epoch += 1;
    else this.#cutoffGeneration = active.generation;
    return this.#enqueueMutation(() => this.#flow === undefined
      ? Promise.resolve(this.snapshot())
      : this.#reapAndFinishInternal("cancelled", "grant_cutoff"));
  }

  async notifyLoginCompleted(): Promise<CodexEnrollmentSnapshot> {
    // Provider completion is evidence consumed through operation 24; this method
    // never verifies, activates, commits, or acknowledges a terminal result.
    return this.poll();
  }

  /** Alias used by adapters that call the provider event a completion signal. */
  completeLogin(): Promise<CodexEnrollmentSnapshot> {
    return this.notifyLoginCompleted();
  }

  async cancel(request: CodexEnrollmentCancelRequest): Promise<CodexEnrollmentSnapshot> {
    const active = this.#flow;
    const tombstone = this.#tombstone;
    const activeMatch = active !== undefined && active.authenticationRef === request.authenticationRef;
    const tombstoneMatch = tombstone?.authenticationRef === request.authenticationRef;
    if ((!activeMatch && !tombstoneMatch) || request.harnessRef !== this.#provider.harnessRef) {
      throw new CodexEnrollmentError("INVALID_REQUEST");
    }
    const admission = await this.#validateCancel(request);
    const isInitiator = (activeMatch ? active!.request.principalUid : tombstone!.principalUid) === request.principalUid;
    const isLocalOwner = admission.localOwner;
    if (!isInitiator && !isLocalOwner || admission.grant !== "allow") {
      throw new CodexEnrollmentError("PERMISSION_DENIED");
    }
    if (tombstoneMatch && !activeMatch) return this.snapshot({ principalUid: request.principalUid, sessionUid: request.sessionUid });
    if (active === undefined) throw new CodexEnrollmentError("FLOW_RESTARTED");
    if (this.#flowState === "cancelled") return this.snapshot({ principalUid: request.principalUid, sessionUid: request.sessionUid });
    if (["completed", "failed", "expired"].includes(this.#flowState)) return this.snapshot();
    if (this.#flowState === "cancelling") return this.snapshot({ principalUid: request.principalUid, sessionUid: request.sessionUid });
    return this.#enqueueMutation(async () => {
      if (this.#flow !== active || active.authenticationRef !== request.authenticationRef ||
        ["completed", "failed", "expired", "cancelled"].includes(this.#flowState)) {
        if (this.#flow !== active) throw new CodexEnrollmentError("FLOW_RESTARTED");
        return this.snapshot({ principalUid: request.principalUid, sessionUid: request.sessionUid });
      }
      if (active.pendingTerminal !== undefined || active.reaped || this.#flowState === "cancelling") {
        return this.snapshot({ principalUid: request.principalUid, sessionUid: request.sessionUid });
      }
      this.#flowState = "cancelling";
      active.epoch = ++this.#epoch;
      try {
        if (active.authenticationRef === undefined) throw new CodexEnrollmentError("WORKER_UNAVAILABLE");
        const result = await this.#worker.cancel({ generation: active.generation, authenticationRef: active.authenticationRef });
        await this.#commitCleanup(active, result, "cancelled", active.authenticationRef);
        active.reaped = true;
        return this.#pollWorker(active);
      } catch (error) {
        this.#executionFenced = true;
        this.#flowState = "cancelling";
        this.#errorReasonRef = "worker_unavailable";
        if (error instanceof CodexEnrollmentError) throw error;
        throw new CodexEnrollmentError("WORKER_UNAVAILABLE");
      }
    });
  }

  async expire(): Promise<CodexEnrollmentSnapshot> {
    return this.#enqueueMutation(() => {
      if (this.#flow === undefined || this.#flow.pendingTerminal !== undefined || this.#flow.reaped ||
        !["starting", "waiting_for_user", "verifying_account", "cancelling"].includes(this.#flowState) ||
        this.#now() < this.#flow.expiresAt) return Promise.resolve(this.snapshot());
      return this.#reapAndFinishInternal("expired", "expired");
    });
  }

  /** Invalidates all in-flight state; no enrollment flow crosses a Host restart. */
  async restart(): Promise<CodexEnrollmentSnapshot> {
    return this.#enqueueMutation(() => this.#restartInternal());
  }

  async #restartInternal(): Promise<CodexEnrollmentSnapshot> {
    const previous = this.#flow;
    if (previous?.pendingTerminal !== undefined) return this.snapshot();
    if (previous !== undefined && (this.#executionFenced || !previous.reaped)) {
      return this.#reapAndFinishInternal("cancelled", "restart");
    }
    if (previous !== undefined && !["cancelled", "expired", "failed", "completed"].includes(this.#flowState)) {
      return this.#reapAndFinishInternal("cancelled", "restart");
    }
    this.#generation += 1;
    this.#epoch += 1;
    this.#flow = undefined;
    this.#authorizationUrl = undefined;
    this.#accountDisplayName = undefined;
    this.#flowState = "cancelled";
    this.#errorReasonRef = undefined;
    return this.snapshot();
  }

  async #reapAndFinishInternal(
    state: "cancelled" | "expired",
    reason: CodexEnrollmentCleanupCommitReceipt["reason"],
  ): Promise<CodexEnrollmentSnapshot> {
    const active = this.#flow;
    if (active === undefined) {
      this.#flowState = "failed";
      this.#errorReasonRef = "worker_unavailable";
      throw new CodexEnrollmentError("WORKER_UNAVAILABLE");
    }
    if (active.pendingTerminal !== undefined || active.reaped) return this.snapshot();
    if (active.authenticationRef === undefined && this.#beginPromise !== undefined) {
      this.#flowState = "cancelling";
      active.epoch = ++this.#epoch;
      return this.#finishPendingCancellation(active, state, reason);
    }
    this.#flowState = "cancelling";
    active.epoch = ++this.#epoch;
    try {
      const result = active.authenticationRef === undefined
        ? await this.#worker.cancel({ generation: active.generation })
        : await this.#worker.cancel({ generation: active.generation, authenticationRef: active.authenticationRef });
      await this.#commitCleanup(active, result, reason, active.authenticationRef);
      active.reaped = true;
    } catch (error) {
      this.#executionFenced = true;
      this.#flowState = "cancelling";
      this.#errorReasonRef = "worker_unavailable";
      if (error instanceof CodexEnrollmentError) throw error;
      throw new CodexEnrollmentError("WORKER_UNAVAILABLE");
    }
    if (active.authenticationRef !== undefined) return this.#pollWorker(active);
    this.#flowState = state;
    this.#executionFenced = false;
    this.#authorizationUrl = undefined;
    this.#generation += 1;
    return this.snapshot();
  }

  async #finishPendingCancellation(
    active: ActiveFlow,
    state: "cancelled" | "expired",
    reason: CodexEnrollmentCleanupCommitReceipt["reason"],
  ): Promise<CodexEnrollmentSnapshot> {
    const pending = this.#beginPromise;
    if (pending === undefined) throw new CodexEnrollmentError("WORKER_UNAVAILABLE");
    try {
      const reap = await this.#worker.cancel({ generation: active.generation });
      await this.#commitCleanup(active, reap, reason, undefined);
      active.reaped = true;
    } catch (error) {
      this.#executionFenced = true;
      this.#flowState = "cancelling";
      this.#errorReasonRef = "worker_unavailable";
      throw error instanceof CodexEnrollmentError ? error : new CodexEnrollmentError("WORKER_UNAVAILABLE");
    }
    // The generation reap is authoritative; op20 may remain unresolved while its
    // late result is fenced by epoch/reaped state. Attach a handler to avoid an
    // unhandled rejection without making cancellation wait on provider startup.
    void pending.catch(() => undefined);
    this.#flowState = state;
    this.#executionFenced = false;
    this.#authorizationUrl = undefined;
    this.#generation += 1;
    return this.snapshot();
  }

  setLayout(layout: CodexProfileLayout): CodexEnrollmentSnapshot {
    this.#layout = sanitizeLayout(layout);
    return this.snapshot();
  }

  setInstallationTrusted(trusted: boolean): CodexEnrollmentSnapshot {
    this.#installationTrusted = trusted;
    return this.snapshot();
  }

  async #commitCleanup(
    active: ActiveFlow,
    value: unknown,
    reason: CodexEnrollmentCleanupCommitReceipt["reason"],
    authenticationRef: string | undefined,
  ): Promise<void> {
    validateCancelResult(value, active.generation, authenticationRef);
    if (!value.reaped) throw new CodexEnrollmentError("WORKER_UNAVAILABLE");
    const receipt = {
      generation: active.generation,
      ...(authenticationRef === undefined ? {} : { authenticationRef }),
      reaped: true as const,
      reason,
    };
    const durable = await this.#durableCommitCleanup(receipt);
    if (durable?.committed !== true) throw new CodexEnrollmentError("WORKER_UNAVAILABLE");
  }

  #enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#mutationTail.then(operation, operation);
    this.#mutationTail = run.then(() => undefined, () => undefined);
    return run;
  }

  #requireActiveFlow(): ActiveFlow {
    if (this.#flow === undefined) throw new CodexEnrollmentError("FLOW_RESTARTED");
    if (this.#flowState === "expired") throw new CodexEnrollmentError("FLOW_EXPIRED");
    if (this.#flowState === "cancelled" && this.#flow.generation !== this.#generation) {
      throw new CodexEnrollmentError("FLOW_RESTARTED");
    }
    return this.#flow;
  }

  async #validateAdmission(request: CodexEnrollmentBeginRequest): Promise<CodexEnrollmentAdmission> {
    if (request.harnessRef !== this.#provider.harnessRef || request.modeRef !== CODEX_LOGIN_MODE_REF) {
      throw new CodexEnrollmentError("PERMISSION_DENIED");
    }
    try {
      const admission = await this.#authorizeBegin({
        principalUid: request.principalUid,
        sessionUid: request.sessionUid,
        ...(request.clientUid === undefined ? {} : { clientUid: request.clientUid }),
        harnessRef: request.harnessRef,
        modeRef: request.modeRef,
        idempotencyKey: request.idempotencyKey,
      });
      if (!admission.localOwner || !admission.freshPresence || admission.grant !== "allow") {
        throw new CodexEnrollmentError("PERMISSION_DENIED");
      }
      return admission;
    } catch (error) {
      if (error instanceof CodexEnrollmentError) throw error;
      throw new CodexEnrollmentError("PERMISSION_DENIED");
    }
  }

  async #validateCancel(request: CodexEnrollmentCancelRequest): Promise<CodexEnrollmentAdmission> {
    try {
      return await this.#authorizeCancel(request);
    } catch {
      throw new CodexEnrollmentError("PERMISSION_DENIED");
    }
  }

  #sameRequest(left: CodexEnrollmentBeginRequest, right: CodexEnrollmentBeginRequest): boolean {
    return left.principalUid === right.principalUid &&
      left.harnessRef === right.harnessRef && left.modeRef === right.modeRef &&
      left.idempotencyKey === right.idempotencyKey;
  }

  #sameIntent(left: CodexEnrollmentTerminalCommitIntent, right: CodexEnrollmentTerminalCommitIntent): boolean {
    return left.generation === right.generation && left.authenticationRef === right.authenticationRef &&
      left.epoch === right.epoch && left.state === right.state && left.accountPresent === right.accountPresent &&
      left.accountDisplayName === right.accountDisplayName && left.failureReason === right.failureReason;
  }

  #descriptor(viewer?: CodexEnrollmentViewer): CodexEnrollmentSnapshot["harness"] {
    let state: CodexHarnessState;
    if (!this.#installationTrusted || this.#layout.state === "unknown") state = "UNAVAILABLE";
    else if (this.#layout.state !== "ready") state = "NEEDS_INSTALL";
    else if (this.#executionFenced) state = "DEGRADED";
    else if (["starting", "waiting_for_user", "cancelling", "verifying_account"].includes(this.#flowState)) state = "AUTHENTICATING";
    else if (this.#flowState === "failed") state = "DEGRADED";
    else if (this.#flow?.accountVerified === true && this.#flow.activationSucceeded && this.#flow.reaped) state = "READY";
    else state = "NEEDS_AUTH";
    const descriptor = {
      ...this.#provider.identity,
      state,
      featureRefs: [CODEX_LOGIN_MODE_REF] as const,
      ...(this.#flow !== undefined && this.#flow.authenticationRef !== undefined &&
          (this.#flowState === "starting" || this.#flowState === "waiting_for_user" ||
            this.#flowState === "cancelling" || this.#flowState === "verifying_account") &&
        this.#canViewAuthentication(viewer)
        ? { authenticationRef: this.#flow.authenticationRef, effectiveExpiresAt: this.#flow.expiresAt }
        : {}),
      ...(this.#accountDisplayName === undefined ? {} : { accountDisplayName: this.#accountDisplayName }),
      ...(this.#errorReasonRef === undefined ? {} : { errorReasonRef: this.#errorReasonRef }),
    };
    return descriptor;
  }
}
