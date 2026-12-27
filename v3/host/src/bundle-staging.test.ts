import { afterEach, describe, expect, test } from "bun:test";
import { linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

import { BundleStagingError, ProtectedBundleStagingStore } from "./bundle-staging.ts";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

function staging(): { root: string; store: ProtectedBundleStagingStore } {
  const root = mkdtempSync(join(tmpdir(), "spaceskit-bundle-stage-"));
  roots.push(root);
  return { root, store: new ProtectedBundleStagingStore(root) };
}

describe("ProtectedBundleStagingStore", () => {
  const handle = "bst_018f0e7e2a0b7cc09f3b4d5e6f708301";

  test("creates mode-0600 stages and streams exact gap-free bytes", () => {
    const { root, store } = staging();
    store.create(handle);
    expect(lstatSync(root).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(root, handle)).mode & 0o777).toBe(0o600);
    expect(store.append(handle, 0n, Uint8Array.from([1, 2, 3]))).toBe(3n);
    expect(store.append(handle, 3n, Uint8Array.from([4, 5]))).toBe(5n);
    expect(store.read(handle, 1n, 3)).toEqual(Uint8Array.from([2, 3, 4]));
    expect([...store.chunks(handle, 2)]).toEqual([
      Uint8Array.from([1, 2]), Uint8Array.from([3, 4]), Uint8Array.from([5]),
    ]);
    expect(store.handles()).toEqual([handle]);
    store.destroy(handle);
    expect(store.exists(handle)).toBe(false);
  });

  test("rejects gaps, traversal, duplicate creation, and symlinks", () => {
    const { root, store } = staging();
    store.create(handle);
    expect(() => store.append(handle, 1n, Uint8Array.of(1))).toThrow("offset");
    expect(() => store.create(handle)).toThrow();
    expect(() => store.read("../secret", 0n, 1)).toThrow("handle is invalid");
    const link = "bst_018f0e7e2a0b7cc09f3b4d5e6f708302";
    symlinkSync(join(root, handle), join(root, link));
    expect(() => store.read(link, 0n, 1)).toThrow(BundleStagingError);
    const hardlink = "bst_018f0e7e2a0b7cc09f3b4d5e6f708304";
    linkSync(join(root, handle), join(root, hardlink));
    expect(() => store.read(hardlink, 0n, 0)).toThrow("identity or mode");
    const target = join(root, "root-target");
    mkdirSync(target);
    const linkedRoot = join(root, "linked-root");
    symlinkSync(target, linkedRoot);
    expect(() => new ProtectedBundleStagingStore(linkedRoot)).toThrow();
  });

  test("reconciles crash-window duplicates, seals integrity, and sweeps orphans", () => {
    const { store } = staging();
    store.create(handle);
    expect(store.appendTransferChunk(handle, 0n, 2n, 4n, Uint8Array.of(1, 2)))
      .toEqual({ committedChunkCount: 1n, replayed: false });
    expect(store.appendTransferChunk(handle, 0n, 2n, 4n, Uint8Array.of(1, 2)))
      .toEqual({ committedChunkCount: 1n, replayed: true });
    expect(() => store.appendTransferChunk(handle, 0n, 2n, 4n, Uint8Array.of(9, 9)))
      .toThrow("conflicts");
    expect(store.appendTransferChunk(handle, 1n, 2n, 4n, Uint8Array.of(3, 4)))
      .toEqual({ committedChunkCount: 2n, replayed: false });
    const bytes = Uint8Array.of(1, 2, 3, 4);
    const digest = createHash("sha256").update(bytes).digest();
    expect(store.seal(handle, 4n, digest)).toEqual({ sizeBytes: 4n, sha256: new Uint8Array(digest) });
    expect(store.isSealed(handle)).toBe(true);
    expect(lstatSync(join(store.root, handle)).mode & 0o777).toBe(0o400);
    expect(() => store.append(handle, 4n, Uint8Array.of(5))).toThrow(BundleStagingError);
    const orphan = "bst_018f0e7e2a0b7cc09f3b4d5e6f708303";
    store.create(orphan);
    expect(store.sweep(new Set([handle]))).toEqual([orphan]);
    expect(store.handles()).toEqual([handle]);
  });

  test("recovers an identical partial crash-window chunk and rejects a conflict", () => {
    const { store } = staging();
    store.create(handle);
    store.append(handle, 0n, Uint8Array.of(1));
    expect(store.appendTransferChunk(handle, 0n, 2n, 4n, Uint8Array.of(1, 2)))
      .toEqual({ committedChunkCount: 1n, replayed: true });
    expect(store.read(handle, 0n, 2)).toEqual(Uint8Array.of(1, 2));
    store.append(handle, 2n, Uint8Array.of(3));
    expect(store.appendTransferChunk(handle, 0n, 2n, 4n, Uint8Array.of(1, 2)))
      .toEqual({ committedChunkCount: 1n, replayed: true });
    expect(() => store.appendTransferChunk(handle, 1n, 2n, 4n, Uint8Array.of(9, 4)))
      .toThrow("partial chunk conflicts");
  });
});
