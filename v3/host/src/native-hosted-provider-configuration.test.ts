import { create } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PublicSigningKeySchema, SigningAlgorithm } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { CLAUDE_CODE_EXECUTABLE_PATH, CLAUDE_CODE_VERSION } from "../../shared/ts/installed-claude-code-profile.ts";
import {
  CODEX_APP_SERVER_SUPPORTED_SCHEMA,
  INSTALLED_CODEX_EXECUTABLE_PATH,
  INSTALLED_CODEX_SIGNING_IDENTIFIER,
  INSTALLED_CODEX_TEAM_IDENTIFIER,
} from "../../shared/ts/installed-codex-profile.ts";
import type { NativeHostCodexPreflightEvidence } from "./native-host-bridge-protocol.ts";
import type { NativeHostClaudeCodePreflightEvidence } from "./native-host-bridge-claude-code-preflight-protocol.ts";
import { NativeHostCodexProfileState, NativeHostCodexProfileReason } from "./native-host-bridge-protocol.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import { DurableHostSecurityStore } from "./durable-host-security-store.ts";
import type { DurableHostSecurityConfiguration, HostSigningKeyProvider } from "./durable-host-security-types.ts";
import { createNativeHostedProviderConfiguration } from "./native-hosted-provider-configuration.ts";
import { DurableHostAccountSourcePreference } from "./durable-host-account-source-preference.ts";
import { transportTestUid } from "./transport-test-fixture.ts";

function validClaudeEvidence(): NativeHostClaudeCodePreflightEvidence {
  return {
    canonicalExecutablePath: CLAUDE_CODE_EXECUTABLE_PATH,
    signingIdentifier: "com.anthropic.claude-code", teamIdentifier: "TEAM000001",
    hardenedRuntime: true, version: `${CLAUDE_CODE_VERSION} (Claude Code)`, cdHash: new Uint8Array(20).fill(0x31),
    device: 11n, inode: 22n, size: 33n, modificationTimeSeconds: 44n, modificationTimeNanoseconds: 55,
  };
}

function validCodexEvidence(): NativeHostCodexPreflightEvidence {
  return {
    canonicalExecutablePath: INSTALLED_CODEX_EXECUTABLE_PATH,
    signingIdentifier: INSTALLED_CODEX_SIGNING_IDENTIFIER,
    teamIdentifier: INSTALLED_CODEX_TEAM_IDENTIFIER,
    hardenedRuntime: true,
    version: CODEX_APP_SERVER_SUPPORTED_SCHEMA.version,
    schemaSha256: Uint8Array.from(Buffer.from(CODEX_APP_SERVER_SUPPORTED_SCHEMA.schemaSha256, "hex")),
    v2SchemaSha256: Uint8Array.from(Buffer.from(CODEX_APP_SERVER_SUPPORTED_SCHEMA.v2SchemaSha256, "hex")),
    cdHash: new Uint8Array(20).fill(0x2a), device: 11n, inode: 22n, size: 33n,
    modificationTimeSeconds: 44n, modificationTimeNanoseconds: 55,
  };
}

function securityFixture() {
  const root = mkdtempSync(join(tmpdir(), "spaceskit-provider-config-"));
  const path = join(root, "security.sqlite3");
  const publicKey = create(PublicSigningKeySchema, { algorithm: SigningAlgorithm.ED25519, publicKey: new Uint8Array(32).fill(0x44) });
  const keyProvider: HostSigningKeyProvider = {
    reserveHandle: () => "host-key", createAt: () => ({ handle: "host-key", publicKey, protection: "test-only-memory" }),
    publicKey: () => publicKey, sign: () => new Uint8Array(64), destroy: () => {},
  };
  let counter = 1;
  const configuration = (databasePath: string): DurableHostSecurityConfiguration => ({
    path: databasePath, keyProvider, assertExclusiveHostOwnership: () => {},
    uid: (prefix) => transportTestUid(prefix, 9_500 + counter++), verifyBootstrapEvidence: () => true,
    authorizeTrustMutation: () => false, preferredHostSigningAlgorithms: [SigningAlgorithm.ED25519], clock: () => new Date("2026-08-23T12:00:00Z"),
  });
  const security = new DurableHostSecurityStore(configuration(path));
  security.initialize({ principalDisplayName: "Owner", participantDisplayName: "Owner", authenticationKey: publicKey,
    evidence: { case: "local-user-approval", approvalReference: "provider-test" } });
  return { root, path, configuration, security, close: () => { security.close(); rmSync(root, { recursive: true, force: true }); } };
}

type Bridge = Parameters<typeof createNativeHostedProviderConfiguration>[0]["bridge"];

function bridge(
  claudeCodePreflight?: () => NativeHostClaudeCodePreflightEvidence,
  codexPreflight: () => NativeHostCodexPreflightEvidence = () => { throw new NativeHostBridgeError("unavailable"); },
): Bridge {
  return {
    lifetimeEpoch: 3,
    codexProfileBootstrap: { state: NativeHostCodexProfileState.UNSAFE, reason: NativeHostCodexProfileReason.MODE },
    codexPreflight,
    claudeCodePreflight: claudeCodePreflight ?? (() => { throw new NativeHostBridgeError("unavailable"); }),
    observeClose: () => () => {},
  };
}

test("valid Claude configuration survives incompatible Codex admission independently", () => {
  const values = securityFixture();
  try {
    const result = createNativeHostedProviderConfiguration({
      bridge: bridge(() => validClaudeEvidence()), security: values.security, runtimeDirectory: values.root, stage: () => {},
    });
    expect(result.hostedCodex).toBeUndefined();
    expect(result.hostedClaudeCode?.identity.runtimeBindingRef).toBe("spaces.native-hosted-claude-code/1");
    expect(result.hostedClaudeCode?.executionReady?.()).toBe(false);
    expect(result.hostedClaudeCode?.workspacePath).toContain("HostedClaudeCodeWorkspace");
    expect(result.hostedClaudeCode?.modelRef).toBe("sonnet");
    expect(result.hostedClaudeCode?.installedClaudeCodeSeal).toHaveLength(60);
    expect(result.hostedIntelligence?.participant.displayName).toBe("Apple Intelligence");
  } finally { values.close(); }
});

test("missing Claude preflight leaves Claude absent while Intelligence remains configured", () => {
  const values = securityFixture();
  try {
    const result = createNativeHostedProviderConfiguration({
      bridge: bridge(undefined, validCodexEvidence), security: values.security, runtimeDirectory: values.root, stage: () => {},
    });
    expect(result.hostedClaudeCode).toBeUndefined();
    expect(result.hostedIntelligence?.participant.displayName).toBe("Apple Intelligence");
  } finally { values.close(); }
});

test("retained Claude identity is preserved when later preflight is unavailable", () => {
  const values = securityFixture();
  try {
    const first = createNativeHostedProviderConfiguration({ bridge: bridge(() => validClaudeEvidence()), security: values.security, runtimeDirectory: values.root, stage: () => {} });
    expect(first.hostedClaudeCode).toBeDefined();
    const second = createNativeHostedProviderConfiguration({ bridge: bridge(), security: values.security, runtimeDirectory: values.root, stage: () => {} });
    expect(second.hostedClaudeCode?.identity).toEqual(first.hostedClaudeCode?.identity);
    expect(second.hostedClaudeCode?.executionReady).toBeUndefined();
  } finally { values.close(); }
});

test("Codex readiness source follows the durable account-source preference", () => {
  const values = securityFixture();
  try {
    const preference = new DurableHostAccountSourcePreference(values.security, "openai");
    preference.set("spaces.provider-state.codex.local-user.v1");
    const result = createNativeHostedProviderConfiguration({
      bridge: bridge(undefined, validCodexEvidence), security: values.security, runtimeDirectory: values.root, stage: () => {},
    });
    expect(result.harnessEnrollment?.readinessSource?.currentKey().providerStateRef)
      .toBe("spaces.provider-state.codex.local-user.v1");
  } finally { values.close(); }
});
