import { create } from "@bufbuild/protobuf";
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CODEX_APP_SERVER_SUPPORTED_SCHEMA,
  INSTALLED_CODEX_EXECUTABLE_PATH,
  INSTALLED_CODEX_MODEL_REF,
  INSTALLED_CODEX_RUNTIME_BINDING_REF,
  INSTALLED_CODEX_SIGNING_IDENTIFIER,
  INSTALLED_CODEX_TEAM_IDENTIFIER,
} from "../../shared/ts/installed-codex-profile.ts";
import {
  encodeInstalledCodexSeal,
  installedCodexSealSha256,
} from "../../shared/ts/installed-codex-seal.ts";
import { NativeHostBridgeError } from "./native-host-bridge-error.ts";
import type { NativeHostCodexPreflightEvidence } from "./native-host-bridge-protocol.ts";
import {
  ensureNativeHostedCodexWorkspace,
  NativeHostedCodexActivation,
  tryCreateNativeHostedCodexActivation,
} from "./native-hosted-codex-activation.ts";
import type {
  HostedAgentIdentity,
} from "./durable-host-security-types.ts";
import { ParticipantKind, ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { PrincipalKind, PrincipalSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";

const IDENTITY = {
  agentUid: "agt_018f0e7e2a0b70008000000000000001",
  principalUid: "pri_018f0e7e2a0b70008000000000000001",
  participantUid: "prt_018f0e7e2a0b70008000000000000001",
  runtimeBindingRef: INSTALLED_CODEX_RUNTIME_BINDING_REF,
  principal: create(PrincipalSchema, {
    principalUid: "pri_018f0e7e2a0b70008000000000000001",
    kind: PrincipalKind.HOSTED_AGENT,
    displayName: "Codex",
  }),
  participant: create(ParticipantSchema, {
    participantUid: "prt_018f0e7e2a0b70008000000000000001",
    principalUid: "pri_018f0e7e2a0b70008000000000000001",
    agentUid: "agt_018f0e7e2a0b70008000000000000001",
    kind: ParticipantKind.HOSTED_AGENT,
    displayName: "Codex",
  }),
} satisfies HostedAgentIdentity;

function bytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex, "hex"));
}

function validEvidence(): NativeHostCodexPreflightEvidence {
  return {
    canonicalExecutablePath: INSTALLED_CODEX_EXECUTABLE_PATH,
    signingIdentifier: INSTALLED_CODEX_SIGNING_IDENTIFIER,
    teamIdentifier: INSTALLED_CODEX_TEAM_IDENTIFIER,
    hardenedRuntime: true,
    version: CODEX_APP_SERVER_SUPPORTED_SCHEMA.version,
    schemaSha256: bytes(CODEX_APP_SERVER_SUPPORTED_SCHEMA.schemaSha256),
    v2SchemaSha256: bytes(CODEX_APP_SERVER_SUPPORTED_SCHEMA.v2SchemaSha256),
    cdHash: new Uint8Array(20).fill(0x2a),
    device: 11n,
    inode: 22n,
    size: 33n,
    modificationTimeSeconds: 44n,
    modificationTimeNanoseconds: 55,
  };
}

function security(calls: { count: number }) {
  return {
    ensureInternalHostedAgent() {
      calls.count += 1;
      return IDENTITY;
    },
  } as never;
}

function bridge(evidence: ReturnType<typeof validEvidence>) {
  return { codexPreflight: () => evidence } as never;
}

describe("native hosted Codex activation", () => {
  test("creates and revalidates one canonical private workspace", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-codex-workspace-"));
    try {
      const workspace = ensureNativeHostedCodexWorkspace(directory);
      expect(workspace).toBe(join(realpathSync(directory), "HostedCodexWorkspace"));
      expect(ensureNativeHostedCodexWorkspace(directory)).toBe(workspace);
      chmodSync(workspace, 0o755);
      expect(() => ensureNativeHostedCodexWorkspace(directory)).toThrow("protected canonical");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("refuses a symlink workspace", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-codex-workspace-link-"));
    try {
      symlinkSync("/private/tmp", join(directory, "HostedCodexWorkspace"));
      expect(() => ensureNativeHostedCodexWorkspace(directory)).toThrow("protected canonical");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("brands exact native evidence and caches the immutable seal", () => {
    const calls = { count: 0 };
    const evidence = validEvidence();
    const activation = tryCreateNativeHostedCodexActivation({
      bridge: bridge(evidence),
      security: security(calls),
    });

    expect(activation).toBeDefined();
    expect(calls.count).toBe(1);
    expect(activation?.agentUid).toBe(IDENTITY.agentUid);
    expect(activation?.identity).toEqual(IDENTITY);
    expect(activation?.identity).not.toBe(IDENTITY);
    expect(activation?.modelRef).toBe(INSTALLED_CODEX_MODEL_REF);
    expect(activation?.runtimeBindingRef).toBe(INSTALLED_CODEX_RUNTIME_BINDING_REF);
    const expectedSeal = encodeInstalledCodexSeal({
      cdHash: evidence.cdHash,
      device: evidence.device,
      inode: evidence.inode,
      size: evidence.size,
      modificationTimeSeconds: evidence.modificationTimeSeconds,
      modificationTimeNanoseconds: BigInt(evidence.modificationTimeNanoseconds),
    });
    expect(activation?.installedCodexSeal).toEqual(expectedSeal);
    expect(activation?.installedCodexSealSha256).toEqual(
      installedCodexSealSha256(expectedSeal),
    );
    expect(activation?.executablePreflight.executablePath).toBe(
      INSTALLED_CODEX_EXECUTABLE_PATH,
    );

    const sealCopy = activation!.installedCodexSeal;
    sealCopy[0] = 0xff;
    expect(activation!.installedCodexSeal).toEqual(expectedSeal);
    const digestCopy = activation!.installedCodexSealSha256;
    digestCopy[0] = 0xff;
    expect(activation!.installedCodexSealSha256).toEqual(
      installedCodexSealSha256(expectedSeal),
    );
    expect(() => new NativeHostedCodexActivation({
      identity: IDENTITY,
      executablePreflight: activation!.executablePreflight,
      installedCodexSeal: expectedSeal,
      installedCodexSealSha256: new Uint8Array(32),
    })).toThrow("digest does not match");
  });

  test("does not create durable identity when the bridge operation is absent", () => {
    const calls = { count: 0 };
    expect(tryCreateNativeHostedCodexActivation({
      bridge: {} as never,
      security: security(calls),
    })).toBeUndefined();
    expect(calls.count).toBe(0);
  });

  test("leaves protocol corruption visible to the caller", () => {
    const calls = { count: 0 };
    const failingBridge = {
      codexPreflight: () => {
        throw new NativeHostBridgeError("protocol");
      },
    };
    expect(() => tryCreateNativeHostedCodexActivation({
      bridge: failingBridge as never,
      security: security(calls),
    })).toThrow("native Host bridge protocol");
    expect(calls.count).toBe(0);
  });

  test("treats unavailable native installation evidence as no activation", () => {
    const calls = { count: 0 };
    const failingBridge = {
      codexPreflight: () => {
        throw new NativeHostBridgeError("unavailable");
      },
    };
    expect(tryCreateNativeHostedCodexActivation({
      bridge: failingBridge as never,
      security: security(calls),
    })).toBeUndefined();
    expect(calls.count).toBe(0);
  });

  test("keeps authenticated non-unavailable bridge failures fatal", () => {
    for (const kind of ["not-found", "invalid", "provider-failure"] as const) {
      const calls = { count: 0 };
      expect(() => tryCreateNativeHostedCodexActivation({
        bridge: {
          codexPreflight: () => { throw new NativeHostBridgeError(kind); },
        },
        security: security(calls),
      })).toThrow(`native Host bridge ${kind}`);
      expect(calls.count).toBe(0);
    }
  });

  test("rejects every branded identity mismatch before durable admission", () => {
    const mismatches = [
      ["path", { canonicalExecutablePath: `${INSTALLED_CODEX_EXECUTABLE_PATH}.wrong` }],
      ["identifier", { signingIdentifier: "other" }],
      ["team", { teamIdentifier: "OTHERTEAM" }],
      ["hardened", { hardenedRuntime: false }],
      ["version", { version: "codex-cli other" }],
      ["schema", { schemaSha256: new Uint8Array(32).fill(0x90) }],
      ["v2 schema", { v2SchemaSha256: new Uint8Array(32).fill(0x91) }],
    ] as const;
    for (const [, mutation] of mismatches) {
      const calls = { count: 0 };
      const evidence = { ...validEvidence(), ...mutation };
      expect(() => tryCreateNativeHostedCodexActivation({
        bridge: bridge(evidence),
        security: security(calls),
      })).toThrow();
      expect(calls.count).toBe(0);
    }
  });

  test("rejects malformed native seal identity before durable admission", () => {
    for (const mutation of [
      { cdHash: new Uint8Array(19) },
      { size: 0n },
      { modificationTimeNanoseconds: 1_000_000_000 },
    ]) {
      const calls = { count: 0 };
      expect(() => tryCreateNativeHostedCodexActivation({
        bridge: bridge({ ...validEvidence(), ...mutation }),
        security: security(calls),
      })).toThrow();
      expect(calls.count).toBe(0);
    }
  });

  test("retains the first native file identity when later probe data changes", () => {
    const calls = { count: 0 };
    let current = validEvidence();
    const activation = tryCreateNativeHostedCodexActivation({
      bridge: {
        codexPreflight: () => {
          calls.count += 1;
          return current;
        },
      },
      security: security(calls),
    });
    const firstSeal = activation!.installedCodexSeal;
    current = {
      ...validEvidence(),
      cdHash: new Uint8Array(20).fill(0x7f),
      inode: 99n,
      size: 100n,
    };
    expect(activation!.installedCodexSeal).toEqual(firstSeal);
    expect(calls.count).toBe(2);
  });
});
