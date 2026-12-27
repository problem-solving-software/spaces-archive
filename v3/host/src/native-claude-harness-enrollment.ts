import { claudeCodeModelCatalogue } from "../../shared/ts/provider-model-catalogue.ts";
import type { CodexProfileLayout } from "../../shared/ts/codex-enrollment-state.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import { HarnessServiceRuntime } from "./harness-service-runtime.ts";
import type { HarnessEnrollmentRecoveryOwner } from "./harness-enrollment-recovery-owner.ts";
import type { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import type { NativeHarnessAuthorizationAdapter } from "./native-harness-authorization.ts";
import { nativeHarnessServiceAuthorization } from "./native-harness-service-authorization.ts";
import type { NativeHarnessReadinessSource } from "./native-harness-readiness.ts";
import { nativeClaudeProfileLayout } from "./native-claude-profile-layout.ts";
import type { NativeHostEnrollmentBridge } from "./native-host-enrollment-bridge.ts";
import { NativeClaudeHarnessWorker } from "./native-claude-harness-worker.ts";
import type { NativeClaudeCodeAccountRuntime } from "./native-claude-code-account-runtime.ts";

export interface NativeClaudeHarnessEnrollmentRuntimeOptions {
  readonly store: DurableHarnessEnrollmentStore;
  readonly recoveryOwner: HarnessEnrollmentRecoveryOwner;
  readonly bridge: NativeHostEnrollmentBridge;
  readonly hostUid: string;
  readonly ownerPrincipalUid: string;
  readonly sealSha256: Uint8Array;
  readonly installationTrusted: boolean;
  readonly claudeProfileObservation: { readonly state: number; readonly reason: number } | undefined;
  readonly account: NativeClaudeCodeAccountRuntime;
  readonly readinessSource: NativeHarnessReadinessSource;
  readonly authorization?: NativeHarnessAuthorizationAdapter;
  readonly now?: () => number;
  readonly probeOnStart?: boolean;
}

/** Claude enrollment owner using caller-owned store, recovery, and account readiness. */
export class NativeClaudeHarnessEnrollmentRuntime {
  readonly service: HarnessServiceRuntime;
  readonly worker: NativeClaudeHarnessWorker;
  readonly #account: NativeClaudeCodeAccountRuntime;
  readonly #layout: CodexProfileLayout;
  readonly #installationTrusted: boolean;
  readonly #unsubscribeCutoffs: (() => void) | undefined;
  readonly #unsubscribeReadiness: () => void;
  #started = false;
  #stopped = false;
  readonly #probeOnStart: boolean;

  constructor(options: NativeClaudeHarnessEnrollmentRuntimeOptions) {
    this.#probeOnStart = options.probeOnStart ?? true;
    this.#account = options.account;
    this.worker = new NativeClaudeHarnessWorker({ bridge: options.bridge, account: options.account });
    const layout = nativeClaudeProfileLayout(options.claudeProfileObservation);
    this.#layout = layout;
    this.#installationTrusted = options.installationTrusted;
    const now = options.now ?? (() => Date.now());
    const serviceOptions = {
      store: options.store,
      recoveryOwner: options.recoveryOwner,
      worker: this.worker,
      harnessRef: CLAUDE_CODE_HARNESS_REF as typeof CLAUDE_CODE_HARNESS_REF,
      sealSha256: Uint8Array.from(options.sealSha256),
      layout,
      installationTrusted: options.installationTrusted,
      now,
      modelCatalogue: claudeCodeModelCatalogue,
      accountPresent: () => options.account.accountPresent,
      readyForExecution: () => options.installationTrusted && options.account.executionReady,
      ...nativeHarnessServiceAuthorization({
        hostUid: options.hostUid,
        ownerPrincipalUid: options.ownerPrincipalUid,
        bridge: options.bridge,
        ...(options.authorization === undefined ? {} : { authorization: options.authorization }),
        invalidateExecutionAuthorization: () => options.account.invalidate(),
      }),
      recordActivation: (record: { readonly generation: number; readonly authenticationRef: string }) =>
        this.worker.recordActivation(record),
    };
    this.service = new HarnessServiceRuntime(serviceOptions);
    this.#unsubscribeCutoffs = options.authorization?.subscribeCutoffs?.((grantUid) => {
      options.account.invalidate();
      this.service.adoptGoverningGrantCutoff(grantUid);
      void this.service.cutoffGoverningGrant(grantUid);
    });
    this.#unsubscribeReadiness = options.readinessSource.subscribe(() => {
      this.service.invalidateProbeTruth();
    });
  }

  get offerProfileHarness(): boolean { return this.#started && this.service.isRecovered(); }
  get executionReady(): boolean {
    const layoutPermitsExecution = this.#layout.state === "ready" || this.#layout.state === "absent";
    return this.#started && this.#installationTrusted && layoutPermitsExecution &&
      this.service.isRecovered() && this.#account.executionReady;
  }

  observeExecutionReady(listener: () => void): () => void {
    return this.#account.observeExecutionReady(() => { if (this.executionReady) listener(); });
  }

  async start(): Promise<void> {
    if (this.#stopped) throw new Error("Claude harness enrollment runtime is stopped");
    if (this.#started) return;
    await this.service.recover();
    if (this.#stopped) return;
    this.#started = true;
    if (this.#probeOnStart && this.#layout.state === "ready") await this.#account.refresh();
  }

  stop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#started = false;
    this.worker.invalidate();
    this.#account.invalidate();
    this.#unsubscribeCutoffs?.();
    this.#unsubscribeReadiness();
  }

}
