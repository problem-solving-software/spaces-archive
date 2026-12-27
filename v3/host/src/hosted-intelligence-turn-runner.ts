import type { IntelligencePromptResponse, NativeHostIntelligenceBridge } from "./native-host-intelligence-bridge.ts";

export interface HostedIntelligenceTurnInput {
  readonly turnUid: string;
  readonly modelRef: string;
  readonly prompt: string;
}

export interface HostedIntelligenceTurnUsage {
  readonly inputTokens: bigint;
  readonly outputTokens: bigint;
}

export interface HostedIntelligenceTurnLedger {
  started(input: HostedIntelligenceTurnInput): void;
  part(text: string): void;
  completed(usage?: HostedIntelligenceTurnUsage): void;
  failed(reason: "UNAVAILABLE" | "RESOURCE_EXHAUSTED" | "DEADLINE_EXCEEDED" | "INTERNAL" | "interrupted" | "superseded" | "restart" | "accounting_cap_exceeded" | "budget_replanned"): void;
}

export interface HostedIntelligenceTurnRunnerOptions {
  readonly bridge: Pick<NativeHostIntelligenceBridge, "prompt">;
  readonly ledger: HostedIntelligenceTurnLedger;
  readonly deadlineMs?: number;
  readonly setTimeout?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
}

export class HostedIntelligenceTurnRunner {
  readonly #options: HostedIntelligenceTurnRunnerOptions;
  #generation = 0;
  #active: { readonly generation: number; readonly turnUid: string; timer?: unknown } | undefined;

  constructor(options: HostedIntelligenceTurnRunnerOptions) { this.#options = options; }

  async run(input: HostedIntelligenceTurnInput): Promise<void> {
    if (this.#active !== undefined) {
      this.#options.ledger.failed("superseded");
      this.#active = undefined;
    }
    const generation = ++this.#generation;
    this.#active = { generation, turnUid: input.turnUid };
    this.#options.ledger.started(input);
    const schedule = this.#options.setTimeout ?? ((callback, delayMs) => globalThis.setTimeout(callback, delayMs));
    const clear = this.#options.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
    this.#active.timer = schedule(() => {
      if (this.#active?.generation !== generation || this.#active.turnUid !== input.turnUid) return;
      this.#active = undefined;
      this.#generation += 1;
      this.#options.ledger.failed("DEADLINE_EXCEEDED");
    }, this.#options.deadlineMs ?? 120_000);
    let response: IntelligencePromptResponse;
    try { response = await this.#options.bridge.prompt(input); }
    catch { response = { outcome: "INTERNAL" }; }
    if (this.#active?.generation !== generation || this.#active.turnUid !== input.turnUid) return;
    clear(this.#active.timer);
    this.#active = undefined;
    if (response.outcome !== "COMPLETED") {
      this.#options.ledger.failed(response.outcome === "PROVIDER_UNAVAILABLE" ? "UNAVAILABLE" : response.outcome === "RATE_LIMITED" ? "RESOURCE_EXHAUSTED" : response.outcome);
      return;
    }
    this.#options.ledger.part(response.text!);
    this.#options.ledger.completed(response.inputTokens === undefined ? undefined : { inputTokens: response.inputTokens, outputTokens: response.outputTokens! });
  }

  interrupt(): void { this.#stop("interrupted"); }
  supersede(): void { this.#stop("superseded"); }
  restart(): void { this.#stop("restart"); }
  cancelForAccounting(reason: "accounting_cap_exceeded" | "budget_replanned"): void {
    this.#stop(reason);
  }

  #stop(reason: "interrupted" | "superseded" | "restart" | "accounting_cap_exceeded" | "budget_replanned"): void {
    if (this.#active === undefined) return;
    const clear = this.#options.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
    clear(this.#active.timer);
    this.#active = undefined;
    this.#generation += 1;
    this.#options.ledger.failed(reason);
  }
}
