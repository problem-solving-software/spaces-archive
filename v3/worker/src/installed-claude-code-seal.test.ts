import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  INSTALLED_CLAUDE_CODE_PINNED_CDHASH_HEX,
  INSTALLED_CLAUDE_CODE_SEAL_ENVIRONMENT,
  installedClaudeCodeSealEnvironment,
  readInstalledClaudeCodeSealFromEnvironment,
  withoutInstalledClaudeCodeSealEnvironment,
} from "./installed-claude-code-seal.ts";

const identity = {
  cdhash: Uint8Array.from(Buffer.from(INSTALLED_CLAUDE_CODE_PINNED_CDHASH_HEX, "hex")),
  device: 1n,
  inode: 2n,
  size: 3n,
  modificationSeconds: 4n,
  modificationNanoseconds: 5n,
};

describe("installed Claude Code seal", () => {
  test("matches the Swift canonical 60-byte seal vector", () => {
    const seal = Buffer.from(
      "000102030405060708090a0b0c0d0e0f10111213" +
      "010203040506070811121314151617182122232425262728" +
      "313233343536373800000000075bcd15",
      "hex",
    );
    expect(seal.length).toBe(60);
    expect(createHash("sha256").update(seal).digest("hex")).toBe(
      "e47d5f221e49b237744dc456b109583c10a01a1babe9a4880955fbd6c26132c0",
    );
  });

  test("round trips the six exact environment fields", () => {
    const environment = installedClaudeCodeSealEnvironment(identity);
    expect(Object.keys(environment).sort()).toEqual(
      Object.values(INSTALLED_CLAUDE_CODE_SEAL_ENVIRONMENT).sort(),
    );
    expect(readInstalledClaudeCodeSealFromEnvironment(environment)).toEqual(identity);
  });

  test("rejects absent, incomplete, malformed, unpinned, and invalid nanosecond seals", () => {
    expect(() => readInstalledClaudeCodeSealFromEnvironment({})).toThrow("SEAL_ABSENT");
    const complete = installedClaudeCodeSealEnvironment(identity);
    const incomplete = { ...complete };
    delete incomplete[INSTALLED_CLAUDE_CODE_SEAL_ENVIRONMENT.device];
    expect(() => readInstalledClaudeCodeSealFromEnvironment(incomplete)).toThrow("SEAL_INCOMPLETE");
    expect(() => readInstalledClaudeCodeSealFromEnvironment({
      ...complete,
      [INSTALLED_CLAUDE_CODE_SEAL_ENVIRONMENT.device]: "01",
    })).toThrow("SEAL_DEVICE_INVALID");
    expect(() => readInstalledClaudeCodeSealFromEnvironment({
      ...complete,
      [INSTALLED_CLAUDE_CODE_SEAL_ENVIRONMENT.cdhashHex]: "0".repeat(40),
    })).toThrow("SEAL_CDHASH_NOT_PINNED");
    expect(() => readInstalledClaudeCodeSealFromEnvironment({
      ...complete,
      [INSTALLED_CLAUDE_CODE_SEAL_ENVIRONMENT.modificationNanoseconds]: "1000000000",
    })).toThrow("SEAL_MTIME_NANOSECONDS_INVALID");
  });

  test("ignores Codex keys and strips only Claude seal authority", () => {
    const environment = {
      ...installedClaudeCodeSealEnvironment(identity),
      SPACES_CODEX_SEALED_DEVICE: "77",
      KEEP: "yes",
    };
    expect(readInstalledClaudeCodeSealFromEnvironment(environment).device).toBe(1n);
    expect(withoutInstalledClaudeCodeSealEnvironment(environment)).toEqual({
      SPACES_CODEX_SEALED_DEVICE: "77",
      KEEP: "yes",
    });
  });
});
