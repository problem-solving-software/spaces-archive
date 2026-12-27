import type {
  CodexWorkerCancelRequest,
  CodexWorkerCancelResult,
  CodexWorkerControl,
  CodexWorkerPollResult,
  CodexWorkerProbeAccountResult,
  CodexWorkerStartResult,
} from "../../shared/ts/codex-enrollment-state.ts";
import type { ClaudeCodeWorkerAccountRequest, ClaudeCodeWorkerControl } from "../../shared/ts/claude-code-enrollment-control.ts";
import type { NativeClaudeCodeAccountObservation, NativeClaudeCodeAccountRuntime } from "./native-claude-code-account-runtime.ts";
import type { NativeHostEnrollmentBridge } from "./native-host-enrollment-bridge.ts";

type Bridge = Pick<NativeHostEnrollmentBridge, "begin" | "cancel" | "poll" | "probeAccount">;

interface PendingObservation {
  readonly observation: NativeClaudeCodeAccountObservation;
  readonly generation: number;
  authenticationRef?: string;
}

/** Binds the Claude account owner to the provider-neutral enrollment lifecycle. */
export class NativeClaudeHarnessWorker implements ClaudeCodeWorkerControl {
  readonly #bridge: Bridge;
  readonly #account: Pick<NativeClaudeCodeAccountRuntime, "beginAccountObservation">;
  #pending: PendingObservation | undefined;

  constructor(options: {
    readonly bridge: Bridge;
    readonly account: Pick<NativeClaudeCodeAccountRuntime, "beginAccountObservation">;
  }) {
    this.#bridge = options.bridge;
    this.#account = options.account;
  }

  async begin(request: ClaudeCodeWorkerAccountRequest & { readonly modeRef: "auth.host_login" }): Promise<CodexWorkerStartResult> {
    const observation = this.#account.beginAccountObservation();
    if (observation === undefined) throw new Error("Claude account observation is unavailable");
    const pending: PendingObservation = { observation, generation: request.generation };
    this.#pending = pending;
    try {
      const result = await this.#bridge.begin(request);
      pending.authenticationRef = result.authenticationRef;
      return result;
    } catch (error) {
      this.#withdraw(pending);
      throw error;
    }
  }

  async cancel(request: CodexWorkerCancelRequest): Promise<CodexWorkerCancelResult> {
    const pending = this.#pending;
    try {
      return await this.#bridge.cancel(request);
    } finally {
      if (pending !== undefined && pending.generation === request.generation) this.#withdraw(pending);
    }
  }

  async poll(request: Parameters<CodexWorkerControl["poll"]>[0]): Promise<CodexWorkerPollResult> {
    const pending = this.#pending;
    try {
      const result = await this.#bridge.poll(request);
      if (isFailedOrExpired(result) && pending !== undefined && this.#matches(pending, request)) {
        this.#withdraw(pending);
      }
      return result;
    } catch (error) {
      if (pending !== undefined && this.#matches(pending, request)) this.#withdraw(pending);
      throw error;
    }
  }

  async probeAccount(request: ClaudeCodeWorkerAccountRequest): Promise<CodexWorkerProbeAccountResult> {
    const observation = this.#account.beginAccountObservation();
    if (observation === undefined) throw new Error("Claude account observation is unavailable");
    try {
      const result = await this.#bridge.probeAccount(request);
      await observation.finish(result.accountPresent);
      return result;
    } catch (error) {
      observation.cancel();
      throw error;
    }
  }

  recordActivation(record: { readonly generation: number; readonly authenticationRef: string }): Promise<{ readonly activated: boolean }> {
    const pending = this.#pending;
    if (pending === undefined || pending.generation !== record.generation ||
        pending.authenticationRef !== record.authenticationRef) {
      if (pending !== undefined) this.#withdraw(pending);
      throw new Error("Claude enrollment activation tuple does not match");
    }
    return pending.observation.finish(true).then((result) => ({
      activated: result.state === "observed" && result.executionReady,
    })).finally(() => { if (this.#pending === pending) this.#pending = undefined; });
  }

  invalidate(): void { if (this.#pending !== undefined) this.#withdraw(this.#pending); }

  stop(): void { this.invalidate(); }

  #matches(pending: PendingObservation, request: Parameters<CodexWorkerControl["poll"]>[0]): boolean {
    return pending.generation === request.generation &&
      (pending.authenticationRef === undefined || pending.authenticationRef === request.authenticationRef);
  }

  #withdraw(pending: PendingObservation): void {
    if (this.#pending === pending) this.#pending = undefined;
    pending.observation.cancel();
  }
}

function isFailedOrExpired(result: CodexWorkerPollResult): boolean {
  return result.state === "FAILED" || result.state === "EXPIRED" || result.state === "CANCELLED";
}
