import type { DurableHostSecurityStore } from "./durable-host-security-store.ts";
import type { HostedAgentIdentity } from "./durable-host-security-types.ts";
import { INTERNAL_INTELLIGENCE_RUNTIME_BINDING_REF } from "./durable-host-security-types.ts";

export function ensureNativeHostedIntelligenceIdentity(
  security: DurableHostSecurityStore,
): HostedAgentIdentity {
  return security.ensureInternalHostedAgent(INTERNAL_INTELLIGENCE_RUNTIME_BINDING_REF);
}

export function readNativeHostedIntelligenceIdentity(
  security: DurableHostSecurityStore,
): HostedAgentIdentity | undefined {
  return security.internalHostedAgent(INTERNAL_INTELLIGENCE_RUNTIME_BINDING_REF);
}
