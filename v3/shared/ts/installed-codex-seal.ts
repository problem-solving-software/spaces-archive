import { createHash } from "node:crypto";

export const INSTALLED_CODEX_SEAL_BYTES = 60;
export const INSTALLED_CODEX_SEAL_SHA256_BYTES = 32;
const CODEX_CDHASH_BYTES = 20;
const MAX_UINT64 = (1n << 64n) - 1n;
const NANOSECONDS_PER_SECOND = 1_000_000_000n;

export interface InstalledCodexSeal {
  readonly cdHash: Uint8Array;
  readonly device: bigint;
  readonly inode: bigint;
  readonly size: bigint;
  readonly modificationTimeSeconds: bigint;
  readonly modificationTimeNanoseconds: bigint;
}

export function encodeInstalledCodexSeal(
  seal: InstalledCodexSeal,
): Uint8Array {
  if (seal.cdHash.byteLength !== CODEX_CDHASH_BYTES) {
    throw new Error("installed Codex CDHash must be exactly 20 bytes");
  }
  requireUint64(seal.device, "device");
  requireUint64(seal.inode, "inode");
  requireUint64(seal.size, "size");
  requireUint64(seal.modificationTimeSeconds, "modification seconds");
  if (
    seal.modificationTimeNanoseconds < 0n ||
    seal.modificationTimeNanoseconds >= NANOSECONDS_PER_SECOND
  ) {
    throw new Error("installed Codex modification nanoseconds are invalid");
  }
  const encoded = new Uint8Array(INSTALLED_CODEX_SEAL_BYTES);
  encoded.set(seal.cdHash, 0);
  const view = new DataView(encoded.buffer);
  view.setBigUint64(20, seal.device, false);
  view.setBigUint64(28, seal.inode, false);
  view.setBigUint64(36, seal.size, false);
  view.setBigUint64(44, seal.modificationTimeSeconds, false);
  view.setBigUint64(52, seal.modificationTimeNanoseconds, false);
  return encoded;
}

export function decodeInstalledCodexSeal(
  encoded: Uint8Array,
): InstalledCodexSeal {
  requireInstalledCodexSealBytes(encoded);
  const view = new DataView(
    encoded.buffer,
    encoded.byteOffset,
    encoded.byteLength,
  );
  const modificationTimeNanoseconds = view.getBigUint64(52, false);
  if (modificationTimeNanoseconds >= NANOSECONDS_PER_SECOND) {
    throw new Error("installed Codex modification nanoseconds are invalid");
  }
  return {
    cdHash: encoded.slice(0, CODEX_CDHASH_BYTES),
    device: view.getBigUint64(20, false),
    inode: view.getBigUint64(28, false),
    size: view.getBigUint64(36, false),
    modificationTimeSeconds: view.getBigUint64(44, false),
    modificationTimeNanoseconds,
  };
}

export function installedCodexSealSha256(
  encoded: Uint8Array,
): Uint8Array {
  requireInstalledCodexSealBytes(encoded);
  decodeInstalledCodexSeal(encoded);
  return createHash("sha256").update(encoded).digest();
}

export function requireInstalledCodexSealBytes(
  encoded: Uint8Array,
): void {
  if (encoded.byteLength !== INSTALLED_CODEX_SEAL_BYTES) {
    throw new Error("installed Codex seal must be exactly 60 bytes");
  }
}

function requireUint64(value: bigint, name: string): void {
  if (value < 0n || value > MAX_UINT64) {
    throw new Error(`installed Codex ${name} is invalid`);
  }
}
