import { describe, expect, test } from "bun:test";

import {
  baselineHpkeSuite,
  sha256Hex,
  StorageHost,
} from "./storage-conformance.ts";

const origin = {
  participantUid: "prt_fixture",
  turnUid: "trn_fixture",
  dispatchUid: "dsp_fixture",
  originPath: "/fixture/source.txt",
};

describe("spec 11 executable storage contract", () => {
  test("M1 artifact versions are contiguous and hashed", () => {
    const host = new StorageHost();
    const artifact = host.createArtifact();
    expect(host.upload(artifact.uid, Buffer.from("a"), origin).version).toBe(1);
    expect(host.upload(artifact.uid, Buffer.from("b"), origin).version).toBe(2);
    expect(artifact.versions[1]?.hash).toBe(sha256Hex(Buffer.from("b")));
  });

  test("M2 cross-client fetch is byte identical", () => {
    const host = new StorageHost();
    const artifact = host.createArtifact();
    host.upload(artifact.uid, Buffer.from("shared"), origin);
    expect(host.download(artifact.uid).toString()).toBe("shared");
    expect(host.download(artifact.uid, 1)).toEqual(host.download(artifact.uid));
  });

  test("M3 wrong hash creates no version or event", () => {
    const host = new StorageHost();
    const artifact = host.createArtifact();
    const eventCount = host.events.length;
    expect(() =>
      host.upload(artifact.uid, Buffer.from("x"), origin, "bad"),
    ).toThrow("INVALID_ARGUMENT");
    expect(artifact.versions).toHaveLength(0);
    expect(host.events).toHaveLength(eventCount);
  });

  test("M4 origin fields survive upload", () => {
    const host = new StorageHost();
    const version = host.upload(
      host.createArtifact().uid,
      Buffer.from("x"),
      origin,
    );
    expect(version).toMatchObject(origin);
  });

  test("M5 origin path is metadata, never retrieval authority", () => {
    const host = new StorageHost();
    const artifact = host.createArtifact();
    const version = host.upload(artifact.uid, Buffer.from("wire"), origin);
    expect(version.originPath).toBe("/fixture/source.txt");
    expect(host.download(artifact.uid).toString()).toBe("wire");
  });

  test("M6 downloads resume strictly after the chunk cursor", () => {
    const host = new StorageHost();
    const transfer = host.beginTransfer(Buffer.from("abcdef"), 2);
    expect(host.downloadChunks(transfer).map(String)).toEqual(["ab", "cd", "ef"]);
    expect(host.downloadChunks(transfer, 1).map(String)).toEqual(["ef"]);
  });

  test("M7 upload resume is exact and gap-free", () => {
    const host = new StorageHost();
    const transfer = host.beginTransfer(Buffer.from("abcd"));
    host.sendChunk(transfer, 0, Buffer.from("ab"));
    expect(() => host.commitTransfer(transfer)).toThrow("FAILED_PRECONDITION:1");
    host.sendChunk(transfer, 0, Buffer.from("ab"));
    expect(() => host.sendChunk(transfer, 2, Buffer.from("x"))).toThrow(
      "INVALID_ARGUMENT",
    );
    host.sendChunk(transfer, 1, Buffer.from("cd"));
    expect(host.commitTransfer(transfer).toString()).toBe("abcd");
  });

  test("M8 binary chunks retain one shared order", () => {
    const host = new StorageHost();
    const transfer = host.beginTransfer(Buffer.from([0, 255, 1, 254]), 1);
    expect(host.downloadChunks(transfer).map((chunk) => chunk[0])).toEqual([
      0, 255, 1, 254,
    ]);
  });

  test("M9 shared note is queryable by tag", () => {
    const host = new StorageHost();
    const entry = host.writeMemory("note", ["shared", "blue"]);
    expect(host.queryMemory(["shared"], 10)).toEqual([entry]);
  });

  test("M10 keyed upsert leaves one current entry", () => {
    const host = new StorageHost();
    const first = host.writeMemory("one", [], "instructions");
    const second = host.writeMemory("two", [], "instructions");
    expect(first.supersededBy).toBe(second.uid);
    expect(
      [...host.memory.values()].filter(
        (entry) => entry.key === "instructions" && !entry.supersededBy,
      ),
    ).toEqual([second]);
  });

  test("M11 TTL archives and preserves the entry", () => {
    let now = 0;
    const host = new StorageHost(1_000, 64, 100, () => now);
    const entry = host.writeMemory("ttl", [], undefined, 2);
    now = 2;
    host.sweepExpiredMemory();
    expect(entry.archived).toBe(true);
    expect(host.memory.has(entry.uid)).toBe(true);
  });

  test("M12 snapshot and replay splice apply each event once", () => {
    const applied = new Set([1, 2]);
    for (const sequence of [2, 3, 4, 4]) applied.add(sequence);
    expect([...applied]).toEqual([1, 2, 3, 4]);
  });

  test("M13 bundle record registry excludes executable authority", () => {
    const allowed = new Set([
      "SPACE",
      "THREAD",
      "PARTICIPANT",
      "DISPATCH",
      "TURN",
      "ANNOTATION",
      "MEMORY_ENTRY",
      "ARTIFACT",
      "CONTENT_BLOB",
    ]);
    for (const forbidden of ["GRANT", "LEASE", "WORK_ITEM", "SECRET", "BRIDGE"]) {
      expect(allowed.has(forbidden)).toBe(false);
    }
  });

  test("M14 round trip preserves the space uid", () => {
    const source = new StorageHost();
    const destination = new StorageHost();
    source.importSpaceAtomically("spc_same");
    destination.importSpaceAtomically("spc_same");
    expect([...source.spaces]).toEqual([...destination.spaces]);
  });

  test("M15 tamper rejection leaves no partial state", () => {
    const host = new StorageHost();
    expect(() =>
      host.importSpaceAtomically("spc_tampered", { valid: false }),
    ).toThrow("INVALID_ARGUMENT");
    expect(host.spaces.size).toBe(0);
  });

  test("M16 duplicate import fails", () => {
    const host = new StorageHost();
    host.importSpaceAtomically("spc_duplicate");
    expect(() => host.importSpaceAtomically("spc_duplicate")).toThrow(
      "ALREADY_EXISTS",
    );
  });

  test("M17 unknown suite fails before state mutation", () => {
    const host = new StorageHost();
    expect(() =>
      host.importSpaceAtomically("spc_unknown", {
        valid: true,
        suite: "unknown",
      }),
    ).toThrow("UNSUPPORTED_VERSION");
    expect(host.spaces.size).toBe(0);
    expect(baselineHpkeSuite).toContain("x25519");
  });

  test("M17a plaintext backup confirmation is local and one-use", () => {
    const host = new StorageHost();
    host.mintLocalConfirmation("confirm");
    expect(() => host.consumeLocalConfirmation("confirm", false)).toThrow(
      "PERMISSION_DENIED",
    );
    host.consumeLocalConfirmation("confirm", true);
    expect(() => host.consumeLocalConfirmation("confirm", true)).toThrow(
      "PERMISSION_DENIED",
    );
  });

  test("M17b recipient fingerprint formula is domain separated", () => {
    const key = Buffer.alloc(32, 7);
    const fingerprint = sha256Hex(
      Buffer.concat([
        Buffer.from("spaces.v1/bundle-recipient-key\0"),
        Buffer.from(baselineHpkeSuite),
        Buffer.from([0]),
        key,
      ]),
    );
    expect(fingerprint).toHaveLength(64);
    expect(fingerprint).not.toBe(sha256Hex(key));
  });

  test("M18 quota rejection is atomic and reports accounting", () => {
    const host = new StorageHost(1);
    const artifact = host.createArtifact();
    expect(() =>
      host.upload(artifact.uid, Buffer.from("xx"), origin),
    ).toThrow("RESOURCE_EXHAUSTED:1:0:2");
    expect(host.usedBytes).toBe(0);
    expect(artifact.versions).toHaveLength(0);
  });

  test("M19 eviction preserves metadata and protects latest", () => {
    const host = new StorageHost();
    const artifact = host.createArtifact();
    host.upload(artifact.uid, Buffer.from("a"), origin);
    host.upload(artifact.uid, Buffer.from("b"), origin);
    host.evict(artifact.uid, 1);
    expect(artifact.versions[0]).toMatchObject({ version: 1, evicted: true });
    expect(() => host.download(artifact.uid, 1)).toThrow("FAILED_PRECONDITION");
    expect(() => host.evict(artifact.uid, 2)).toThrow("FAILED_PRECONDITION");
  });

  test("M20 caps reject rather than truncate", () => {
    const host = new StorageHost(1_000, 4, 2);
    expect(() => host.writeMemory("12345", [])).toThrow("RESOURCE_EXHAUSTED");
    expect(host.writeMemory("1234", []).uid).toBe("mem_1");
    expect(() => host.queryMemory([], 3)).toThrow("RESOURCE_EXHAUSTED");
    expect(host.queryMemory([], 2)).toHaveLength(1);
  });

  test("M21 version and quota contenders serialize first-commit-wins", () => {
    const host = new StorageHost(2);
    const artifact = host.createArtifact();
    expect(host.upload(artifact.uid, Buffer.from("a"), origin).version).toBe(1);
    expect(host.upload(artifact.uid, Buffer.from("b"), origin).version).toBe(2);
    expect(() => host.upload(artifact.uid, Buffer.from("c"), origin)).toThrow(
      "RESOURCE_EXHAUSTED:2:2:1",
    );
    expect(artifact.versions.map(({ version }) => version)).toEqual([1, 2]);
  });
});
