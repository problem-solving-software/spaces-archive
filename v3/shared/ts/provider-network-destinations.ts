import { CODEX_PROVIDER_NETWORK_DESTINATION_REF } from "./installed-codex-profile.ts";

export const PROVIDER_NETWORK_DESTINATIONS = Object.freeze({
  "openai.codex-app-server": CODEX_PROVIDER_NETWORK_DESTINATION_REF,
  "anthropic.claude-code": "anthropic.claude-code/provider",
  "xai.grok-chat": "xai.grok-chat/provider",
} as const);

export type ProviderNetworkHarnessRef = keyof typeof PROVIDER_NETWORK_DESTINATIONS;

export class ProviderNetworkDestinationError extends Error {
  constructor(readonly harnessRef: string) {
    super("PROVIDER_NETWORK_DESTINATION_UNKNOWN");
    this.name = "ProviderNetworkDestinationError";
  }
}

export function providerNetworkDestinationRef(harnessRef: string): string {
  const destination = (PROVIDER_NETWORK_DESTINATIONS as Record<string, string>)[harnessRef];
  if (destination === undefined) throw new ProviderNetworkDestinationError(harnessRef);
  return destination;
}

export { CODEX_PROVIDER_NETWORK_DESTINATION_REF };
export const CLAUDE_CODE_PROVIDER_NETWORK_DESTINATION_REF =
  PROVIDER_NETWORK_DESTINATIONS["anthropic.claude-code"];
export const GROK_CHAT_PROVIDER_NETWORK_DESTINATION_REF =
  PROVIDER_NETWORK_DESTINATIONS["xai.grok-chat"];
