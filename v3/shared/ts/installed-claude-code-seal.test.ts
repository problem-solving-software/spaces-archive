import { describe, expect, test } from "bun:test";
import {
  decodeInstalledClaudeCodeSeal,
  encodeInstalledClaudeCodeSeal,
  installedClaudeCodeSealSha256,
} from "./installed-claude-code-seal.ts";

const value = {
  cdHash: Uint8Array.from({ length: 20 }, (_, index) => index),
  device: 1n,
  inode: 2n,
  size: 3n,
  modificationTimeSeconds: 4n,
  modificationTimeNanoseconds: 999_999_999n,
};

describe("installed Claude Code seal", () => {
  test("round trips the exact canonical 60 bytes and hashes those bytes", () => {
    const encoded = encodeInstalledClaudeCodeSeal(value);
    expect(encoded.byteLength).toBe(60);
    expect(decodeInstalledClaudeCodeSeal(encoded)).toEqual(value);
    expect(installedClaudeCodeSealSha256(encoded)).toEqual(
      new Uint8Array(Bun.CryptoHasher.hash("sha256", encoded)),
    );
  });

  test("rejects wrong lengths and nanoseconds outside one second", () => {
    expect(() => decodeInstalledClaudeCodeSeal(new Uint8Array(59))).toThrow("exactly 60");
    expect(() => encodeInstalledClaudeCodeSeal({
      ...value,
      modificationTimeNanoseconds: 1_000_000_000n,
    })).toThrow("nanoseconds");
    const invalid = encodeInstalledClaudeCodeSeal(value);
    new DataView(invalid.buffer).setBigUint64(52, 1_000_000_000n, false);
    expect(() => decodeInstalledClaudeCodeSeal(invalid)).toThrow("nanoseconds");
  });
});
