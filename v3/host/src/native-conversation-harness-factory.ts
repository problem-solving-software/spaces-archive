import { DurableHarnessEnrollmentStore } from "./durable-harness-enrollment-store.ts";
import { HarnessEnrollmentRecoveryOwner } from "./harness-enrollment-recovery-owner.ts";
import { HarnessProviderService } from "./harness-provider-service.ts";
import { NativeHostEnrollmentBridge, type NativeHostEnrollmentTransport } from "./native-host-enrollment-bridge.ts";
import { createNativeClaudeCodeAccountComposition, type NativeClaudeCodeAccountConfiguration } from "./native-claude-code-account-composition.ts";
import { NativeClaudeHarnessEnrollmentRuntime } from "./native-claude-harness-enrollment.ts";
import { nativeClaudeProfileLayout } from "./native-claude-profile-layout.ts";
import { CODEX_HARNESS_REF } from "../../shared/ts/codex-enrollment-state.ts";
import { CLAUDE_CODE_HARNESS_REF } from "../../shared/ts/claude-code-command.ts";
import type { HarnessHostService } from "./harness-router-delegate.ts";
import { createNativeHarnessEnrollmentRuntime } from "./native-harness-enrollment-composition.ts";
import type { NativeHarnessAuthorizationAdapter } from "./native-harness-authorization.ts";
import type { NativeHarnessReadinessSource } from "./native-harness-readiness.ts";
import type { NativeHostedCodexActivation } from "./native-hosted-codex-activation.ts";
import type { NativeWorkerBridge } from "./native-host-worker-relay.ts";

export interface NativeHarnessEnrollmentBundle {
  readonly readinessSource: NativeHarnessReadinessSource;
  readonly revalidateActivation: () => boolean | Promise<boolean>;
  readonly hostRuntimeEpoch: number;
  readonly nativeBridgeEpoch: number;
  readonly profileInvalidationEpoch: number;
}

export function requireNativeHarnessEnrollmentBundle(
  activation: NativeHostedCodexActivation | undefined,
  bundle: NativeHarnessEnrollmentBundle | undefined,
  bridge: NativeWorkerBridge,
): void {
  const productionBridge = bridge as NativeWorkerBridge & { requestAsync?: unknown };
  if (activation !== undefined && bundle === undefined && typeof productionBridge.requestAsync === "function") {
    throw new TypeError("admitted native Codex activation requires a complete harness enrollment bundle");
  }
}

export function createNativeConversationHarness(options: {
  readonly bridge: NativeWorkerBridge;
  readonly ledgerPath: string;
  readonly hostUid: string;
  readonly ownerPrincipalUid: string;
  readonly sealSha256: Uint8Array;
  readonly installationTrusted: boolean;
  readonly targetAgentUids?: ReadonlyMap<string, readonly string[]>;
  readonly codexProfileBootstrap?: { readonly state: number; readonly reason: number };
  readonly claude?: {
    readonly account: NativeClaudeCodeAccountConfiguration;
    readonly observation?: { readonly state: number; readonly reason: number };
  };
  readonly authorization: NativeHarnessAuthorizationAdapter;
  readonly hostRuntimeEpoch?: number;
  readonly nativeBridgeEpoch?: number;
  readonly profileInvalidationEpoch?: number;
  readonly readinessSource?: NativeHarnessReadinessSource;
  readonly revalidateActivation?: () => boolean | Promise<boolean>;
}) {
  const transport = options.bridge as NativeWorkerBridge & Partial<NativeHostEnrollmentTransport>;
  if (typeof transport.requestAsync !== "function" || typeof transport.controlRequest !== "function") return undefined;
  if (options.claude === undefined && (options.readinessSource === undefined || options.revalidateActivation === undefined)) return undefined;
  const store = new DurableHarnessEnrollmentStore(options.ledgerPath);
  const worker = new NativeHostEnrollmentBridge(transport as NativeHostEnrollmentTransport);
  const recoveryOwner = new HarnessEnrollmentRecoveryOwner({ store, worker, now: () => Date.now() });
  let codex: ReturnType<typeof createNativeHarnessEnrollmentRuntime>;
  let claudeAccount: ReturnType<typeof createNativeClaudeCodeAccountComposition>;
  let claude: NativeClaudeHarnessEnrollmentRuntime | undefined;
  try {
    codex = createNativeHarnessEnrollmentRuntime({
      bridge: options.bridge,
      ledgerPath: options.ledgerPath,
      store, recoveryOwner,
      hostUid: options.hostUid,
      ownerPrincipalUid: options.ownerPrincipalUid,
      sealSha256: options.sealSha256,
      installationTrusted: options.installationTrusted,
      ...(options.codexProfileBootstrap === undefined ? {} : { codexProfileBootstrap: options.codexProfileBootstrap }),
      authorization: options.authorization,
      ...(options.hostRuntimeEpoch === undefined ? {} : { hostRuntimeEpoch: options.hostRuntimeEpoch }),
      ...(options.nativeBridgeEpoch === undefined ? {} : { nativeBridgeEpoch: options.nativeBridgeEpoch }),
      ...(options.profileInvalidationEpoch === undefined ? {} : { profileInvalidationEpoch: options.profileInvalidationEpoch }),
      ...(options.readinessSource === undefined ? {} : { readinessSource: options.readinessSource }),
      ...(options.revalidateActivation === undefined ? {} : { revalidateActivation: options.revalidateActivation }),
    });
    claudeAccount = createNativeClaudeCodeAccountComposition({
      bridge: options.bridge, ledgerPath: options.ledgerPath, store,
      configuration: options.claude?.account,
    });
    if (options.claude !== undefined) {
      if (claudeAccount === undefined) throw new TypeError("Claude enrollment requires complete native account custody");
      claude = new NativeClaudeHarnessEnrollmentRuntime({
        store, recoveryOwner, bridge: worker,
        hostUid: options.hostUid, ownerPrincipalUid: options.ownerPrincipalUid,
        sealSha256: options.claude.account.readinessSource.currentKey().sealSha256,
        installationTrusted: true,
        claudeProfileObservation: options.claude.observation,
        account: claudeAccount.runtime, readinessSource: options.claude.account.readinessSource,
        authorization: options.authorization, probeOnStart: false,
      });
    }
  } catch (error) {
    codex?.stop(); claude?.stop(); claudeAccount?.close(); store.close();
    throw error;
  }
  const providers = new Map<string, HarnessHostService>();
  if (codex !== undefined) providers.set(CODEX_HARNESS_REF, codex.service);
  if (claude !== undefined) providers.set(CLAUDE_CODE_HARNESS_REF, claude.service);
  const service = new HarnessProviderService(providers, new Map([...(options.targetAgentUids ?? [])].filter(([ref]) => providers.has(ref))));
  let stopped = false;
  let started = false;
  let closing: Promise<void> | undefined;
  let starting: Promise<void> | undefined;
  return {
    service, claudeAccount,
    get executionReady() { return started && !stopped && codex?.executionReady === true; },
    get claudeExecutionReady() { return started && !stopped && claude?.executionReady === true; },
    get offerProfileHarness() { return started && !stopped && service.isRecovered(); },
    observeExecutionReady(listener: () => void) { return codex?.observeExecutionReady(listener) ?? (() => {}); },
    start(): Promise<void> {
      if (stopped) return Promise.reject(new Error("native harness composition is stopped"));
      if (starting !== undefined) return starting;
      starting = (async () => {
        await recoveryOwner.recover();
        if (stopped) return;
        await codex?.start();
        if (stopped) return;
        await claude?.start();
        if (!stopped) started = true;
      })();
      return starting;
    },
    async refreshClaudeAccount() {
      if (started && !stopped && nativeClaudeProfileLayout(options.claude?.observation).state === "ready") {
        await claudeAccount?.runtime.refresh();
      }
    },
    stop() {
      if (stopped) return;
      stopped = true; started = false;
      service.stopAccepting();
      codex?.stop(); claude?.stop(); claudeAccount?.runtime.stop();
    },
    closeStore(): Promise<void> {
      if (closing !== undefined) return closing;
      service.stopAccepting();
      closing = (async () => {
        await starting?.catch(() => {});
        await service.whenIdle();
        await codex?.service.whenIdle();
        await claude?.service.whenIdle();
        await claudeAccount?.runtime.whenIdle();
        claudeAccount?.close();
        store.close();
      })();
      return closing;
    },
  };
}
