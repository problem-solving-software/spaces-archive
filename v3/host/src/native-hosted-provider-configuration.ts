import { readNativeHostedCodexIdentity } from "./native-hosted-codex-identity.ts";
import { ensureNativeHostedIntelligenceIdentity } from "./native-hosted-intelligence-identity.ts";
import {
  ensureNativeHostedCodexWorkspace,
  tryCreateNativeHostedCodexActivation,
} from "./native-hosted-codex-activation.ts";
import { revalidateNativeHostedCodexActivation } from "./native-hosted-codex-revalidation.ts";
import { NativeHarnessReadinessSourceOwner } from "./native-harness-readiness-source.ts";
import type { NativeHostBridgeClient } from "./native-host-bridge-client.ts";
import type { DurableHostSecurityStore } from "./durable-host-security-store.ts";
import type { NativeConversationRuntimeOptions } from "./native-conversation-runtime.ts";
import { tryCreateNativeHostedClaudeCodeActivation, revalidateNativeHostedClaudeCodeActivation } from "./native-hosted-claude-code-activation.ts";
import { readNativeHostedClaudeCodeIdentity } from "./native-hosted-claude-code-identity.ts";
import { ensureNativeHostedClaudeCodeWorkspace } from "./native-hosted-workspace.ts";
import { DurableHostAccountSourcePreference } from "./durable-host-account-source-preference.ts";

type HostedProviderConfiguration = Pick<NativeConversationRuntimeOptions,
  "hostedCodex" | "hostedClaudeCode" | "harnessEnrollment" | "hostedIntelligence">;

/** Installation composition; account readiness remains owned by each provider lifecycle. */
export function createNativeHostedProviderConfiguration(options: {
  readonly bridge: Pick<NativeHostBridgeClient,
    "codexPreflight" | "claudeCodePreflight" | "lifetimeEpoch" | "codexProfileBootstrap" | "observeClose">;
  readonly security: DurableHostSecurityStore;
  readonly runtimeDirectory: string;
  readonly stage: (value: string) => void;
}): HostedProviderConfiguration {
  const { bridge, security, runtimeDirectory } = options;
  options.stage("codex-activation");
  const hostedCodexActivation = tryCreateNativeHostedCodexActivation({
    bridge,
    security,
  });
  options.stage("workspace-prepare");
  const hostedCodexWorkspace = hostedCodexActivation === undefined
    ? undefined
    : ensureNativeHostedCodexWorkspace(runtimeDirectory);
  options.stage("hosted-identity-read");
  const hostedCodexIdentity = hostedCodexActivation?.identity ??
    readNativeHostedCodexIdentity(security);
  const hostedIntelligenceIdentity = ensureNativeHostedIntelligenceIdentity(security);
  const codexAccountSource = new DurableHostAccountSourcePreference(security, "openai");
  const harnessReadiness = new NativeHarnessReadinessSourceOwner({
    providerStateRef: codexAccountSource.read(),
    hostRuntimeEpoch: 1,
    nativeBridgeEpoch: bridge.lifetimeEpoch,
    profileInvalidationEpoch: Math.max(1, bridge.codexProfileBootstrap.state),
    sealSha256: hostedCodexActivation?.installedCodexSealSha256 ?? new Uint8Array(32),
  }, codexAccountSource);
  bridge.observeClose((epoch) => harnessReadiness.update({
    ...harnessReadiness.currentKey(),
    nativeBridgeEpoch: epoch,
  }));
  options.stage("claude-activation");
  const claude = tryCreateNativeHostedClaudeCodeActivation({ bridge, security });
  const claudeIdentity = claude?.identity ?? readNativeHostedClaudeCodeIdentity(security);
  const claudeAccountSource = new DurableHostAccountSourcePreference(security, "anthropic");
  const claudeWorkspace = claude === undefined ? undefined
    : ensureNativeHostedClaudeCodeWorkspace(runtimeDirectory);
  const claudeReadiness = new NativeHarnessReadinessSourceOwner({
    providerStateRef: claudeAccountSource.read(),
    hostRuntimeEpoch: 1, nativeBridgeEpoch: bridge.lifetimeEpoch, profileInvalidationEpoch: 1,
    sealSha256: claude?.installedClaudeCodeSealSha256 ?? new Uint8Array(32),
  }, claudeAccountSource);
  bridge.observeClose((epoch) => claudeReadiness.update({
    ...claudeReadiness.currentKey(), nativeBridgeEpoch: epoch,
  }));
  return {
    ...(hostedCodexIdentity === undefined
      ? {}
      : {
        hostedCodex: hostedCodexActivation === undefined
          ? { identity: hostedCodexIdentity }
          : {
            identity: hostedCodexIdentity,
            activation: hostedCodexActivation,
            workspacePath: hostedCodexWorkspace!,
          },
      }),
    ...(hostedCodexActivation === undefined ? {} : {
      harnessEnrollment: {
        readinessSource: harnessReadiness,
        hostRuntimeEpoch: 1,
        nativeBridgeEpoch: bridge.lifetimeEpoch,
        profileInvalidationEpoch: Math.max(1, bridge.codexProfileBootstrap.state),
        revalidateActivation: () => revalidateNativeHostedCodexActivation({
          bridge,
          admitted: hostedCodexActivation,
        }),
      },
    }),
    hostedIntelligence: {
      agentUid: hostedIntelligenceIdentity.agentUid,
      modelRef: "apple.default",
      participant: hostedIntelligenceIdentity.participant,
    },
    ...(claudeIdentity === undefined ? {} : {
      hostedClaudeCode: claude === undefined ? { identity: claudeIdentity } : {
        identity: claudeIdentity,
        workspacePath: claudeWorkspace!,
        modelRef: claude.modelRef,
        installedClaudeCodeSeal: claude.installedClaudeCodeSeal,
        account: {
          readinessSource: claudeReadiness,
          revalidateActivation: () => revalidateNativeHostedClaudeCodeActivation({ bridge, admitted: claude }),
        },
        // Replaced by the live account owner when the conversation runtime composes it.
        executionReady: () => false,
      },
    }),
  };
}
