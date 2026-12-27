import type { DurableHostSecurityStore } from "./durable-host-security-store.ts";
import type { HostedAgentIdentity } from "./durable-host-security-types.ts";

/** Creates or recovers the sole internal Codex identity. */
export function ensureNativeHostedCodexIdentity(
  security: DurableHostSecurityStore,
): HostedAgentIdentity {
  return security.ensureInternalHostedAgent();
}

/** Reads an already admitted identity without creating one. */
export function readNativeHostedCodexIdentity(
  security: DurableHostSecurityStore,
): HostedAgentIdentity | undefined {
  return security.internalHostedAgent();
}
