import { expect, test } from "bun:test";
import {
  PROVIDER_NETWORK_DESTINATIONS,
  ProviderNetworkDestinationError, providerNetworkDestinationRef,
} from "./provider-network-destinations.ts";

test("provider destination registry is closed and frozen", () => {
  expect(PROVIDER_NETWORK_DESTINATIONS).toEqual({
    "openai.codex-app-server": "openai.codex-app-server/provider",
    "anthropic.claude-code": "anthropic.claude-code/provider",
    "xai.grok-chat": "xai.grok-chat/provider",
  });
  expect(Object.isFrozen(PROVIDER_NETWORK_DESTINATIONS)).toBe(true);
  expect(() => providerNetworkDestinationRef("unknown.harness")).toThrow(ProviderNetworkDestinationError);
});

test("the fixture harness has no provider destination", () => {
  expect(() => providerNetworkDestinationRef("opencode.acp")).toThrow(ProviderNetworkDestinationError);
});
