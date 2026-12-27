/**
 * Proves the credentialed execution paths are wired to the verified native
 * spawn and cannot reach `Bun.spawn`.
 *
 * These tests are deliberately about *transport selection* rather than about
 * protocol behaviour, which the existing harness and adapter suites already
 * cover. The question here is narrower and more security-relevant: when the
 * Worker runs the real installed Codex, which spawning primitive does it use,
 * what exactly does it hand the addon, and what does it do when the addon is
 * not there.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createInstalledCodexTransport,
  createVerifiedProviderTerminalTransport,
  VerifiedProviderGeneration,
} from "./verified-codex-transport.ts";
import {
  VerifiedCodexSpawnError,
  type VerifiedCodexSpawnAddon,
} from "./verified-codex-spawn.ts";
import { writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";

const workerSource = join(import.meta.dir);

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const providerHome = "/tmp/spaces-verified-provider-home";

const codeDirectoryHash = new Uint8Array(20).fill(9);
let sealCounter = 0;

/** The Host-admitted seal, supplied exactly as operation 17 delivers it. */
function sealOptions(): {
  readonly executablePath: string;
  readonly identity: {
    readonly cdhash: Uint8Array;
    readonly device: bigint;
    readonly inode: bigint;
    readonly size: bigint;
    readonly modificationSeconds: bigint;
    readonly modificationNanoseconds: bigint;
  };
} {
  const path = join(
    Bun.env.TMPDIR ?? "/tmp",
    `verified-transport-seal-${process.pid}-${sealCounter++}`,
  );
  writeFileSync(path, "sentinel");
  cleanups.push(async () => {
    await rm(path, { force: true });
  });
  return {
    executablePath: path,
    identity: {
      cdhash: codeDirectoryHash,
      device: 18446744073709551615n,
      inode: 9007199254740993n,
      size: 9007199254740995n,
      modificationSeconds: 9007199254740997n,
      modificationNanoseconds: 999999999n,
    },
  };
}

/**
 * Actual `Bun.spawn`/`Bun.spawnSync` call sites in a module, ignoring prose.
 *
 * Matching the bare name would flag the doc comments that explain *why* these
 * modules do not call it, which would make the guard unmaintainable — the
 * rule is about reachable code, so the check reads code.
 */
function spawnCallSites(file: string): string[] {
  const source = readFileSync(join(workerSource, file), "utf8");
  const withoutBlockComments = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const withoutComments = withoutBlockComments.replace(/^\s*\/\/.*$/gm, "");
  return withoutComments.match(/Bun\.spawn(?:Sync)?\s*\(/g) ?? [];
}

function stubAddon(): {
  readonly addon: VerifiedCodexSpawnAddon;
  readonly calls: Array<{ identity: unknown; providerHome: unknown; pathHint: unknown }>;
  readonly lifecycle: string[];
} {
  const calls: Array<{ identity: unknown; providerHome: unknown; pathHint: unknown }> = [];
  const lifecycle: string[] = [];
  const spawned = Bun.spawn(["/bin/cat"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanups.push(() => {
    spawned.kill("SIGKILL");
  });
  const addon: VerifiedCodexSpawnAddon = {
    spawnVerifiedInstalledCodex(request) {
      calls.push({
        pathHint: request.pathHint,
        identity: request.identity,
        providerHome: request.providerHome,
      });
      // Descriptors the wrapper can legitimately wrap; the test only asserts on
      // what reached the addon, never on provider protocol behaviour.
      return {
        handle: { generation: calls.length },
        stdin: openDevNullWrite(),
        stdout: openDevNullRead(),
        stderr: openDevNullRead(),
      };
    },
    interrupt: () => {
      lifecycle.push("interrupt");
      return 0;
    },
    terminate: () => {
      lifecycle.push("terminate");
      return 0;
    },
    wait: () => {
      lifecycle.push("wait");
      return { exited: true, code: 0, signal: 0 };
    },
  };
  return { addon, calls, lifecycle };
}

function openDevNullRead(): number {
  const fd = require("node:fs").openSync("/dev/null", "r");
  cleanups.push(() => {
    try {
      require("node:fs").closeSync(fd);
    } catch {
      // closed by the wrapper under test
    }
  });
  return fd;
}

function openDevNullWrite(): number {
  const fd = require("node:fs").openSync("/dev/null", "w");
  cleanups.push(() => {
    try {
      require("node:fs").closeSync(fd);
    } catch {
      // closed by the wrapper under test
    }
  });
  return fd;
}

describe("credentialed transport never uses Bun.spawn", () => {
  test("the installed transport module contains no Bun.spawn call", () => {
    expect(spawnCallSites("verified-codex-transport.ts")).toEqual([]);
  });

  test("the verified spawn wrapper contains no Bun.spawn call", () => {
    expect(spawnCallSites("verified-codex-spawn.ts")).toEqual([]);
  });

  /**
   * Cleanup drives the same credentialed image execution does, so it is held to the same rule.
   *
   * It used to reach `Bun.spawn` twice over: once through `verifyCodexAppServerVersion` to read
   * a version string, and that call launched the real binary with no seal comparison at all.
   * Removing the probe is what makes this assertion true, and the assertion is what keeps it
   * removed — a future caller that reintroduces any argv-and-environment spawn on the cleanup
   * path fails here rather than in production.
   */
  test("the cleanup entrypoint contains no Bun.spawn call", () => {
    expect(spawnCallSites("production-entrypoint.ts")).toEqual([]);
  });

  test("the cleanup entrypoint runs no credentialed version probe", () => {
    const source = readFileSync(join(workerSource, "production-entrypoint.ts"), "utf8");
    const withoutBlockComments = source.replace(/\/\*[\s\S]*?\*\//g, "");
    const withoutComments = withoutBlockComments.replace(/^\s*\/\/.*$/gm, "");
    // The op19 admitted version and the addon's live image validation are the authority; a
    // third process reporting `--version` is not.
    expect(withoutComments).not.toContain("verifyCodexAppServerVersion");
    expect(withoutComments).not.toContain("--version");
  });

  test("the verified spawn wrapper never signals a pid or process group", () => {
    const source = readFileSync(join(workerSource, "verified-codex-spawn.ts"), "utf8");
    expect(source).not.toContain("process.kill");
    expect(source).not.toContain("SIGKILL");
    expect(source).not.toContain("SIGTERM");
  });

  test("installed execution spawns through the addon with the exact seal", () => {
    const { addon, calls } = stubAddon();
    const seal = sealOptions();
    const transport = createInstalledCodexTransport({ addon, providerHome, ...seal });
    const child = transport.spawn();
    cleanups.push(() => child.dispose());

    expect(calls).toHaveLength(1);
    // Carried through as the Host authored it, rendered for the ABI as strict decimal strings
    // so an inode above 2^53 survives the boundary intact.
    expect(calls[0]!.identity).toEqual({
      cdhash: seal.identity.cdhash,
      device: "18446744073709551615",
      inode: "9007199254740993",
      size: "9007199254740995",
      modificationSeconds: "9007199254740997",
      modificationNanoseconds: "999999999",
    });
    expect(calls[0]!.providerHome).toBe(providerHome);
    expect(calls[0]!.pathHint).toBe(seal.executablePath);
  });

  test("provider terminal read spawns through the addon with the exact seal", () => {
    const { addon, calls } = stubAddon();
    const seal = sealOptions();
    const transport = createVerifiedProviderTerminalTransport({
      addon,
      providerHome,
      ...seal,
    });
    const child = transport.spawn();
    cleanups.push(() => child.dispose());

    expect(calls).toHaveLength(1);
    // Carried through as the Host authored it, rendered for the ABI as strict decimal strings
    // so an inode above 2^53 survives the boundary intact.
    expect(calls[0]!.identity).toEqual({
      cdhash: seal.identity.cdhash,
      device: "18446744073709551615",
      inode: "9007199254740993",
      size: "9007199254740995",
      modificationSeconds: "9007199254740997",
      modificationNanoseconds: "999999999",
    });
    expect(calls[0]!.providerHome).toBe(providerHome);
    expect(calls[0]!.pathHint).toBe(seal.executablePath);
  });

  test("fails closed when the addon is absent", () => {
    const transport = createInstalledCodexTransport({
      providerHome,
      ...sealOptions(),
      loadAddon: () => {
        throw new Error("addon not built");
      },
    });
    expect(() => transport.spawn()).toThrow(VerifiedCodexSpawnError);
  });

  test("fails closed when the sealed provider home is absent", () => {
    expect(() => createInstalledCodexTransport({ providerHome: "", ...sealOptions() })).toThrow(
      VerifiedCodexSpawnError,
    );
    expect(() => createInstalledCodexTransport({ providerHome: "relative", ...sealOptions() })).toThrow(
      VerifiedCodexSpawnError,
    );
  });
});

describe("one live provider per Worker generation", () => {
  test("refuses a second live provider in the same generation", () => {
    const { addon } = stubAddon();
    const generation = new VerifiedProviderGeneration();
    const transport = createInstalledCodexTransport({ addon, providerHome, generation, ...sealOptions() });

    const first = transport.spawn();
    cleanups.push(() => first.dispose());
    expect(() => transport.spawn()).toThrow(VerifiedCodexSpawnError);
  });

  test("permits a respawn only after the prior provider is waited on", async () => {
    const { addon, lifecycle } = stubAddon();
    const generation = new VerifiedProviderGeneration();
    const transport = createInstalledCodexTransport({ addon, providerHome, generation, ...sealOptions() });

    const first = transport.spawn();
    await first.dispose();
    expect(lifecycle).toContain("wait");

    const second = transport.spawn();
    cleanups.push(() => second.dispose());
    expect(generation.liveCount()).toBe(1);
  });

  test("reports no live provider once the generation is drained", async () => {
    const { addon } = stubAddon();
    const generation = new VerifiedProviderGeneration();
    const transport = createInstalledCodexTransport({ addon, providerHome, generation, ...sealOptions() });

    const child = transport.spawn();
    expect(generation.liveCount()).toBe(1);
    await child.dispose();
    expect(generation.liveCount()).toBe(0);
  });

  test("drains a generation by waiting on the live provider before exit", async () => {
    const { addon, lifecycle } = stubAddon();
    const generation = new VerifiedProviderGeneration();
    const transport = createInstalledCodexTransport({ addon, providerHome, generation, ...sealOptions() });

    transport.spawn();
    await generation.drain();
    expect(lifecycle).toContain("wait");
    expect(generation.liveCount()).toBe(0);
    await generation.drain();
  });
});

describe("interruption is in-band first", () => {
  test("interrupt asks the addon rather than signalling from JS", () => {
    const { addon, lifecycle } = stubAddon();
    const transport = createInstalledCodexTransport({ addon, providerHome, ...sealOptions() });
    const child = transport.spawn();
    cleanups.push(() => child.dispose());

    child.interrupt();
    expect(lifecycle).toEqual(["interrupt"]);
    expect((child as unknown as { kill?: unknown }).kill).toBeUndefined();
  });

  test("terminate then wait is the only process lifetime path", async () => {
    const { addon, lifecycle } = stubAddon();
    const transport = createInstalledCodexTransport({ addon, providerHome, ...sealOptions() });
    const child = transport.spawn();

    child.terminate();
    await child.dispose();
    expect(lifecycle).toEqual(["terminate", "wait"]);
  });
});

describe("preflight remains credential-free", () => {
  test("the preflight module never imports the verified credentialed spawn", () => {
    const source = readFileSync(join(workerSource, "installed-codex-preflight.ts"), "utf8");
    expect(source).not.toContain("verified-codex-spawn");
    expect(source).not.toContain("verified-codex-transport");
  });

  test("preflight still forbids a caller-supplied executable", () => {
    const source = readFileSync(join(workerSource, "installed-codex-preflight.ts"), "utf8");
    expect(source).toContain("SPACES_CODEX_EXECUTABLE");
    expect(source).toContain("PREFLIGHT_EXECUTION_ENV_FORBIDDEN");
  });
});

/**
 * Generation accounting under an uncertain reap.
 *
 * The rule that matters: a slot is released only when a child is provably gone. Releasing on a
 * failed reap would let the next turn start a second provider against the same credentials and
 * the same durable Codex state.
 */
describe("verified provider generation release", () => {
  function addonWithWait(wait: () => unknown): VerifiedCodexSpawnAddon {
    return {
      spawnVerifiedInstalledCodex: () => ({
        handle: {},
        stdin: openDevNullWrite(),
        stdout: openDevNullRead(),
        stderr: openDevNullRead(),
      }),
      interrupt: () => 0,
      terminate: () => 0,
      wait,
    } as unknown as VerifiedCodexSpawnAddon;
  }

  test("releases the slot on a proven reap", async () => {
    const generation = new VerifiedProviderGeneration();
    const transport = createInstalledCodexTransport({
      providerHome,
      generation,
      addon: addonWithWait(async () => ({ exited: true, code: 0, signal: 0 })),
      ...sealOptions(),
    });
    const child = transport.spawn();
    expect(generation.liveCount()).toBe(1);
    await child.dispose();
    expect(generation.liveCount()).toBe(0);
  });

  test("keeps the generation non-reusable when the reap is unknown", async () => {
    const generation = new VerifiedProviderGeneration();
    const transport = createInstalledCodexTransport({
      providerHome,
      generation,
      addon: addonWithWait(async () => {
        throw new Error("SPAWN_WAIT_FAILED");
      }),
      ...sealOptions(),
    });
    const child = transport.spawn();
    await expect(child.dispose()).rejects.toThrow(VerifiedCodexSpawnError);

    // Still held: nothing proved this credentialed child is gone.
    expect(generation.liveCount()).toBe(1);
    // And a second provider is refused rather than started alongside it.
    expect(() => transport.spawn()).toThrow(VerifiedCodexSpawnError);
  });
});
