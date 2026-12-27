import { describe, expect, test } from "bun:test";
import { decodeInstalledClaudeCodeSeal, encodeInstalledClaudeCodeSeal } from "../../shared/ts/installed-claude-code-seal.ts";
import { NativeHostWorkerRelay, type NativeWorkerBridge } from "./native-host-worker-relay.ts";

const bridgeBase = {
  workerStart: () => Uint8Array.of(1), workerAdvance: () => Uint8Array.of(1),
  workerInterrupt: () => Uint8Array.of(1), workerFinish: () => new Uint8Array(),
  workerAbort: () => new Uint8Array(),
};
const evidence = {
  canonicalExecutablePath: "/opt/homebrew/Caskroom/claude-code/2.1.236/claude",
  signingIdentifier: "com.anthropic.claude-code", teamIdentifier: "TEAM000001",
  hardenedRuntime: true, version: "2.1.236", cdHash: new Uint8Array(20).fill(7),
  device: 1n, inode: 2n, size: 3n, modificationTimeSeconds: 4n,
  modificationTimeNanoseconds: 5,
};

describe("native Host Worker relay Claude Code seal", () => {
  test("derives the seal from operation-27 evidence", () => {
    const relay = new NativeHostWorkerRelay({ ...bridgeBase, claudeCodePreflight: () => evidence });
    expect(decodeInstalledClaudeCodeSeal(relay.installedClaudeCodeSeal())).toEqual({
      cdHash: evidence.cdHash, device: 1n, inode: 2n, size: 3n,
      modificationTimeSeconds: 4n, modificationTimeNanoseconds: 5n,
    });
  });

  test("prefers an immutable constructor seal without probing", () => {
    const sealed = encodeInstalledClaudeCodeSeal({ ...evidence, modificationTimeNanoseconds: 5n });
    const relay = new NativeHostWorkerRelay({
      ...bridgeBase, claudeCodePreflight: () => { throw new Error("must not probe"); },
    }, undefined, sealed);
    const first = relay.installedClaudeCodeSeal(); first[0] = (first[0] ?? 0) ^ 1;
    expect(relay.installedClaudeCodeSeal()).toEqual(sealed);
  });

  test("distinguishes unavailable preflight from invalid evidence", () => {
    expect(() => new NativeHostWorkerRelay(bridgeBase as NativeWorkerBridge)
      .installedClaudeCodeSeal()).toThrow("WORKER_CLAUDE_CODE_PREFLIGHT_UNAVAILABLE");
    expect(() => new NativeHostWorkerRelay({
      ...bridgeBase, claudeCodePreflight: () => ({ ...evidence, cdHash: new Uint8Array(19) }),
    }).installedClaudeCodeSeal()).toThrow("WORKER_CLAUDE_CODE_PREFLIGHT_FAILED");
  });
});
