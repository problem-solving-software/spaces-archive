import { expect, test } from "bun:test";
import {
  decodeInstalledCodexSeal,
  encodeInstalledCodexSeal,
  installedCodexSealSha256,
  type InstalledCodexSeal,
} from "./installed-codex-seal.ts";

const seal: InstalledCodexSeal = {
  cdHash: Uint8Array.from({ length: 20 }, (_, index) => index + 1),
  device: 0x0102_0304_0506_0708n,
  inode: 0x1112_1314_1516_1718n,
  size: 0x2122_2324_2526_2728n,
  modificationTimeSeconds: 0x3132_3334_3536_3738n,
  modificationTimeNanoseconds: 999_999_999n,
};

test("installed Codex seal is one canonical 60-byte big-endian value", () => {
  const encoded = encodeInstalledCodexSeal(seal);

  expect(encoded.byteLength).toBe(60);
  expect(encoded.slice(0, 20)).toEqual(Uint8Array.from(seal.cdHash));
  expect(encoded.slice(20, 28)).toEqual(
    Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8),
  );
  expect(decodeInstalledCodexSeal(encoded)).toEqual(seal);
  expect(installedCodexSealSha256(encoded).byteLength).toBe(32);
});

test("installed Codex seal rejects noncanonical lengths and nanoseconds", () => {
  expect(() => decodeInstalledCodexSeal(new Uint8Array(59))).toThrow(
    "installed Codex seal must be exactly 60 bytes",
  );
  expect(() => encodeInstalledCodexSeal({
    ...seal,
    cdHash: new Uint8Array(19),
  })).toThrow("installed Codex CDHash must be exactly 20 bytes");
  expect(() => encodeInstalledCodexSeal({
    ...seal,
    modificationTimeNanoseconds: 1_000_000_000n,
  })).toThrow("installed Codex modification nanoseconds are invalid");
  expect(() => installedCodexSealSha256(new Uint8Array(61))).toThrow(
    "installed Codex seal must be exactly 60 bytes",
  );
});

test("decoded installed Codex seal does not alias caller-owned bytes", () => {
  const encoded = encodeInstalledCodexSeal(seal);
  const decoded = decodeInstalledCodexSeal(encoded);
  encoded.fill(0);

  expect(decoded.cdHash).toEqual(seal.cdHash);
});
