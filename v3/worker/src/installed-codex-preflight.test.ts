import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectInstalledCodexPreflight,
  encodeInstalledCodexPreflight,
  InstalledCodexPreflightError,
  INSTALLED_CODEX_PREFLIGHT_EXECUTABLE,
  INSTALLED_CODEX_PREFLIGHT_MAXIMUM_BODY_BYTES,
} from "./installed-codex-preflight.ts";
import {
  CODEX_APP_SERVER_SUPPORTED_SCHEMA,
} from "../../shared/ts/installed-codex-profile.ts";
import {
  INSTALLED_CODEX_SEAL_ENVIRONMENT,
} from "./installed-codex-seal.ts";

const entrypoint = new URL("./production-entrypoint.ts", import.meta.url).pathname;
const wrapper =
  new URL("../fixtures/installed-codex-preflight-wrapper.ts", import.meta.url).pathname;
const repositoryRoot = new URL("../../", import.meta.url).pathname;
const temporaryRoots: string[] = [];
const spawnedPids: number[] = [];

afterEach(async () => {
  for (const name of Object.values(INSTALLED_CODEX_SEAL_ENVIRONMENT)) delete process.env[name];
  expect(await fixtureProcessCount()).toBe(0);
  await Promise.all(temporaryRoots.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })
  ));
});

beforeEach(() => {
  Object.assign(process.env, validSealEnvironment());
});

function validSealEnvironment(): Record<string, string> {
  return {
    [INSTALLED_CODEX_SEAL_ENVIRONMENT.cdhashHex]: "00".repeat(20),
    [INSTALLED_CODEX_SEAL_ENVIRONMENT.device]: "16777233",
    [INSTALLED_CODEX_SEAL_ENVIRONMENT.inode]: "29023053",
    [INSTALLED_CODEX_SEAL_ENVIRONMENT.size]: "212613840",
    [INSTALLED_CODEX_SEAL_ENVIRONMENT.modificationSeconds]: "1787220203",
    [INSTALLED_CODEX_SEAL_ENVIRONMENT.modificationNanoseconds]: "77215589",
  };
}

describe("installed Codex preflight collection", () => {
  test("production preflight has no route to the generic command runner", () => {
    const source = readFileSync(
      new URL("./installed-codex-preflight.ts", import.meta.url),
      "utf8",
    );
    expect(source).toContain("runVerifiedInstalledCodexDiscovery");
    expect(source).not.toContain("discoverCodexAppServer(");
    expect(source).not.toContain("runBoundedCommand");
    expect(source).not.toContain("Bun.spawn");
  });

  test.each([
    ["absent", {}],
    ["partial", { [INSTALLED_CODEX_SEAL_ENVIRONMENT.inode]: "29023053" }],
  ])("rejects a broker seal that is %s before creating state", async (_label, environment) => {
    await expect(collectInstalledCodexPreflight({
      executable: "/Applications/ChatGPT.app/Contents/Resources/codex",
      environment,
      transport: {
        runVersion: async () => ({ stdout: new TextEncoder().encode(`${CODEX_APP_SERVER_SUPPORTED_SCHEMA.version}\n`), stderr: new Uint8Array(), exitCode: 0 }),
        generateSchemas: async () => ({ stdout: new Uint8Array(), stderr: new Uint8Array(), exitCode: 0 }),
      },
    })).rejects.toMatchObject({
      code: _label === "absent" ? "SEAL_ABSENT" : "SEAL_INCOMPLETE",
    });
  });

  test("uses only the closed two-method transport and cleans up after schema rejection", async () => {
    const calls: string[] = [];
    await expect(collectInstalledCodexPreflight({
      executable: "/Applications/ChatGPT.app/Contents/Resources/codex",
      transport: {
        runVersion: async () => {
          calls.push("runVersion");
          return { stdout: new TextEncoder().encode(`${CODEX_APP_SERVER_SUPPORTED_SCHEMA.version}\n`), stderr: new Uint8Array(), exitCode: 0 };
        },
        generateSchemas: async (...args) => {
          calls.push("generateSchemas");
          expect(args).toEqual([]);
          return {
            stdout: new Uint8Array(), stderr: new Uint8Array(), exitCode: 0,
            schema: new TextEncoder().encode("{}\n"),
            v2Schema: new TextEncoder().encode("{}\n"),
            clientRequests: new TextEncoder().encode("{\"oneOf\":[]}"),
            clientNotifications: new TextEncoder().encode("{\"oneOf\":[]}"),
          };
        },
      },
    })).rejects.toMatchObject({ code: "HARNESS_CAPABILITY_MISSING" });
    expect(calls).toEqual(["runVersion", "generateSchemas"]);
  });
  test("passes through the observed discovery result without pinned substitution", async () => {
    const observed = {
      version: CODEX_APP_SERVER_SUPPORTED_SCHEMA.version,
      schemaSha256: "a".repeat(64),
      v2SchemaSha256: "b".repeat(64),
    };
    let seen: {
      readonly executable: string;
      readonly cwd: string;
      readonly environment: Readonly<Record<string, string>>;
    } | undefined;
    const result = await collectInstalledCodexPreflight({
      executable: "/Applications/ChatGPT.app/Contents/Resources/codex",
      discover: async (options) => {
        seen = options;
        return observed;
      },
    });
    expect(result.version).toBe(observed.version);
    expect(Buffer.from(result.schemaSha256).toString("hex")).toBe(observed.schemaSha256);
    expect(Buffer.from(result.v2SchemaSha256).toString("hex")).toBe(observed.v2SchemaSha256);
    expect(result.schemaSha256.byteLength).toBe(32);
    expect(result.v2SchemaSha256.byteLength).toBe(32);
    expect(result.isolatedHome).toBeDefined();
    const isolatedHome = result.isolatedHome!;
    expect(seen?.executable).toBe("/Applications/ChatGPT.app/Contents/Resources/codex");
    expect(seen?.cwd).toBe(isolatedHome);
    expect(seen?.environment).toEqual({
      HOME: isolatedHome,
      CODEX_HOME: join(isolatedHome, ".codex"),
      PATH: "/usr/bin:/bin",
      TMPDIR: tmpdir(),
      LANG: "C",
      LC_ALL: "C",
      NO_COLOR: "1",
    });
  });

  test("asks discovery for the caller's shared process group", async () => {
    // The preflight runs underneath a native probe that already owns the
    // process group and enforces one outer deadline. Isolated mode would make
    // this Worker a second owner of a group its supervisor is also managing,
    // and its group-wide signals would then reach that supervisor. So the mode
    // is asserted at the seam where it is actually requested, rather than
    // inferred from the absence of a leak.
    let seen: string | undefined;
    await collectInstalledCodexPreflight({
      executable: "/Applications/ChatGPT.app/Contents/Resources/codex",
      discover: async (options) => {
        seen = options.processGroup;
        return validObserved();
      },
    });
    expect(seen).toBe("shared");
  });

  test("creates an isolated 0700 provider home and removes it on success", async () => {
    let observedHomeMode: number | undefined;
    let observedCodexMode: number | undefined;
    const result = await collectInstalledCodexPreflight({
      executable: "/Applications/ChatGPT.app/Contents/Resources/codex",
      discover: async (options) => {
        observedHomeMode = statSync(options.cwd).mode & 0o7777;
        observedCodexMode = statSync(join(options.cwd, ".codex")).mode & 0o7777;
        return validObserved();
      },
    });
    expect(observedHomeMode).toBe(0o700);
    expect(observedCodexMode).toBe(0o700);
    expect(result.isolatedHome).toBeDefined();
    expect(exists(result.isolatedHome!)).toBe(false);
  });

  test("removes the isolated provider home when discovery fails", async () => {
    let created: string | undefined;
    await expect(collectInstalledCodexPreflight({
      executable: "/Applications/ChatGPT.app/Contents/Resources/codex",
      discover: async (options) => {
        created = options.cwd;
        throw new Error("HARNESS_VERSION_UNSUPPORTED");
      },
    })).rejects.toThrow(InstalledCodexPreflightError);
    expect(created).toBeDefined();
    expect(exists(created!)).toBe(false);
  });

  test.each([
    ["short digest", "a".repeat(63)],
    ["long digest", "a".repeat(65)],
    ["empty digest", ""],
    ["uppercase digest", "A".repeat(64)],
    ["mixed case digest", `${"a".repeat(63)}B`],
    ["non-hex digest", `${"a".repeat(63)}g`],
    ["non-hex punctuation", `${"a".repeat(62)}-1`],
  ])("rejects a %s", async (_label, digest) => {
    await expect(collectInstalledCodexPreflight({
      executable: "/Applications/ChatGPT.app/Contents/Resources/codex",
      discover: async () => ({ ...validObserved(), schemaSha256: digest }),
    })).rejects.toMatchObject({ code: "PREFLIGHT_SCHEMA_DIGEST_INVALID" });
    await expect(collectInstalledCodexPreflight({
      executable: "/Applications/ChatGPT.app/Contents/Resources/codex",
      discover: async () => ({ ...validObserved(), v2SchemaSha256: digest }),
    })).rejects.toMatchObject({ code: "PREFLIGHT_SCHEMA_DIGEST_INVALID" });
  });

  test("rejects a non-absolute executable before creating any state", async () => {
    let called = false;
    await expect(collectInstalledCodexPreflight({
      executable: "codex",
      discover: async () => {
        called = true;
        return validObserved();
      },
    })).rejects.toMatchObject({ code: "PREFLIGHT_EXECUTABLE_INVALID" });
    expect(called).toBe(false);
  });
});

describe("installed Codex preflight encoding", () => {
  test("encodes the exact golden body", () => {
    const body = encodeInstalledCodexPreflight({
      version: CODEX_APP_SERVER_SUPPORTED_SCHEMA.version,
      schemaSha256: new Uint8Array(32).fill(0x11),
      v2SchemaSha256: new Uint8Array(32).fill(0x22),
    });
    const version = CODEX_APP_SERVER_SUPPORTED_SCHEMA.version;
    expect(Buffer.from(body).toString("hex")).toBe(
      `${(version.length).toString(16).padStart(4, "0")}` +
        `${Buffer.from(version, "ascii").toString("hex")}` +
        `${"11".repeat(32)}${"22".repeat(32)}`,
    );
    expect(body.byteLength).toBe(2 + version.length + 64);
  });

  test("encodes the maximum-length version at the exact body bound", () => {
    const version = "v".repeat(256);
    const body = encodeInstalledCodexPreflight({
      version,
      schemaSha256: new Uint8Array(32),
      v2SchemaSha256: new Uint8Array(32),
    });
    expect(body.byteLength).toBe(2 + 256 + 64);
    expect(body.byteLength).toBe(INSTALLED_CODEX_PREFLIGHT_MAXIMUM_BODY_BYTES);
    expect(new DataView(body.buffer, body.byteOffset, body.byteLength).getUint16(0, false))
      .toBe(256);
  });

  test.each([
    ["empty version", ""],
    ["oversized version", "v".repeat(257)],
  ])("rejects an %s", (_label, version) => {
    expect(() =>
      encodeInstalledCodexPreflight({
        version,
        schemaSha256: new Uint8Array(32),
        v2SchemaSha256: new Uint8Array(32),
      })
    ).toThrow(InstalledCodexPreflightError);
  });

  test.each([
    ["control character", "codex\u0001"],
    ["newline", "codex\u000a"],
    ["delete", "codex\u007f"],
    ["non-ASCII", "codex\u00e9"],
    ["tab", "codex\u0009"],
    ["null", "codex\u0000"],
  ])("rejects a version containing a %s", (_label, version) => {
    expect(() =>
      encodeInstalledCodexPreflight({
        version,
        schemaSha256: new Uint8Array(32),
        v2SchemaSha256: new Uint8Array(32),
      })
    ).toThrow(InstalledCodexPreflightError);
  });

  test("accepts the printable ASCII bounds", () => {
    const version = " ~";
    const body = encodeInstalledCodexPreflight({
      version,
      schemaSha256: new Uint8Array(32),
      v2SchemaSha256: new Uint8Array(32),
    });
    expect(body.byteLength).toBe(2 + 2 + 64);
  });

  test.each([
    ["short", 31],
    ["long", 33],
    ["empty", 0],
  ])("rejects a %s raw digest", (_label, length) => {
    expect(() =>
      encodeInstalledCodexPreflight({
        version: CODEX_APP_SERVER_SUPPORTED_SCHEMA.version,
        schemaSha256: new Uint8Array(length),
        v2SchemaSha256: new Uint8Array(32),
      })
    ).toThrow(InstalledCodexPreflightError);
    expect(() =>
      encodeInstalledCodexPreflight({
        version: CODEX_APP_SERVER_SUPPORTED_SCHEMA.version,
        schemaSha256: new Uint8Array(32),
        v2SchemaSha256: new Uint8Array(length),
      })
    ).toThrow(InstalledCodexPreflightError);
  });
});

describe("closed preflight entrypoint mode", () => {
  test("writes exactly one frame carrying the observed evidence and exits", async () => {
    const result = await run();
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const body = exactFrame(result.stdout);
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const versionLength = view.getUint16(0, false);
    expect(body.byteLength).toBe(2 + versionLength + 64);
    expect(new TextDecoder("ascii").decode(body.subarray(2, 2 + versionLength)))
      .toBe(CODEX_APP_SERVER_SUPPORTED_SCHEMA.version);
    // The digests are whatever discovery reported, carried through byte for
    // byte rather than replaced by a pinned constant.
    expect(Buffer.from(body.subarray(2 + versionLength, 2 + versionLength + 32)).toString("hex"))
      .toBe("a".repeat(64));
    expect(Buffer.from(body.subarray(2 + versionLength + 32)).toString("hex"))
      .toBe("b".repeat(64));
  });

  test("probes the fixed executable under a credential-free isolated home", async () => {
    // The wrapper exits non-zero with a distinct code if the entrypoint ever
    // hands discovery an executable other than the fixed production path, or a
    // cwd that is not the isolated HOME.
    const result = await run();
    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain("PREFLIGHT_FIXTURE_EXECUTABLE_UNEXPECTED");
    expect(result.stderr).not.toContain("PREFLIGHT_FIXTURE_HOME_UNEXPECTED");
  });

  test("produces its one frame without reading any request frame", async () => {
    const result = await run({ writeInput: false });
    expect(result.exitCode).toBe(0);
    expect(exactFrame(result.stdout).byteLength).toBeGreaterThan(0);
  });

  test("reports a discovery failure as a preflight code and writes no frame", async () => {
    const result = await run({ mode: "discovery-failure" });
    expect(result.exitCode).toBe(1);
    expect(result.stdout.byteLength).toBe(0);
    expect(result.stderr).toBe("HARNESS_UNAVAILABLE\n");
  });

  test("refuses to emit an observation that exceeds the version bound", async () => {
    const result = await run({ mode: "oversize-version" });
    expect(result.exitCode).toBe(1);
    expect(result.stdout.byteLength).toBe(0);
    expect(result.stderr).toBe("PREFLIGHT_VERSION_INVALID\n");
  });

  test.each([
    ["SPACES_WORKER_GENERATION", "42"],
    ["SPACES_WORKER_CONTROL_INPUT_FD", "5"],
    ["SPACES_WORKER_CONTROL_OUTPUT_FD", "6"],
    ["SPACES_WORKER_REF", "wrk_forbidden"],
    ["SPACES_HOST_SIGNING_ALGORITHM", "ed25519"],
    ["SPACES_HOST_PUBLIC_KEY_HEX", "00".repeat(32)],
    ["SPACES_CODEX_PROVIDER_STATE_REF", "spaces.provider-state.codex.persistent.v1"],
    ["SPACES_CODEX_PROVIDER_HOME", "/tmp/forbidden"],
    ["SPACES_CODEX_EXECUTABLE", "/Applications/ChatGPT.app/Contents/Resources/codex"],
    ["SPACES_CODEX_PROVIDER_TMPDIR", "/tmp/forbidden"],
    ["SPACES_WORKER_INPUT_FD", "0"],
  ])("refuses to run with %s present", async (name, value) => {
    const result = await run({ additionalEnvironment: { [name]: value } });
    expect(result.exitCode).toBe(1);
    expect(result.stdout.byteLength).toBe(0);
    expect(result.stderr).toBe("PREFLIGHT_EXECUTION_ENV_FORBIDDEN\n");
  });

  test.each([
    [["--installed-codex-preflight", "--installed-codex-preflight"]],
    [["--installed-codex-preflight", "extra"]],
    [["--installed-codex-preflight", "--provider-turn-cleanup"]],
    [["--provider-turn-cleanup", "--installed-codex-preflight"]],
  ])("refuses extra argv %p", async (argv) => {
    const result = await runProductionEntrypoint({ argv });
    expect(result.exitCode).toBe(1);
    expect(result.stdout.byteLength).toBe(0);
    expect(result.stderr).not.toBe("");
  });

  test("honours an explicit output descriptor equal to the default", async () => {
    const result = await run({
      additionalEnvironment: { SPACES_WORKER_OUTPUT_FD: "1" },
    });
    expect(result.exitCode).toBe(0);
    expect(exactFrame(result.stdout).byteLength).toBeGreaterThan(0);
  });

  test("fails closed when the maximum frame bound cannot hold the body", async () => {
    const result = await run({
      additionalEnvironment: { SPACES_WORKER_MAXIMUM_FRAME_BYTES: "1" },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stdout.byteLength).toBe(0);
    expect(result.stderr).toBe("EXECUTION_FRAME_LIMIT_EXCEEDED\n");
  });
});

/**
 * Acceptance against the real installed Codex.
 *
 * Explicitly gated rather than silently skipped: this is the only test that
 * proves the production entrypoint — zero arguments, default discovery, fixed
 * executable — produces real evidence from the real binary. It runs the actual
 * app-server, so it is opt-in via `SPACES_ACCEPT_INSTALLED_CODEX=1`, and when
 * it does not run the reason is printed and counted rather than hidden.
 */
describe("installed Codex acceptance", () => {
  const enabled = process.env.SPACES_ACCEPT_INSTALLED_CODEX === "1";
  const installed = existsSync(INSTALLED_CODEX_PREFLIGHT_EXECUTABLE);

  test.skipIf(!enabled || !installed)(
    "reports the real installed alpha.15 evidence through the production entrypoint",
    async () => {
    const result = await runProductionEntrypoint({
      argv: ["--installed-codex-preflight"],
      timeoutMs: 120_000,
    });
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
    const body = exactFrame(result.stdout);
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const versionLength = view.getUint16(0, false);
    expect(body.byteLength).toBe(2 + versionLength + 64);
    expect(new TextDecoder("ascii").decode(body.subarray(2, 2 + versionLength)))
      .toBe(CODEX_APP_SERVER_SUPPORTED_SCHEMA.version);
    expect(Buffer.from(body.subarray(2 + versionLength, 2 + versionLength + 32)).toString("hex"))
      .toBe(CODEX_APP_SERVER_SUPPORTED_SCHEMA.schemaSha256);
    expect(Buffer.from(body.subarray(2 + versionLength + 32)).toString("hex"))
      .toBe(CODEX_APP_SERVER_SUPPORTED_SCHEMA.v2SchemaSha256);
    },
    180_000,
  );
});

function validObserved(): {
  readonly version: string;
  readonly schemaSha256: string;
  readonly v2SchemaSha256: string;
} {
  return {
    version: CODEX_APP_SERVER_SUPPORTED_SCHEMA.version,
    schemaSha256: "a".repeat(64),
    v2SchemaSha256: "b".repeat(64),
  };
}

function exists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs the closed preflight mode hermetically through the test-only wrapper.
 *
 * The wrapper injects discovery and nothing else, so these tests exercise the
 * real entrypoint's environment refusal, frame bound, descriptor handling and
 * single-frame write without depending on a Codex installation.
 */
async function run(
  options: {
    readonly mode?: string;
    readonly additionalEnvironment?: Readonly<Record<string, string>>;
    readonly writeInput?: boolean;
  } = {},
): Promise<{
  readonly exitCode: number;
  readonly stdout: Uint8Array;
  readonly stderr: string;
}> {
  return await spawnPreflight({
    command: [wrapper, options.mode ?? "observed"],
    ...(options.additionalEnvironment === undefined
      ? {}
      : { additionalEnvironment: options.additionalEnvironment }),
    ...(options.writeInput === undefined ? {} : { writeInput: options.writeInput }),
  });
}

/**
 * Runs the real production entrypoint with no seam available.
 *
 * Used for argv rejection — which the wrapper bypasses by construction — and
 * for the gated real-installation acceptance.
 */
async function runProductionEntrypoint(
  options: {
    readonly argv?: readonly string[];
    readonly additionalEnvironment?: Readonly<Record<string, string>>;
    readonly writeInput?: boolean;
    readonly timeoutMs?: number;
  } = {},
): Promise<{
  readonly exitCode: number;
  readonly stdout: Uint8Array;
  readonly stderr: string;
}> {
  return await spawnPreflight({
    command: [entrypoint, ...(options.argv ?? ["--installed-codex-preflight"])],
    ...(options.additionalEnvironment === undefined
      ? {}
      : { additionalEnvironment: options.additionalEnvironment }),
    ...(options.writeInput === undefined ? {} : { writeInput: options.writeInput }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
}

async function spawnPreflight(
  options: {
    readonly command: readonly string[];
    readonly additionalEnvironment?: Readonly<Record<string, string>>;
    readonly writeInput?: boolean;
    readonly timeoutMs?: number;
  },
): Promise<{
  readonly exitCode: number;
  readonly stdout: Uint8Array;
  readonly stderr: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "spaces-codex-preflight-entrypoint."));
  temporaryRoots.push(root);
  const child = Bun.spawn(
    [process.execPath, ...options.command],
    {
      cwd: repositoryRoot,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        TMPDIR: root,
        ...validSealEnvironment(),
        ...options.additionalEnvironment,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  spawnedPids.push(child.pid);
  if (options.writeInput !== false) child.stdin.write(new Uint8Array([0, 0, 0, 1, 0]));
  child.stdin.end();
  const [exitCode, stdout, stderr] = await Promise.all([
    withTimeout(child.exited, options.timeoutMs ?? 10_000, () => child.kill("SIGKILL")),
    new Response(child.stdout).arrayBuffer().then((value) => new Uint8Array(value)),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          onTimeout();
          reject(new Error("preflight fixture timed out"));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function exactFrame(bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength < 5) throw new Error("missing preflight response frame");
  const length = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).getUint32(0, false);
  if (length === 0 || bytes.byteLength !== length + 4) {
    throw new Error("preflight response frame is not exact");
  }
  return bytes.subarray(4);
}

/**
 * Counts spawned preflight processes that are still alive.
 *
 * The previous form grepped `ps` for the temporary-root name, which only ever
 * appeared in the child's `TMPDIR` *environment* and never on any command
 * line, so it matched nothing and could not fail regardless of what leaked.
 * This checks the exact pids this suite created, which is falsifiable.
 */
async function fixtureProcessCount(): Promise<number> {
  let alive = 0;
  for (const pid of spawnedPids.splice(0)) {
    try {
      process.kill(pid, 0);
      alive += 1;
    } catch {
      /* already reaped */
    }
  }
  return alive;
}
