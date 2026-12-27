import { describe, expect, test } from "bun:test";

import { NativeHostBridgeError } from "./native-host-bridge.ts";
import {
  NativeHostWorkerRelay,
  NativeWorkerAbsenceError,
  NativeWorkerForceCleanupError,
} from "./native-host-worker-relay.ts";
import { WorkerLaunchProfile } from "./worker-launch-profile.ts";
import {
  decodeInstalledCodexSeal,
  installedCodexSealSha256,
} from "../../shared/ts/installed-codex-seal.ts";

describe("native Host Worker relay forced cleanup", () => {
  test("uses the immutable admitted seal without re-reading operation 19", async () => {
    const admitted = new Uint8Array(60);
    admitted.fill(3, 0, 20);
    const startDigests: Uint8Array[] = [];
    const relay = new NativeHostWorkerRelay({
      codexPreflight() {
        throw new Error("operation 19 must not be read during dispatch");
      },
      workerStart(_generation, _body, _profile, digest) {
        startDigests.push(Uint8Array.from(digest!));
        return Uint8Array.of(1);
      },
      workerAdvance() { return Uint8Array.of(1); },
      workerInterrupt() { return Uint8Array.of(1); },
      workerFinish() { return new Uint8Array(); },
      workerAbort() { return new Uint8Array(); },
    }, admitted);

    const first = await relay.installedCodexSeal();
    admitted[0] = 9;
    first[1] = 8;
    const cached = await relay.installedCodexSeal();
    expect(cached).toEqual(new Uint8Array(60).fill(3, 0, 20));
    const digest = installedCodexSealSha256(cached);
    await relay.start(
      1n,
      Uint8Array.of(1),
      WorkerLaunchProfile.CODEX_PERSISTENT_DEFAULT_V1,
      { provider: "openai.codex-app-server", sha256: digest },
    );
    expect(startDigests).toEqual([digest]);
  });

  test("derives the installed Codex seal from the same native bridge session", async () => {
    const startDigests: Uint8Array[] = [];
    const relay = new NativeHostWorkerRelay({
      codexPreflight() {
        return {
          canonicalExecutablePath: "/Applications/Codex.app/Contents/MacOS/codex",
          signingIdentifier: "com.openai.codex",
          teamIdentifier: "TEAM000000",
          hardenedRuntime: true,
          version: "codex-cli 0.148.0-alpha.15",
          schemaSha256: new Uint8Array(32).fill(1),
          v2SchemaSha256: new Uint8Array(32).fill(2),
          cdHash: new Uint8Array(20).fill(3),
          device: 4n,
          inode: 5n,
          size: 6n,
          modificationTimeSeconds: 7n,
          modificationTimeNanoseconds: 8,
        };
      },
      workerStart(_generation, _body, _launchProfile, sealSha256) {
        startDigests.push(Uint8Array.from(sealSha256!));
        return Uint8Array.of(1);
      },
      workerAdvance() { return Uint8Array.of(1); },
      workerInterrupt() { return Uint8Array.of(1); },
      workerFinish() { return new Uint8Array(); },
      workerAbort() { return new Uint8Array(); },
    });

    const seal = await relay.installedCodexSeal();
    expect(decodeInstalledCodexSeal(seal)).toEqual({
      cdHash: new Uint8Array(20).fill(3),
      device: 4n,
      inode: 5n,
      size: 6n,
      modificationTimeSeconds: 7n,
      modificationTimeNanoseconds: 8n,
    });
    const digest = installedCodexSealSha256(seal);
    await relay.start(
      4n,
      Uint8Array.of(1),
      WorkerLaunchProfile.CODEX_PERSISTENT_DEFAULT_V1,
      { provider: "openai.codex-app-server", sha256: digest },
    );
    expect(startDigests).toEqual([digest]);
  });

  test("carries the closed launch profile with the generation start", async () => {
    const starts: Array<[
      bigint,
      WorkerLaunchProfile | undefined,
      Uint8Array | undefined,
    ]> = [];
    const relay = new NativeHostWorkerRelay({
      workerStart(generation, _body, launchProfile, sealSha256) {
        starts.push([generation, launchProfile, sealSha256]);
        return Uint8Array.of(1);
      },
      workerAdvance() { return Uint8Array.of(1); },
      workerInterrupt() { return Uint8Array.of(1); },
      workerFinish() { return new Uint8Array(); },
      workerAbort() { return new Uint8Array(); },
    });
    await relay.start(
      4n,
      Uint8Array.of(1),
      WorkerLaunchProfile.CODEX_PERSISTENT_DEFAULT_V1,
      { provider: "openai.codex-app-server", sha256: new Uint8Array(32).fill(9) },
    );
    expect(starts).toEqual([[
      4n,
      WorkerLaunchProfile.CODEX_PERSISTENT_DEFAULT_V1,
      new Uint8Array(32).fill(9),
    ]]);
  });

  test("accepts only an exact trusted absence proof for an inactive generation", async () => {
    const queries: bigint[] = [];
    const relay = new NativeHostWorkerRelay({
      workerStart() { return Uint8Array.of(1); },
      workerAdvance() { throw new Error("crashed"); },
      workerInterrupt() { return Uint8Array.of(1); },
      workerFinish() { return new Uint8Array(); },
      workerAbort() { return new Uint8Array(); },
      workerProveAbsence(generation) {
        queries.push(generation);
        const proof = new Uint8Array(8);
        new DataView(proof.buffer).setBigUint64(0, generation, false);
        return proof;
      },
    });

    relay.start(6n, Uint8Array.of(1));
    await expect(relay.proveAbsence(6n)).rejects.toThrow("STILL_ACTIVE");
    await expect(relay.advance(6n, Uint8Array.of(2))).rejects.toThrow("crashed");
    expect(await relay.proveAbsence(6n)).toMatchObject({ workerGeneration: 6n });
    expect(await relay.proveAbsence(6n)).toMatchObject({ workerGeneration: 6n });
    expect(await relay.proveAbsence(7n)).toMatchObject({ workerGeneration: 7n });
    expect(queries).toEqual([6n, 7n]);
    expect(() => relay.start(6n, Uint8Array.of(3))).toThrow("WORKER_GENERATION_REUSE");
  });

  test("fails closed on unavailable, changed, or retryably failing absence queries", async () => {
    const bridge = {
      workerStart() { return Uint8Array.of(1); },
      workerAdvance() { return Uint8Array.of(1); },
      workerInterrupt() { return Uint8Array.of(1); },
      workerFinish() { return new Uint8Array(); },
      workerAbort() { return new Uint8Array(); },
    };
    try {
      await new NativeHostWorkerRelay(bridge).proveAbsence(7n);
      throw new Error("expected unavailable absence capability");
    } catch (error) {
      expect(error).toBeInstanceOf(NativeWorkerAbsenceError);
      expect((error as NativeWorkerAbsenceError).retryableAbsence).toBe(true);
    }
    await expect(new NativeHostWorkerRelay({
      ...bridge,
      workerProveAbsence() { return new Uint8Array(8); },
    }).proveAbsence(7n)).rejects.toThrow("WORKER_ABSENCE_PROOF_MISMATCH");
    for (const invalid of [0n, -1n, 1n << 64n]) {
      await expect(new NativeHostWorkerRelay(bridge).proveAbsence(invalid))
        .rejects.toThrow("generation is invalid");
    }
    for (const changed of [
      new Uint8Array(7),
      new Uint8Array(9),
      Uint8Array.of(7, 0, 0, 0, 0, 0, 0, 0),
    ]) {
      await expect(new NativeHostWorkerRelay({
        ...bridge,
        workerProveAbsence() { return changed; },
      }).proveAbsence(7n)).rejects.toThrow("WORKER_ABSENCE_PROOF_MISMATCH");
    }
    const retryable = new NativeHostWorkerRelay({
      ...bridge,
      workerProveAbsence() { throw new NativeHostBridgeError("unavailable"); },
    });
    try {
      await retryable.proveAbsence(7n);
      throw new Error("expected absence query failure");
    } catch (error) {
      expect(error).toBeInstanceOf(NativeWorkerAbsenceError);
      expect((error as NativeWorkerAbsenceError).retryableAbsence).toBe(true);
    }
  });

  test("retains an active generation when abort delivery fails so retry reissues it", async () => {
    let attempts = 0;
    const relay = new NativeHostWorkerRelay({
      workerStart() { return Uint8Array.of(1); },
      workerAdvance() { return Uint8Array.of(1); },
      workerInterrupt() { return Uint8Array.of(1); },
      workerFinish() { return new Uint8Array(); },
      workerAbort() {
        attempts += 1;
        if (attempts === 1) throw new NativeHostBridgeError("unavailable");
        return new Uint8Array();
      },
      workerProveAbsence(generation) {
        const proof = new Uint8Array(8);
        new DataView(proof.buffer).setBigUint64(0, generation, false);
        return proof;
      },
    });

    relay.start(17n, Uint8Array.of(1));
    expect(() => relay.abort(17n, Uint8Array.of(2))).toThrow("unavailable");
    await expect(relay.proveAbsence(17n)).rejects.toThrow("STILL_ACTIVE");
    expect(relay.abort(17n, Uint8Array.of(2))).toEqual(new Uint8Array());
    expect(await relay.proveAbsence(17n)).toMatchObject({
      workerGeneration: 17n,
    });
    expect(attempts).toBe(2);
  });

  test("returns structured trusted proof, fences the generation, and replays exactly", async () => {
    const digest = Uint8Array.from({ length: 32 }, (_, index) => index);
    const calls: string[] = [];
    const relay = new NativeHostWorkerRelay({
      workerStart(generation) {
        calls.push(`start:${generation}`);
        return Uint8Array.of(1);
      },
      workerAdvance() { return Uint8Array.of(1); },
      workerInterrupt() { return Uint8Array.of(1); },
      workerFinish() { return new Uint8Array(); },
      workerAbort() { return new Uint8Array(); },
      workerForceCleanup(generation, interruptionSha256) {
        calls.push(`force:${generation}`);
        return forceBody(generation, interruptionSha256);
      },
    });

    relay.start(7n, Uint8Array.of(1));
    const proof = await relay.forceCleanup(7n, digest);
    expect(proof).toEqual({
      generation: 7n,
      interruptionSha256: digest,
      processGroupReaped: true,
    });
    expect(await relay.forceCleanup(7n, digest)).toEqual(proof);
    expect(relay.abort(7n, Uint8Array.of(2))).toEqual(new Uint8Array());
    expect(calls).toEqual(["start:7", "force:7"]);

    relay.start(8n, Uint8Array.of(3));
    expect(await relay.forceCleanup(7n, digest)).toEqual(proof);
    expect(await relay.advance(8n, Uint8Array.of(4))).toEqual(Uint8Array.of(1));
  });

  test("rejects changed, malformed, and untrusted proof without fencing", async () => {
    const digest = new Uint8Array(32);
    let mismatch = true;
    const relay = new NativeHostWorkerRelay({
      workerStart() { return Uint8Array.of(1); },
      workerAdvance() { return Uint8Array.of(1); },
      workerInterrupt() { return Uint8Array.of(1); },
      workerFinish() { return new Uint8Array(); },
      workerAbort() { return new Uint8Array(); },
      workerForceCleanup(generation, interruptionSha256) {
        return mismatch
          ? new Uint8Array(40)
          : forceBody(generation, interruptionSha256);
      },
    });

    relay.start(9n, Uint8Array.of(1));
    await expect(relay.forceCleanup(9n, digest.slice(1)))
      .rejects.toThrow("WORKER_FORCE_CLEANUP_DIGEST_INVALID");
    await expect(relay.forceCleanup(9n, digest))
      .rejects.toThrow("WORKER_FORCE_CLEANUP_PROOF_MISMATCH");
    mismatch = false;
    expect(await relay.forceCleanup(9n, digest)).toMatchObject({
      generation: 9n,
      processGroupReaped: true,
    });
  });

  test("recovers an exact native proof without fabricating an active generation", async () => {
    const digest = new Uint8Array(32).fill(0x5a);
    let queries = 0;
    const relay = new NativeHostWorkerRelay({
      workerStart() { return Uint8Array.of(1); },
      workerAdvance() { return Uint8Array.of(1); },
      workerInterrupt() { return Uint8Array.of(1); },
      workerFinish() { return new Uint8Array(); },
      workerAbort() { return new Uint8Array(); },
      workerForceCleanup(generation, interruptionSha256) {
        queries += 1;
        return forceBody(generation, interruptionSha256);
      },
    });

    expect(await relay.forceCleanup(41n, digest)).toMatchObject({
      generation: 41n,
      processGroupReaped: true,
    });
    expect(await relay.forceCleanup(41n, digest)).toMatchObject({ generation: 41n });
    expect(queries).toBe(1);
  });

  test("classifies missing receipts as permanent and unavailable queries as retryable", async () => {
    const digest = new Uint8Array(32).fill(0x6b);
    for (const [kind, retryable] of [
      ["invalid", false],
      ["unavailable", true],
    ] as const) {
      const relay = new NativeHostWorkerRelay({
        workerStart() { return Uint8Array.of(1); },
        workerAdvance() { return Uint8Array.of(1); },
        workerInterrupt() { return Uint8Array.of(1); },
        workerFinish() { return new Uint8Array(); },
        workerAbort() { return new Uint8Array(); },
        workerForceCleanup() { throw new NativeHostBridgeError(kind); },
      });

      try {
        await relay.forceCleanup(42n, digest);
        throw new Error("expected recovery query failure");
      } catch (error) {
        expect(error).toBeInstanceOf(NativeWorkerForceCleanupError);
        expect((error as NativeWorkerForceCleanupError).retryableForceCleanup).toBe(retryable);
      }
    }
  });

  test("generic generation teardown rejects a changed proof without clearing authority", async () => {
    const digest = new Uint8Array(32).fill(0x73);
    let changed = true;
    const relay = new NativeHostWorkerRelay({
      workerStart() {
        return Uint8Array.of(1);
      },
      workerAdvance() {
        return Uint8Array.of(2);
      },
      workerInterrupt() {
        return Uint8Array.of(3);
      },
      workerFinish() {
        return new Uint8Array();
      },
      workerAbort() {
        return new Uint8Array();
      },
      workerRecoverySuccessorTeardown(generation, requestSha256) {
        return changed
          ? new Uint8Array(40)
          : forceBody(generation, requestSha256);
      },
    });

    await relay.start(43n, Uint8Array.of(1));
    await expect(relay.teardownGeneration(43n, digest))
      .rejects.toThrow("PROOF_MISMATCH");
    expect(await relay.advance(43n, Uint8Array.of(2)))
      .toEqual(Uint8Array.of(2));
    changed = false;
    expect(await relay.teardownGeneration(43n, digest)).toMatchObject({
      workerGeneration: 43n,
      teardownRequestSha256: digest,
    });
  });
});

function forceBody(generation: bigint, digest: Uint8Array): Uint8Array {
  const result = new Uint8Array(40);
  new DataView(result.buffer).setBigUint64(0, generation, false);
  result.set(digest, 8);
  return result;
}
