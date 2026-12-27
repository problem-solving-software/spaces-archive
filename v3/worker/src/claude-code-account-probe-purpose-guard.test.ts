import { expect, test } from "bun:test";
import { spawnClaudeCodeAccountProbe, type ClaudeCodeAccountProbeSpawnOptions } from "./verified-claude-code-account-probe.ts";

const identity = { cdhash: new Uint8Array(20), device: 1n, inode: 2n, size: 3n,
  modificationSeconds: 4n, modificationNanoseconds: 5n };

// Observe entry into native exports, even if a later error would hide an unintended account read.
function attemptedSources(purpose: unknown): string[] {
  const calls: string[] = [];
  const addon = {
    spawnVerifiedInstalledClaudeCodeAccountProbe() { calls.push("managed"); throw new Error("sentinel"); },
    spawnVerifiedInstalledClaudeCodeLocalAccountProbe() { calls.push("local-user"); throw new Error("sentinel"); },
    interrupt() { return 0; }, terminate() { return 0; },
    wait() { return Promise.resolve({ exited: true, code: 0, signal: 0 }); },
  };
  // The malformed values under test are deliberately outside the declared purpose type.
  const options = { identity, providerHome: "/provider", addon, purpose } as unknown as
    ClaudeCodeAccountProbeSpawnOptions;
  expect(() => spawnClaudeCodeAccountProbe(options)).toThrow("CLAUDE_ACCOUNT_PROBE_UNAVAILABLE");
  return calls;
}

test("explicit malformed account purpose never enters either native probe", () => {
  for (const value of [null, false, 0, "", "toString", "codex", {}, [], new String("managed")]) {
    expect(attemptedSources(value)).toEqual([]);
  }
});

test("omitted legacy purpose and exact sources enter only their corresponding export", () => {
  expect(attemptedSources(undefined)).toEqual(["managed"]);
  expect(attemptedSources("managed")).toEqual(["managed"]);
  expect(attemptedSources("local-user")).toEqual(["local-user"]);
});
