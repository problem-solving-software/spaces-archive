import { afterEach, describe, expect, test } from "bun:test";
import { openSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  canonicalizeGeneratedSchema,
  nativeChild,
  validateObservationPair,
  verifyCompatibilityArtifact,
} from "./inspect-local-codex.ts";
import { encodeCompatibilityArtifact } from "../src/codex-compatibility-artifact.ts";

const body = new TextEncoder().encode("{}");
const observation = (value: Uint8Array) => ({ version: "codex-cli 0.149.0", bodies: [value, value, value, value, value, value] as unknown as [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array] });
const tempFiles: string[] = [];
afterEach(() => { for (const path of tempFiles.splice(0)) { try { unlinkSync(path); } catch {} } });
function child(stdout = "", stderr = "") { const open = (suffix: string, value: string) => { const path = join("/tmp", `inspect-local-${process.pid}-${Date.now()}-${Math.random()}-${suffix}`); writeFileSync(path, value); tempFiles.push(path); return openSync(path, "r"); }; return { handle: {}, stdin: open("in", ""), stdout: open("out", stdout), stderr: open("err", stderr) }; }
function fakeAddon(wait: () => unknown) { const calls: string[] = []; return { calls, value: { terminate: () => { calls.push("terminate"); return 0; }, wait } }; }

describe("local Codex inspection", () => {
  test("rejects same-version observations with different canonical body digests", () => {
    expect(() => validateObservationPair(observation(body), observation(new TextEncoder().encode('{"x":1}')))).toThrow("OBSERVATIONS_MISMATCH");
  });

  test("canonicalizes pretty generated JSON before artifact encoding", () => {
    const pretty = new TextEncoder().encode('{\n  "b": 2,\n  "a": 1\n}');
    const canonical = canonicalizeGeneratedSchema(pretty);
    expect(new TextDecoder().decode(canonical)).toBe('{"a":1,"b":2}');
    const seal = new Uint8Array(60);
    const obs = { version: "codex-cli 0.149.0", candidateSeal: seal,
      bodies: [canonical, canonical, canonical, canonical, canonical, canonical] as any };
    expect(encodeCompatibilityArtifact([obs, obs]).byteLength).toBeGreaterThan(0);
  });

  test("verifies a complete artifact and returns bounded development summary", () => {
    const seal = new Uint8Array(60);
    const obs = { version: "codex-cli 0.149.0", candidateSeal: seal,
      bodies: [body, body, body, body, body, body] as any };
    const bytes = encodeCompatibilityArtifact([obs, obs]);
    const summary = verifyCompatibilityArtifact(bytes);
    expect(summary.version).toBe("codex-cli 0.149.0");
    expect(summary.body_digests).toHaveLength(6);
    expect(summary.label_development_only).toBe(true);
  });

  test("rejects divergent version/seal and malformed SPCD bytes", () => {
    const seal = new Uint8Array(60);
    const obs = { version: "codex-cli 0.149.0", candidateSeal: seal,
      bodies: [body, body, body, body, body, body] as any };
    const divergent = { ...obs, version: "codex-cli 0.150.0" };
    expect(() => encodeCompatibilityArtifact([obs, divergent])).toThrow("OBSERVATIONS_MISMATCH");
    const otherSeal = new Uint8Array(60); otherSeal[0] = 1;
    expect(() => encodeCompatibilityArtifact([obs, { ...obs, candidateSeal: otherSeal }])).toThrow("OBSERVATIONS_MISMATCH");
    expect(() => verifyCompatibilityArtifact(new Uint8Array([0x53, 0x50, 0x43, 0x44]))).toThrow();
  });

  test("preserves settled status/audited rejection without stale termination", async () => {
    const bad = fakeAddon(async () => ({ exited: false, code: 0, signal: 9 }));
    await expect(nativeChild(bad.value as any, child())).rejects.toThrow("CHILD_STATUS_INVALID");
    expect(bad.calls).toEqual([]);
    const cause = Object.assign(new Error("native"), { code: "SPAWN_RESULT_INVALID" });
    const audited = fakeAddon(() => Promise.reject(cause));
    await expect(nativeChild(audited.value as any, child())).rejects.toMatchObject({ code: "SPAWN_RESULT_INVALID", cause });
    expect(audited.calls).toEqual([]);
  });

  test("accepts zero-exit children with nonempty stderr after draining it", async () => {
    const recorded = fakeAddon(async () => ({ exited: true, code: 0, signal: 0 }));
    await expect(nativeChild(recorded.value as any, child("", "warning"))).resolves.toMatchObject({ stdout: new Uint8Array() });
    expect(recorded.calls).toEqual([]);
  });

  test("rejects stderr overflow while preserving settled wait", async () => {
    const recorded = fakeAddon(async () => ({ exited: true, code: 0, signal: 0 }));
    await expect(nativeChild(recorded.value as any, child("", "x".repeat(65537)))).rejects.toThrow("CHILD_OUTPUT_LIMIT_EXCEEDED");
    expect(recorded.calls).toEqual([]);
  });

  test("terminates unknown rejection and preserves synchronous wait cause", async () => {
    const unknown = fakeAddon(() => Promise.reject(new Error("unknown")));
    await expect(nativeChild(unknown.value as any, child())).rejects.toThrow("unknown");
    expect(unknown.calls).toEqual(["terminate"]);
    const sync = fakeAddon(() => { throw new Error("sync-wait"); });
    await expect(nativeChild(sync.value as any, child())).rejects.toThrow("sync-wait");
    expect(sync.calls).toEqual(["terminate"]);
  });

  test("terminates once on pending reader overflow and awaits the same wait", async () => {
    let resolveWait!: (status: unknown) => void;
    const pending = fakeAddon(() => new Promise((resolve) => { resolveWait = resolve; }));
    pending.value.terminate = () => { pending.calls.push("terminate"); resolveWait({ exited: true, code: 137, signal: 0 }); return 0; };
    await expect(nativeChild(pending.value as any, child("x".repeat(4097)), 4096)).rejects.toThrow("CHILD_OUTPUT_LIMIT_EXCEEDED");
    expect(pending.calls).toEqual(["terminate"]);
  });
});
