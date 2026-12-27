import { expect, test } from "bun:test";
import { ensureNativeHostedClaudeCodeIdentity, readNativeHostedClaudeCodeIdentity } from "./native-hosted-claude-code-identity.ts";
import { INTERNAL_CLAUDE_CODE_RUNTIME_BINDING_REF, INTERNAL_CODEX_RUNTIME_BINDING_REF, INTERNAL_INTELLIGENCE_RUNTIME_BINDING_REF } from "./durable-host-security-types.ts";
import { DurableHostSecurityStore } from "./durable-host-security-store.ts";
import type { DurableHostSecurityConfiguration, HostSigningKeyProvider } from "./durable-host-security-types.ts";
import { create } from "@bufbuild/protobuf";
import { PublicSigningKeySchema, SigningAlgorithm } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { transportTestUid } from "./transport-test-fixture.ts";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-claude-identity-"));
  const path = join(directory, "security.sqlite3");
  let counter = 1;
  const publicKey = create(PublicSigningKeySchema, { algorithm: SigningAlgorithm.ED25519, publicKey: new Uint8Array(32).fill(0x44) });
  const keyProvider: HostSigningKeyProvider = {
    reserveHandle: () => "host-key", createAt: () => ({ handle: "host-key", publicKey, protection: "test-only-memory" }),
    publicKey: () => publicKey, sign: () => new Uint8Array(64), destroy: () => {},
  };
  const configuration = (databasePath: string): DurableHostSecurityConfiguration => ({
    path: databasePath, keyProvider, assertExclusiveHostOwnership: () => {},
    uid: (prefix) => transportTestUid(prefix, 9_000 + counter++), verifyBootstrapEvidence: () => true,
    authorizeTrustMutation: () => false, preferredHostSigningAlgorithms: [SigningAlgorithm.ED25519],
    clock: () => new Date("2026-08-23T12:00:00.000Z"),
  });
  const store = new DurableHostSecurityStore(configuration(path));
  store.initialize({ principalDisplayName: "Owner", participantDisplayName: "Owner", authenticationKey: publicKey,
    evidence: { case: "local-user-approval", approvalReference: "test" } });
  return { store, path, configuration, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

test("retains distinct Claude, Codex, and Apple hosted identities across reopen", () => {
  const values = fixture();
  const claude = ensureNativeHostedClaudeCodeIdentity(values.store);
  const codex = values.store.ensureInternalHostedAgent(INTERNAL_CODEX_RUNTIME_BINDING_REF);
  const intelligence = values.store.ensureInternalHostedAgent(INTERNAL_INTELLIGENCE_RUNTIME_BINDING_REF);
  expect(claude.runtimeBindingRef).toBe(INTERNAL_CLAUDE_CODE_RUNTIME_BINDING_REF);
  expect(claude.participant.displayName).toBe("Claude Code");
  expect(new Set([claude.agentUid, codex.agentUid, intelligence.agentUid]).size).toBe(3);
  values.store.close();
  const reopened = new DurableHostSecurityStore(values.configuration(values.path));
  expect(readNativeHostedClaudeCodeIdentity(reopened)).toEqual(claude);
  expect(reopened.internalHostedAgents()).toHaveLength(3);
  reopened.close();
  values.cleanup();
});

test("unknown hosted-agent binding is rejected", () => {
  const values = fixture();
  expect(() => values.store.ensureInternalHostedAgent("spaces.native-hosted-unknown/1" as never))
    .toThrow();
  values.store.close(); values.cleanup();
});
