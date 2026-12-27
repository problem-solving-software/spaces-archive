import type { DurableHostSecurityStore } from "./durable-host-security-store.ts";
import type { HostedAgentIdentity } from "./durable-host-security-types.ts";
import { INTERNAL_CLAUDE_CODE_RUNTIME_BINDING_REF } from "./durable-host-security-types.ts";

export function ensureNativeHostedClaudeCodeIdentity(
  security: DurableHostSecurityStore,
): HostedAgentIdentity {
  return security.ensureInternalHostedAgent(INTERNAL_CLAUDE_CODE_RUNTIME_BINDING_REF);
}

export function readNativeHostedClaudeCodeIdentity(
  security: DurableHostSecurityStore,
): HostedAgentIdentity | undefined {
  return security.internalHostedAgent(INTERNAL_CLAUDE_CODE_RUNTIME_BINDING_REF);
}
