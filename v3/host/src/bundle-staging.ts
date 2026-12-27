import {
  closeSync,
  constants,
  fchmodSync,
  ftruncateSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { BundleByteSource } from "../../shared/ts/bundle-container.ts";

const HANDLE = /^bst_[0-9a-f]{32}$/;

export class BundleStagingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BundleStagingError";
  }
}

export interface BundleStagingStore {
  create(handle: string): void;
  append(handle: string, offset: bigint, bytes: Uint8Array): bigint;
  appendTransferChunk(handle: string, chunkIndex: bigint, chunkSizeBytes: bigint, totalSizeBytes: bigint, bytes: Uint8Array): { committedChunkCount: bigint; replayed: boolean };
  seal(handle: string, expectedSizeBytes: bigint, expectedSha256: Uint8Array): { sizeBytes: bigint; sha256: Uint8Array };
  isSealed(handle: string): boolean;
  read(handle: string, offset: bigint, length: number): Uint8Array;
  chunks(handle: string, chunkSize?: number): Iterable<Uint8Array>;
  withSealedReader<T>(
    handle: string,
    expectedSizeBytes: bigint,
    expectedSha256: Uint8Array,
    body: (source: BundleByteSource) => T,
  ): T;
  size(handle: string): bigint;
  destroy(handle: string): void;
  exists(handle: string): boolean;
  handles(): readonly string[];
  sweep(liveHandles: ReadonlySet<string>): readonly string[];
}

/**
 * Protected synchronous staging boundary for Bundle plaintext/ciphertext.
 * Product adapters may replace this with App-Group data-protection storage, but callers retain the
 * same gap-free, bounded-range, explicit-destroy lifecycle.
 */
export class ProtectedBundleStagingStore implements BundleStagingStore {
  readonly #rootDevice: bigint;
  readonly #rootInode: bigint;

  constructor(readonly root: string) {
    if (root.length === 0) throw new BundleStagingError("staging root must not be empty");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const descriptor = openSync(root, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(descriptor, { bigint: true });
      if (!stat.isDirectory() || stat.uid !== BigInt(currentUid())) {
        throw new BundleStagingError("staging root must be an owned directory");
      }
      fchmodSync(descriptor, 0o700);
      fsyncSync(descriptor);
      this.#rootDevice = stat.dev;
      this.#rootInode = stat.ino;
    } finally {
      closeSync(descriptor);
    }
  }

  create(handle: string): void {
    const path = this.#path(handle);
    const descriptor = openSync(
      path,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      fchmodSync(descriptor, 0o600);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    this.#syncRoot();
  }

  append(handle: string, offset: bigint, bytes: Uint8Array): bigint {
    const numericOffset = safeOffset(offset);
    const descriptor = this.#open(handle, constants.O_RDWR);
    try {
      const current = fstatSync(descriptor).size;
      if (current !== numericOffset) {
        throw new BundleStagingError(`staging append offset ${offset} does not match ${current}`);
      }
      let written = 0;
      try {
        while (written < bytes.byteLength) {
          const count = writeSync(descriptor, bytes, written, bytes.byteLength - written, current + written);
          if (count < 1) throw new BundleStagingError("staging write made no progress");
          written += count;
        }
        fsyncSync(descriptor);
      } catch (error) {
        ftruncateSync(descriptor, current);
        fsyncSync(descriptor);
        throw error;
      }
      return BigInt(current + written);
    } finally {
      closeSync(descriptor);
    }
  }

  appendTransferChunk(
    handle: string,
    chunkIndex: bigint,
    chunkSizeBytes: bigint,
    totalSizeBytes: bigint,
    bytes: Uint8Array,
  ): { committedChunkCount: bigint; replayed: boolean } {
    if (chunkIndex < 0n || chunkSizeBytes < 1n || totalSizeBytes < 0n) {
      throw new BundleStagingError("transfer staging coordinates are invalid");
    }
    const offset = chunkIndex * chunkSizeBytes;
    const remaining = totalSizeBytes - offset;
    const expected = remaining <= 0n
      ? -1n
      : remaining < chunkSizeBytes ? remaining : chunkSizeBytes;
    if (expected < 0n || expected !== BigInt(bytes.byteLength)) {
      throw new BundleStagingError("transfer staging chunk has the wrong extent");
    }
    const current = this.size(handle);
    if (current > totalSizeBytes) {
      throw new BundleStagingError("transfer staging exceeds its declared extent");
    }
    if (current === offset) {
      this.append(handle, offset, bytes);
      return { committedChunkCount: chunkIndex + 1n, replayed: false };
    }
    if (current > offset && current < offset + BigInt(bytes.byteLength)) {
      const prefixLength = Number(current - offset);
      if (!Buffer.from(this.read(handle, offset, prefixLength)).equals(Buffer.from(bytes.slice(0, prefixLength)))) {
        throw new BundleStagingError("transfer staging partial chunk conflicts");
      }
      this.append(handle, current, bytes.slice(prefixLength));
      return { committedChunkCount: chunkIndex + 1n, replayed: true };
    }
    if (current >= offset + BigInt(bytes.byteLength)) {
      if (!Buffer.from(this.read(handle, offset, bytes.byteLength)).equals(Buffer.from(bytes))) {
        throw new BundleStagingError("transfer staging duplicate conflicts");
      }
      const complete = current / chunkSizeBytes +
        (current === totalSizeBytes && current % chunkSizeBytes !== 0n ? 1n : 0n);
      return { committedChunkCount: complete, replayed: true };
    }
    throw new BundleStagingError("transfer staging chunk is not gap-free");
  }

  seal(
    handle: string,
    expectedSizeBytes: bigint,
    expectedSha256: Uint8Array,
  ): { sizeBytes: bigint; sha256: Uint8Array } {
    if (expectedSha256.byteLength !== 32) {
      throw new BundleStagingError("staging expected digest must be 32 bytes");
    }
    const descriptor = this.#open(handle, constants.O_RDONLY);
    try {
      const before = fstatSync(descriptor, { bigint: true });
      if (before.size > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new BundleStagingError("staging payload exceeds the supported range");
      }
      const sizeBytes = before.size;
      const digest = createHash("sha256");
      const buffer = new Uint8Array(65_536);
      let offset = 0;
      while (offset < Number(before.size)) {
        const count = readSync(descriptor, buffer, 0, Math.min(buffer.byteLength, Number(before.size) - offset), offset);
        if (count < 1) throw new BundleStagingError("staging seal read ended early");
        digest.update(buffer.subarray(0, count));
        offset += count;
      }
      const after = fstatSync(descriptor, { bigint: true });
      const sha256 = new Uint8Array(digest.digest());
      if (
        before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        sizeBytes !== expectedSizeBytes ||
        !Buffer.from(sha256).equals(Buffer.from(expectedSha256))
      ) throw new BundleStagingError("staging payload integrity mismatch");
      fchmodSync(descriptor, 0o400);
      fsyncSync(descriptor);
      return { sizeBytes, sha256 };
    } finally {
      closeSync(descriptor);
    }
  }

  isSealed(handle: string): boolean {
    const descriptor = this.#open(handle, constants.O_RDONLY);
    try {
      return (fstatSync(descriptor).mode & 0o777) === 0o400;
    } finally {
      closeSync(descriptor);
    }
  }

  read(handle: string, offset: bigint, length: number): Uint8Array {
    const numericOffset = safeOffset(offset);
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new BundleStagingError("staging read length is invalid");
    }
    if (!Number.isSafeInteger(numericOffset + length)) {
      throw new BundleStagingError("staging read exceeds the supported range");
    }
    const descriptor = this.#open(handle, constants.O_RDONLY);
    try {
      const size = fstatSync(descriptor).size;
      if (numericOffset + length > size) throw new BundleStagingError("staging read exceeds extent");
      const result = new Uint8Array(length);
      let consumed = 0;
      while (consumed < length) {
        const count = readSync(descriptor, result, consumed, length - consumed, numericOffset + consumed);
        if (count === 0) throw new BundleStagingError("staging read ended early");
        consumed += count;
      }
      return result;
    } finally {
      closeSync(descriptor);
    }
  }

  *chunks(handle: string, chunkSize = 65_536): Generator<Uint8Array> {
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) {
      throw new BundleStagingError("staging chunk size is invalid");
    }
    const descriptor = this.#open(handle, constants.O_RDONLY);
    try {
      const size = fstatSync(descriptor, { bigint: true }).size;
      if (size > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new BundleStagingError("staging payload exceeds the supported range");
      }
      for (let offset = 0n; offset < size; offset += BigInt(chunkSize)) {
        const length = Number(size - offset < BigInt(chunkSize) ? size - offset : BigInt(chunkSize));
        const result = new Uint8Array(length);
        let consumed = 0;
        while (consumed < length) {
          const count = readSync(descriptor, result, consumed, length - consumed, safeOffset(offset) + consumed);
          if (count < 1) throw new BundleStagingError("staging read ended early");
          consumed += count;
        }
        yield result;
      }
    } finally {
      closeSync(descriptor);
    }
  }

  withSealedReader<T>(
    handle: string,
    expectedSizeBytes: bigint,
    expectedSha256: Uint8Array,
    body: (source: BundleByteSource) => T,
  ): T {
    if (expectedSha256.byteLength !== 32) {
      throw new BundleStagingError("staging expected digest must be 32 bytes");
    }
    const descriptor = this.#open(handle, constants.O_RDONLY);
    try {
      const before = fstatSync(descriptor, { bigint: true });
      if ((before.mode & 0o777n) !== 0o400n || before.size !== expectedSizeBytes) {
        throw new BundleStagingError("sealed staging extent or mode changed");
      }
      const digest = createHash("sha256");
      const chunk = new Uint8Array(65_536);
      for (let offset = 0n; offset < before.size;) {
        const length = Number(before.size - offset < BigInt(chunk.byteLength)
          ? before.size - offset
          : BigInt(chunk.byteLength));
        const count = readSync(descriptor, chunk, 0, length, safeOffset(offset));
        if (count !== length) throw new BundleStagingError("sealed staging read ended early");
        digest.update(chunk.subarray(0, count));
        offset += BigInt(count);
      }
      if (!Buffer.from(digest.digest()).equals(Buffer.from(expectedSha256))) {
        throw new BundleStagingError("sealed staging digest changed");
      }
      const source: BundleByteSource = Object.freeze({
        sizeBytes: before.size,
        read(offset: bigint, length: number): Uint8Array {
          const numericOffset = safeOffset(offset);
          if (
            !Number.isSafeInteger(length) || length < 0 ||
            offset + BigInt(length) > before.size
          ) throw new BundleStagingError("sealed staging read exceeds extent");
          const bytes = new Uint8Array(length);
          let consumed = 0;
          while (consumed < length) {
            const count = readSync(
              descriptor,
              bytes,
              consumed,
              length - consumed,
              numericOffset + consumed,
            );
            if (count < 1) throw new BundleStagingError("sealed staging read ended early");
            consumed += count;
          }
          return bytes;
        },
      });
      const result = body(source);
      const after = fstatSync(descriptor, { bigint: true });
      if (
        before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        (after.mode & 0o777n) !== 0o400n
      ) throw new BundleStagingError("sealed staging identity changed during use");
      return result;
    } finally {
      closeSync(descriptor);
    }
  }

  size(handle: string): bigint {
    const descriptor = this.#open(handle, constants.O_RDONLY);
    try {
      return BigInt(fstatSync(descriptor).size);
    } finally {
      closeSync(descriptor);
    }
  }

  destroy(handle: string): void {
    const path = this.#path(handle);
    try {
      unlinkSync(path);
      this.#syncRoot();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  handles(): readonly string[] {
    return readdirSync(this.root).filter((name) => HANDLE.test(name)).sort();
  }

  sweep(liveHandles: ReadonlySet<string>): readonly string[] {
    const removed: string[] = [];
    for (const handle of this.handles()) {
      if (liveHandles.has(handle)) continue;
      this.destroy(handle);
      removed.push(handle);
    }
    return removed;
  }

  exists(handle: string): boolean {
    const path = this.#path(handle);
    try {
      const stat = lstatSync(path);
      return stat.isFile() && stat.uid === currentUid() && stat.nlink === 1 &&
        ((stat.mode & 0o777) === 0o600 || (stat.mode & 0o777) === 0o400);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new BundleStagingError("protected staging operation failed");
    }
  }

  #open(handle: string, flags: number): number {
    const path = this.#path(handle);
    try {
      const descriptor = openSync(path, flags | constants.O_NOFOLLOW);
      const stat = fstatSync(descriptor);
      const mode = stat.mode & 0o777;
      if (!stat.isFile() || stat.uid !== currentUid() || stat.nlink !== 1 ||
          (mode !== 0o600 && mode !== 0o400) ||
          ((flags & constants.O_RDWR) !== 0 && mode !== 0o600)) {
        closeSync(descriptor);
        throw new BundleStagingError("staging file identity or mode is invalid");
      }
      return descriptor;
    } catch (error) {
      if (error instanceof BundleStagingError) throw error;
      throw new BundleStagingError(
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? "staging handle does not exist"
          : "protected staging operation failed",
      );
    }
  }

  #path(handle: string): string {
    if (!HANDLE.test(handle)) throw new BundleStagingError("staging handle is invalid");
    this.#assertRoot();
    return join(this.root, handle);
  }

  #assertRoot(): void {
    const stat = lstatSync(this.root, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== BigInt(currentUid()) ||
        (stat.mode & 0o777n) !== 0o700n || stat.dev !== this.#rootDevice || stat.ino !== this.#rootInode) {
      throw new BundleStagingError("staging root identity changed");
    }
  }

  #syncRoot(): void {
    const descriptor = openSync(this.root, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(descriptor, { bigint: true });
      if (stat.dev !== this.#rootDevice || stat.ino !== this.#rootInode) {
        throw new BundleStagingError("staging root identity changed");
      }
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
  }
}

function safeOffset(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new BundleStagingError("staging offset is outside supported range");
  }
  return Number(value);
}

function currentUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined) throw new BundleStagingError("protected staging requires uid ownership checks");
  return uid;
}
