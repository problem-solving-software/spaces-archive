import { afterEach, describe, expect, test } from "bun:test";
import { openSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  runVerifiedInstalledCodexDiscovery,
  VerifiedCodexDiscoveryError,
  type VerifiedCodexDiscoveryAddon,
  type VerifiedCodexDiscoveryWaitStatus,
} from "./verified-codex-discovery.ts";
import type { InstalledCodexSealedIdentity } from "./installed-codex-seal.ts";

const temporaryPaths: string[] = [];
let counter = 0;

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map((path) => rm(path, { force: true })));
});

function temporaryFile(bytes: string): number {
  const path = join(
    Bun.env.TMPDIR ?? "/tmp",
    `verified-discovery-${process.pid}-${counter++}`,
  );
  writeFileSync(path, bytes);
  temporaryPaths.push(path);
  return openSync(path, "r+");
}

function result(stdout = "", stderr = "") {
  return {
    handle: {},
    stdin: temporaryFile(""),
    stdout: temporaryFile(stdout),
    stderr: temporaryFile(stderr),
  };
}

const identity: InstalledCodexSealedIdentity = {
  cdhash: new Uint8Array(20).fill(0xa5),
  device: 18446744073709551615n,
  inode: 9007199254740993n,
  size: 9007199254740995n,
  modificationSeconds: 9007199254740997n,
  modificationNanoseconds: 999999999n,
};

interface RecordedCall {
  readonly identity: unknown;
}

function recordingAddon(
  versionResult = () => result("codex-cli 0.148.0-alpha.15\n"),
  schemaResult = () => result("schema complete\n"),
): {
  readonly addon: VerifiedCodexDiscoveryAddon;
  readonly versionCalls: RecordedCall[];
  readonly schemaCalls: RecordedCall[];
  readonly lifecycle: string[];
} {
  const versionCalls: RecordedCall[] = [];
  const schemaCalls: RecordedCall[] = [];
  const lifecycle: string[] = [];
  return {
    versionCalls,
    schemaCalls,
    lifecycle,
    addon: {
      spawnVerifiedInstalledCodex() {
        throw new Error("provider export is not used by discovery");
      },
      spawnVerifiedInstalledCodexVersion(request) {
        versionCalls.push(request);
        return versionResult();
      },
      spawnVerifiedInstalledCodexSchema(request) {
        schemaCalls.push(request);
        return schemaResult();
      },
      interrupt: () => 0,
      terminate: () => {
        lifecycle.push("terminate");
        return 0;
      },
      closeEnrollmentMainOutput: () => 0,
      async wait() {
        lifecycle.push("wait");
        return schemaCalls.length === 0
          ? { exited: true, code: 0, signal: 0 }
          : {
              exited: true, code: 0, signal: 0,
              schema: new TextEncoder().encode("{}"),
              v2Schema: new TextEncoder().encode("{}"),
              clientRequests: new TextEncoder().encode("{}"),
              clientNotifications: new TextEncoder().encode("{}"),
            };
      },
    },
  };
}

describe("verified installed Codex discovery wrapper", () => {
  test("selects the closed version export and carries only the exact seal", async () => {
    const recorded = recordingAddon();
    const observed = await runVerifiedInstalledCodexDiscovery({
      mode: "version",
      identity,
      addon: recorded.addon,
    });

    expect(new TextDecoder().decode(observed.stdout)).toBe("codex-cli 0.148.0-alpha.15\n");
    expect(observed.exitCode).toBe(0);
    expect(recorded.schemaCalls).toEqual([]);
    expect(recorded.versionCalls).toHaveLength(1);
    expect(Object.keys(recorded.versionCalls[0]!).sort()).toEqual(["identity"]);
    expect(recorded.versionCalls[0]!.identity).toEqual({
      cdhash: identity.cdhash,
      device: "18446744073709551615",
      inode: "9007199254740993",
      size: "9007199254740995",
      modificationSeconds: "9007199254740997",
      modificationNanoseconds: "999999999",
    });
    expect(recorded.lifecycle).toEqual(["wait"]);
  });

  test("selects the distinct schema export without forwarding a native mode field", async () => {
    const recorded = recordingAddon();
    const observed = await runVerifiedInstalledCodexDiscovery({
      mode: "schema",
      identity,
      addon: recorded.addon,
    });
    expect(recorded.versionCalls).toEqual([]);
    expect(recorded.schemaCalls).toHaveLength(1);
    expect(JSON.stringify(recorded.schemaCalls[0])).not.toContain("mode");
    expect(new TextDecoder().decode(observed.clientRequests!)).toBe("{}");
  });

  test("returns bounded stdout and stderr only after the exact reap", async () => {
    const recorded = recordingAddon(
      () => result("version\n", "warning\n"),
    );
    const observed = await runVerifiedInstalledCodexDiscovery({
      mode: "version",
      identity,
      addon: recorded.addon,
    });
    expect(new TextDecoder().decode(observed.stdout)).toBe("version\n");
    expect(new TextDecoder().decode(observed.stderr)).toBe("warning\n");
    expect(recorded.lifecycle).toEqual(["wait"]);
  });

  test("preserves the reader failure after the native wait has already settled", async () => {
    const recorded = recordingAddon(
      () => result("x".repeat(513)),
    );
    await expect(runVerifiedInstalledCodexDiscovery({
      mode: "version",
      identity,
      addon: recorded.addon,
    })).rejects.toMatchObject({ code: "VERIFIED_DISCOVERY_STDOUT_LIMIT_EXCEEDED" });
    expect(recorded.lifecycle).toEqual(["wait"]);
  });

  test("terminates and awaits the same wait when output overflows while pending", async () => {
    const recorded = recordingAddon(() => result("x".repeat(513)));
    let resolveWait!: (status: VerifiedCodexDiscoveryWaitStatus) => void;
    recorded.addon.wait = () => {
      recorded.lifecycle.push("wait");
      return new Promise((resolve) => { resolveWait = resolve; });
    };
    recorded.addon.terminate = () => {
      recorded.lifecycle.push("terminate");
      resolveWait({ exited: true, code: 137, signal: 0 });
      return 0;
    };
    await expect(runVerifiedInstalledCodexDiscovery({
      mode: "version", identity, addon: recorded.addon,
    })).rejects.toMatchObject({ code: "VERIFIED_DISCOVERY_STDOUT_LIMIT_EXCEEDED" });
    expect(recorded.lifecycle).toEqual(["wait", "terminate"]);
  });

  test("reports an already-reaped signalled child without a stale-handle terminate", async () => {
    const recorded = recordingAddon();
    recorded.addon.wait = async () => {
      recorded.lifecycle.push("wait");
      return { exited: false, code: 0, signal: 9 };
    };
    await expect(runVerifiedInstalledCodexDiscovery({
      mode: "version",
      identity,
      addon: recorded.addon,
    })).rejects.toMatchObject({ code: "VERIFIED_DISCOVERY_WAIT_STATUS_INVALID" });
    expect(recorded.lifecycle).toEqual(["wait"]);
  });

  test("preserves an audited post-reap native rejection without terminating", async () => {
    const recorded = recordingAddon();
    recorded.addon.wait = () => {
      recorded.lifecycle.push("wait");
      return Promise.reject(Object.assign(new Error("hidden"), {
        code: "SPAWN_RESULT_INVALID",
      }));
    };
    await expect(runVerifiedInstalledCodexDiscovery({
      mode: "version", identity, addon: recorded.addon,
    })).rejects.toMatchObject({ code: "SPAWN_RESULT_INVALID" });
    expect(recorded.lifecycle).toEqual(["wait"]);
  });

  test("preserves each audited rejection cause identity after the wait", async () => {
    for (const code of ["SPAWN_SCHEMA_EVIDENCE_INVALID", "SPAWN_RESULT_INVALID"] as const) {
      const recorded = recordingAddon();
      const cause = Object.assign(new Error("private"), { code });
      recorded.addon.wait = () => {
        recorded.lifecycle.push("wait");
        return Promise.reject(cause);
      };
      try {
        await runVerifiedInstalledCodexDiscovery({ mode: "version", identity, addon: recorded.addon });
        throw new Error("expected rejection");
      } catch (error) {
        expect(error).toMatchObject({ code });
        expect((error as { cause?: unknown }).cause).toBe(cause);
      }
      expect(recorded.lifecycle).toEqual(["wait"]);
    }
  });

  test("does not treat unknown or inherited codes as an authoritative reap", async () => {
    for (const makeError of [
      () => Object.assign(new Error("unknown"), { code: "SPAWN_OTHER" }),
      () => Object.assign(Object.create({ code: "SPAWN_RESULT_INVALID" }), { message: "inherited" }),
      () => { const e = new Error("getter"); Object.defineProperty(e, "code", { get: () => "SPAWN_RESULT_INVALID" }); return e; },
      () => new Proxy(Object.assign(new Error("proxy"), { code: "SPAWN_RESULT_INVALID" }), {
        getOwnPropertyDescriptor() { throw new Error("trap"); },
      }),
    ]) {
      const recorded = recordingAddon();
      recorded.addon.wait = () => {
        recorded.lifecycle.push("wait");
        return Promise.reject(makeError());
      };
      await expect(runVerifiedInstalledCodexDiscovery({ mode: "version", identity, addon: recorded.addon }))
        .rejects.toMatchObject({ code: "VERIFIED_DISCOVERY_CLEANUP_FAILED" });
      expect(recorded.lifecycle).toEqual(["wait", "terminate"]);
    }
  });

  test("reads an audited native rejection code exactly once", async () => {
    const recorded = recordingAddon();
    let reads = 0;
    const cause = new Proxy(new Error("private"), {
      getOwnPropertyDescriptor(target, property) {
        if (property === "code") {
          reads += 1;
          return { configurable: true, enumerable: true, writable: false, value: "SPAWN_RESULT_INVALID" };
        }
        return Object.getOwnPropertyDescriptor(target, property);
      },
    });
    recorded.addon.wait = () => {
      recorded.lifecycle.push("wait");
      return Promise.reject(cause);
    };
    await expect(runVerifiedInstalledCodexDiscovery({ mode: "version", identity, addon: recorded.addon }))
      .rejects.toMatchObject({ code: "SPAWN_RESULT_INVALID", cause });
    expect(reads).toBe(1);
    expect(recorded.lifecycle).toEqual(["wait"]);
  });

  test("rejects a malformed seal before reaching either native export", async () => {
    const recorded = recordingAddon();
    await expect(runVerifiedInstalledCodexDiscovery({
      mode: "version",
      identity: { ...identity, modificationNanoseconds: 1_000_000_000n },
      addon: recorded.addon,
    })).rejects.toBeInstanceOf(VerifiedCodexDiscoveryError);
    expect(recorded.versionCalls).toEqual([]);
    expect(recorded.schemaCalls).toEqual([]);
  });

  test("rejects an unknown wrapper mode instead of treating it as schema", async () => {
    const recorded = recordingAddon();
    await expect(runVerifiedInstalledCodexDiscovery({
      mode: "other" as "version",
      identity,
      addon: recorded.addon,
    })).rejects.toMatchObject({ code: "VERIFIED_DISCOVERY_MODE_INVALID" });
    expect(recorded.versionCalls).toEqual([]);
    expect(recorded.schemaCalls).toEqual([]);
  });

  test("fails closed when either discovery export is absent", async () => {
    const recorded = recordingAddon();
    delete (recorded.addon as Partial<VerifiedCodexDiscoveryAddon>)
      .spawnVerifiedInstalledCodexSchema;
    await expect(runVerifiedInstalledCodexDiscovery({
      mode: "version",
      identity,
      addon: recorded.addon,
    })).rejects.toMatchObject({ code: "VERIFIED_DISCOVERY_ADDON_MALFORMED" });
  });

  test("accepts the shared production module with both Claude account probes", async () => {
    const recorded = recordingAddon();
    const addon = {
      ...recorded.addon,
      spawnVerifiedInstalledClaudeCode() {
        throw new Error("Codex discovery must not invoke Claude");
      },
      spawnVerifiedInstalledClaudeCodeAccountProbe() {
        throw new Error("Codex discovery must not invoke Claude account probe");
      },
      spawnVerifiedInstalledClaudeCodeLocalAccountProbe() {
        throw new Error("Codex discovery must not invoke Claude local account probe");
      },
    };
    await runVerifiedInstalledCodexDiscovery({ mode: "version", identity, addon });
    expect(recorded.versionCalls).toHaveLength(1);
  });

  test.each([
    { spawnVerifiedInstalledClaudeCodeLogin() {} },
    { takeClaudeCodeBrowserRequest() {} },
    { spawnVerifiedInstalledClaudeCode: true },
    { spawnVerifiedInstalledClaudeCodeAccountProbe: true },
    { spawnVerifiedInstalledClaudeCode() {} },
    { spawnVerifiedInstalledClaudeCodeAccountProbe() {} },
    {
      spawnVerifiedInstalledClaudeCode() {},
      spawnVerifiedInstalledClaudeCodeAccountProbe: true,
    },
    {
      spawnVerifiedInstalledClaudeCode: true,
      spawnVerifiedInstalledClaudeCodeAccountProbe() {},
    },
    // One account source's probe without the other is an incomplete account group.
    {
      spawnVerifiedInstalledClaudeCode() {},
      spawnVerifiedInstalledClaudeCodeAccountProbe() {},
    },
    {
      spawnVerifiedInstalledClaudeCode() {},
      spawnVerifiedInstalledClaudeCodeLocalAccountProbe() {},
    },
    { arbitrarySpawn() {} },
  ])("rejects malformed or unknown additional exports", async (extra) => {
    const recorded = recordingAddon();
    await expect(runVerifiedInstalledCodexDiscovery({
      mode: "version", identity, addon: { ...recorded.addon, ...extra },
    })).rejects.toMatchObject({ code: "VERIFIED_DISCOVERY_ADDON_MALFORMED" });
    expect(recorded.versionCalls).toHaveLength(0);
  });
  test("accepts only the complete native Claude enrollment pair", async () => {
    const recorded = recordingAddon();
    const base = { ...recorded.addon, spawnVerifiedInstalledClaudeCode() {},
      spawnVerifiedInstalledClaudeCodeAccountProbe() {},
      spawnVerifiedInstalledClaudeCodeLocalAccountProbe() {} };
    for (const extra of [{ spawnVerifiedInstalledClaudeCodeLogin() {} },
      { takeClaudeCodeBrowserRequest() {} },
      { spawnVerifiedInstalledClaudeCodeLogin() {}, takeClaudeCodeBrowserRequest: true }]) {
      const addon = { ...base, ...extra } as unknown as VerifiedCodexDiscoveryAddon;
      await expect(runVerifiedInstalledCodexDiscovery({ mode: "version", identity, addon }))
        .rejects.toMatchObject({ code: "VERIFIED_DISCOVERY_ADDON_MALFORMED" });
    }
    const completeAddon = {
      ...base, spawnVerifiedInstalledClaudeCodeLogin() {}, takeClaudeCodeBrowserRequest() {},
    } as unknown as VerifiedCodexDiscoveryAddon;
    await runVerifiedInstalledCodexDiscovery({ mode: "version", identity, addon: completeAddon });
    expect(recorded.versionCalls).toHaveLength(1);
  });
});
