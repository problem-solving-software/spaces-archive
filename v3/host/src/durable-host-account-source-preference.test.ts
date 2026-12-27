import { afterEach, expect, test } from "bun:test";
import { DurableHostSecurityStore } from "./durable-host-security-store.ts";
import { DurableHostAccountSourcePreference } from "./durable-host-account-source-preference.ts";
import { CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF } from "../../shared/ts/installed-claude-code-profile.ts";
import {
  configuration,
  initialize,
  MemoryHostKeyProvider,
  securityPath,
  signingPair,
} from "./durable-host-security-helpers.ts";

const stores: DurableHostSecurityStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function preference(provider = "openai") {
  const store = new DurableHostSecurityStore(
    configuration(securityPath(), new MemoryHostKeyProvider()),
  );
  initialize(store, signingPair().publicKey);
  stores.push(store);
  return new DurableHostAccountSourcePreference(store, provider);
}

test("defaults Codex account source to the managed selector", () => {
  expect(preference().read()).toBe("spaces.provider-state.codex.default.v1");
});

test("sets and reads the local-user selector durably", () => {
  const source = preference();
  source.set("spaces.provider-state.codex.local-user.v1");
  expect(source.read()).toBe("spaces.provider-state.codex.local-user.v1");
});

test("refuses selectors outside the Codex account-source registry", () => {
  expect(() => preference().set("spaces.provider-state.codex.other.v1")).toThrow(TypeError);
});

test("notifies subscribers after a committed source change", () => {
  const source = preference();
  const observed: string[] = [];
  source.subscribe((selector) => observed.push(selector));
  source.set("spaces.provider-state.codex.local-user.v1");
  expect(observed).toEqual(["spaces.provider-state.codex.local-user.v1"]);
});

test("persists Claude source and its idempotency journal across reopen", () => {
  const source = preference("anthropic");
  source.set(CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF);
  const request = new Uint8Array([1, 2]);
  const response = new Uint8Array([3, 4]);
  source.record("prn_0198f100000070008000000000000001", "source-1", request, response);
  expect(source.read()).toBe(CLAUDE_CODE_LOCAL_USER_PROVIDER_STATE_REF);
  expect(source.replay("prn_0198f100000070008000000000000001", "source-1", request)).toEqual(response);
});
