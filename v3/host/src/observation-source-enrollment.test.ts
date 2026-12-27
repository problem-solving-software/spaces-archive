import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DurableObservationStore } from "./durable-observation-store.ts";

const uid = (prefix: string, n: number) => `${prefix}_000000000000700080000000${n.toString(16).padStart(8, "0")}`;

function fixture(allowed = true) {
  const directory = mkdtempSync(join(tmpdir(), "spaceskit-observation-enrollment-"));
  let next = 1;
  const store = new DurableObservationStore({
    path: join(directory, "observations.sqlite"), assertExclusiveHostOwnership: () => {},
    uid: prefix => uid(prefix, next++), authorizeSourceMutation: () => allowed,
  });
  return { directory, store, minted: () => next - 1 };
}

describe("observation source enrollment", () => {
  test("atomically reuses one source across repeated calls", async () => {
    const f = fixture();
    const owner = uid("pri", 1);
    const results = await Promise.all(Array.from({ length: 12 }, () => Promise.resolve(f.store.ensureSource(owner, "claude"))));
    expect(new Set(results.map(result => result.observationSourceUid)).size).toBe(1);
    expect(f.store.activeSources(owner)).toHaveLength(1);
    f.store.close(); rmSync(f.directory, { recursive: true, force: true });
  });

  test("authorization denial has no read, mint, or mutation effect", () => {
    const f = fixture(false);
    const owner = uid("pri", 1);
    expect(() => f.store.ensureSource(owner, "claude")).toThrow("unauthorized");
    expect(() => f.store.setSourceDisabled(owner, "claude")).toThrow("unauthorized");
    expect(() => f.store.activeSources(owner)).toThrow("unauthorized");
    expect(f.minted()).toBe(0);
    f.store.close(); rmSync(f.directory, { recursive: true, force: true });
  });

  test("queries and disables only the exact owner/provider", () => {
    const f = fixture();
    const owner = uid("pri", 1);
    const other = uid("pri", 2);
    const source = f.store.ensureSource(owner, "claude");
    f.store.ensureSource(other, "claude");
    expect(f.store.activeSources(owner)).toEqual([source]);
    expect(f.store.setSourceDisabled(other, "codex")).toBeUndefined();
    expect(f.store.setSourceDisabled(owner, "claude")).toMatchObject({
      observationSourceUid: source.observationSourceUid, ownerPrincipalUid: owner,
      providerRef: "claude", revoked: true,
    });
    expect(f.store.setSourceDisabled(owner, "claude")).toBeUndefined();
    expect(f.store.activeSources(owner)).toEqual([]);
    f.store.close(); rmSync(f.directory, { recursive: true, force: true });
  });

  test("reenabling after disable mints a fresh source UID", () => {
    const f = fixture();
    const owner = uid("pri", 1);
    const first = f.store.ensureSource(owner, "claude");
    f.store.setSourceDisabled(owner, "claude");
    const second = f.store.ensureSource(owner, "claude");
    expect(second.observationSourceUid).not.toBe(first.observationSourceUid);
    f.store.close(); rmSync(f.directory, { recursive: true, force: true });
  });

  test("refuses ambiguous legacy active rows", () => {
    const f = fixture();
    const owner = uid("pri", 1);
    f.store.registerSource(owner, "claude");
    f.store.registerSource(owner, "claude");
    expect(() => f.store.ensureSource(owner, "claude")).toThrow("ambiguous");
    expect(() => f.store.setSourceDisabled(owner, "claude")).toThrow("ambiguous");
    f.store.close(); rmSync(f.directory, { recursive: true, force: true });
  });
});
