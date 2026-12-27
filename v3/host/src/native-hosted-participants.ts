import type { HostedAgentIdentity } from "./durable-host-security-types.ts";
import type { NativeHostedCodexActivation } from "./native-hosted-codex-activation.ts";

export function assembleNativeHostedParticipants(
  hostedCodex: { readonly identity: HostedAgentIdentity } | undefined,
  hostedIntelligence: { readonly participant: HostedAgentIdentity["participant"] } | undefined,
): readonly HostedAgentIdentity["participant"][] {
  return [
    ...(hostedCodex === undefined ? [] : [hostedCodex.identity.participant]),
    ...(hostedIntelligence === undefined ? [] : [hostedIntelligence.participant]),
  ];
}

export function requireHostedCodexConfiguration<T extends {
  readonly identity: HostedAgentIdentity;
  readonly activation?: NativeHostedCodexActivation;
  readonly workspacePath?: string;
}>(configuration: T | undefined): T | undefined {
  if (configuration === undefined) return undefined;
  const { identity, activation, workspacePath } = configuration;
  if (activation === undefined) {
    if (workspacePath !== undefined) throw new TypeError("native Codex workspace requires an admitted activation");
    return configuration;
  }
  if (activation.agentUid !== identity.agentUid || activation.principalUid !== identity.principalUid || activation.participantUid !== identity.participantUid || activation.runtimeBindingRef !== identity.runtimeBindingRef) {
    throw new TypeError("native Codex activation does not match the durable identity");
  }
  if (workspacePath === undefined || workspacePath.length === 0) throw new TypeError("native Codex activation requires a protected workspace");
  return configuration;
}
