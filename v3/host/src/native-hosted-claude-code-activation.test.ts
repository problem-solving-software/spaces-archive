import { create } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import {
  CLAUDE_CODE_EXECUTABLE_PATH,
  CLAUDE_CODE_VERSION,
} from "../../shared/ts/installed-claude-code-profile.ts";
import type { NativeHostClaudeCodePreflightEvidence } from "./native-host-bridge-claude-code-preflight-protocol.ts";
import {
  createNativeHostedClaudeCodeActivation,
  revalidateNativeHostedClaudeCodeActivation,
  tryCreateNativeHostedClaudeCodeActivation,
} from "./native-hosted-claude-code-activation.ts";
import { INTERNAL_CLAUDE_CODE_RUNTIME_BINDING_REF } from "./durable-host-security-types.ts";
import { ParticipantKind, ParticipantSchema } from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { PrincipalKind, PrincipalSchema } from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";

const identity = {
  agentUid: "agt_018f0e7e2a0b70008000000000000001",
  principalUid: "pri_018f0e7e2a0b70008000000000000001",
  participantUid: "prt_018f0e7e2a0b70008000000000000001",
  runtimeBindingRef: INTERNAL_CLAUDE_CODE_RUNTIME_BINDING_REF,
  principal: create(PrincipalSchema, { principalUid: "pri_018f0e7e2a0b70008000000000000001", kind: PrincipalKind.HOSTED_AGENT, displayName: "Claude Code" }),
  participant: create(ParticipantSchema, { participantUid: "prt_018f0e7e2a0b70008000000000000001", principalUid: "pri_018f0e7e2a0b70008000000000000001", agentUid: "agt_018f0e7e2a0b70008000000000000001", kind: ParticipantKind.HOSTED_AGENT, displayName: "Claude Code" }),
} as const;

function evidence(): NativeHostClaudeCodePreflightEvidence {
  return {
    canonicalExecutablePath: CLAUDE_CODE_EXECUTABLE_PATH,
    signingIdentifier: "com.anthropic.claude-code",
    teamIdentifier: "TEAM000001",
    hardenedRuntime: true,
    version: `${CLAUDE_CODE_VERSION} (Claude Code)`,
    cdHash: new Uint8Array(20).fill(0x7e), device: 11n, inode: 22n, size: 33n,
    modificationTimeSeconds: 44n, modificationTimeNanoseconds: 55,
  };
}

function security(calls: { count: number }) {
  return { ensureInternalHostedAgent: () => { calls.count += 1; return identity; } } as never;
}

test("brands pinned Claude executable evidence and keeps immutable seal getters", () => {
  const calls = { count: 0 };
  const activation = createNativeHostedClaudeCodeActivation({
    bridge: { claudeCodePreflight: evidence }, security: security(calls),
  });
  expect(calls.count).toBe(1);
  expect(activation.modelRef).toBe("sonnet");
  expect(activation.installedClaudeCodeSeal).toHaveLength(60);
  const seal = activation.installedClaudeCodeSeal;
  seal[0] = 0;
  expect(activation.installedClaudeCodeSeal[0]).toBe(0x7e);
  expect(activation.installedClaudeCodeSealSha256).toHaveLength(32);
  expect(revalidateNativeHostedClaudeCodeActivation({ bridge: { claudeCodePreflight: evidence }, admitted: activation })).toBe(true);
});

test("rejects unpinned evidence before creating a durable Claude identity", () => {
  const calls = { count: 0 };
  expect(() => createNativeHostedClaudeCodeActivation({
    bridge: { claudeCodePreflight: () => ({ ...evidence(), teamIdentifier: "other" }) }, security: security(calls),
  })).toThrow();
  expect(calls.count).toBe(0);
});

test("rejects the bare version and unrelated formatted output", () => {
  const calls = { count: 0 };
  for (const version of [CLAUDE_CODE_VERSION, `${CLAUDE_CODE_VERSION} (Other)`]) {
    expect(() => createNativeHostedClaudeCodeActivation({
      bridge: { claudeCodePreflight: () => ({ ...evidence(), version }) }, security: security(calls),
    })).toThrow();
  }
  expect(calls.count).toBe(0);
});

test("revalidation rejects changed seal or pinned facts and missing preflight", () => {
  const activation = createNativeHostedClaudeCodeActivation({ bridge: { claudeCodePreflight: evidence }, security: security({ count: 0 }) });
  expect(revalidateNativeHostedClaudeCodeActivation({
    bridge: { claudeCodePreflight: () => ({ ...evidence(), inode: 23n }) }, admitted: activation,
  })).toBe(false);
  expect(revalidateNativeHostedClaudeCodeActivation({ bridge: {}, admitted: activation })).toBe(false);
  expect(tryCreateNativeHostedClaudeCodeActivation({ bridge: {}, security: security({ count: 0 }) })).toBeUndefined();
});

test("preserves the bridge receiver and treats failed or invalid preflight as unavailable", () => {
  const calls = { count: 0 };
  const receiverBridge = {
    marker: "native-bridge",
    claudeCodePreflight(this: { marker: string }) {
      if (this.marker !== "native-bridge") throw new Error("receiver lost");
      calls.count += 1;
      return evidence();
    },
  };
  const activation = tryCreateNativeHostedClaudeCodeActivation({ bridge: receiverBridge, security: security({ count: 0 }) });
  expect(activation).toBeDefined();
  expect(calls.count).toBe(1);
  expect(tryCreateNativeHostedClaudeCodeActivation({
    bridge: { claudeCodePreflight: () => { throw new Error("provider unavailable"); } },
    security: security({ count: 0 }),
  })).toBeUndefined();
  const identityCalls = { count: 0 };
  expect(tryCreateNativeHostedClaudeCodeActivation({
    bridge: { claudeCodePreflight: () => ({ ...evidence(), size: 0n }) },
    security: security(identityCalls),
  })).toBeUndefined();
  expect(identityCalls.count).toBe(0);
});
