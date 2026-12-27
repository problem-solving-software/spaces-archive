import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  AgentProviderSessionPersistence,
  NOW,
  lease,
  materializedContext,
  open,
  prepare,
  session,
} from "./durable-execution-lease-test-helpers.ts";
import {
  encodeInstalledCodexSeal,
  installedCodexSealSha256,
} from "../../shared/ts/installed-codex-seal.ts";
import {
  CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/installed-claude-code-profile.ts";
import { encodeInstalledClaudeCodeSeal } from "../../shared/ts/installed-claude-code-seal.ts";
import {
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/codex-provider-profile.ts";
import type { InstalledProviderSeal } from "../../shared/ts/installed-provider-seal.ts";
import { INSTALLED_CODEX_SEAL } from "./durable-execution-lease-cancellation-interruption-helpers.ts";

const seal = encodeInstalledCodexSeal(INSTALLED_CODEX_SEAL);
const digest = installedCodexSealSha256(seal);
const claudeSeal = encodeInstalledClaudeCodeSeal({
  ...INSTALLED_CODEX_SEAL,
  cdHash: new Uint8Array(20).fill(0x7e),
});
const claudeDigest = createHash("sha256").update(claudeSeal).digest();

function issuedSession(harnessRef: string, providerRef: string, providerStateRef: string) {
  const value = session(AgentProviderSessionPersistence.PERSISTENT);
  value.harnessRef = harnessRef;
  value.providerRef = providerRef;
  value.providerStateRef = providerStateRef;
  return value;
}

function allocate(value: ReturnType<typeof issuedSession>, admitted: InstalledProviderSeal | undefined) {
  const repository = open();
  prepare(repository);
  const token = lease();
  repository.issueAgentTurnExecutionLease(token, value, materializedContext());
  const generation = repository.allocateExecutionLeaseWorkerGeneration(token.executionLeaseUid, NOW, admitted);
  const retained = repository.findExecutionLeaseWorkerGenerationSeal(token.executionLeaseUid);
  repository.close();
  return { generation, retained };
}

test("ledger accepts the Codex tuple with the typed Codex seal", () => {
  const result = allocate(issuedSession("openai.codex-app-server", "openai", CODEX_PERSISTENT_PROVIDER_STATE_REF), {
    provider: "openai.codex-app-server", seal, sha256: digest,
  });
  expect(result).toEqual({ generation: 1n, retained: { workerGeneration: 1n, seal, sealSha256: digest } });
});

test("ledger rejects the Codex tuple with the typed Claude seal", () => {
  expect(() => allocate(issuedSession("openai.codex-app-server", "openai", CODEX_PERSISTENT_PROVIDER_STATE_REF), {
    provider: "anthropic.claude-code", seal, sha256: digest,
  })).toThrow("provider seal binding is invalid");
});

test("ledger accepts the Claude tuple with the typed Claude seal as a fixture", () => {
  const result = allocate(issuedSession("anthropic.claude-code", "anthropic", CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF), {
    provider: "anthropic.claude-code", seal: claudeSeal, sha256: claudeDigest,
  });
  expect(result).toEqual({ generation: 1n, retained: { workerGeneration: 1n, provider: "anthropic.claude-code", seal: claudeSeal, sealSha256: claudeDigest } });
});

test("ledger rejects a matching provider with a mismatched seal digest", () => {
  const mismatchedDigest = Uint8Array.from(claudeDigest);
  mismatchedDigest[0] = (mismatchedDigest[0] ?? 0) ^ 1;
  expect(() => allocate(issuedSession("anthropic.claude-code", "anthropic", CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF), {
    provider: "anthropic.claude-code", seal: claudeSeal, sha256: mismatchedDigest,
  })).toThrow("persistent Claude Code Worker generation seal is invalid");
});

test("ledger rejects the Claude tuple with the typed Codex seal", () => {
  expect(() => allocate(issuedSession("anthropic.claude-code", "anthropic", CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF), {
    provider: "openai.codex-app-server", seal, sha256: digest,
  })).toThrow("provider seal binding is invalid");
});

test("ledger rejects an ordinary generation with any typed seal", () => {
  expect(() => allocate(session(), { provider: "openai.codex-app-server", seal, sha256: digest }))
    .toThrow("ordinary Worker generation cannot carry an installed provider seal");
});

test("ledger rejects a persistent tuple without a seal", () => {
  expect(() => allocate(issuedSession("anthropic.claude-code", "anthropic", CLAUDE_CODE_PERSISTENT_PROVIDER_STATE_REF), undefined))
    .toThrow("persistent Claude Code Worker generation requires an admitted seal");
});
