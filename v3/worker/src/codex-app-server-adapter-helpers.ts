import {
  afterEach,
} from "bun:test";
import {
  mkdtemp,
  rm,
} from "node:fs/promises";
import {
  join,
} from "node:path";
import {
  tmpdir,
} from "node:os";
import {
  discoverCodexAppServer,
  isolatedCodexEnvironment,
  probeCodexAppServer,
} from "./codex-app-server-adapter.ts";

export const fixture = new URL("../fixtures/codex-app-server-fixture.ts", import.meta.url).pathname;

export const discoveryFixture = new URL("../fixtures/codex-discovery-fixture.ts", import.meta.url).pathname;

export const adapterModule = new URL("./codex-app-server-adapter.ts", import.meta.url).pathname;

export const temporaryHomes: string[] = [];

export async function probe(
  mode: string,
  overrides: Partial<Parameters<typeof probeCodexAppServer>[0]> = {},
) {
  const home = await temporaryHome();
  return await probeCodexAppServer({
    executable: process.execPath,
    command: [process.execPath, fixture, mode],
    cwd: home,
    environment: isolatedCodexEnvironment(home),
    handshakeTimeoutMs: 1_000,
    shutdownGraceMs: 100,
    ...overrides,
  });
}

export async function temporaryHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "spaces-codex-home."));
  temporaryHomes.push(home);
  return home;
}

export async function discover(
  mode: string,
  overrides: Partial<Parameters<typeof discoverCodexAppServer>[0]> = {},
) {
  const home = await temporaryHome();
  return await discoverCodexAppServer({
    executable: process.execPath,
    commandPrefix: [process.execPath, discoveryFixture, mode],
    cwd: home,
    environment: isolatedCodexEnvironment(home),
    commandTimeoutMs: 1_000,
    shutdownGraceMs: 100,
    maximumSchemaBytes: 16 * 1024,
    ...overrides,
  });
}

export function testProcessGroup(): number {
  const result = Bun.spawnSync(
    ["/bin/ps", "-o", "pgid=", "-p", String(process.pid)],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) throw new Error("ps failed");
  const pgid = Number(new TextDecoder().decode(result.stdout).trim());
  if (!Number.isSafeInteger(pgid) || pgid <= 0) throw new Error("no pgid");
  return pgid;
}

export function childReportedProcessGroup(stdout: Uint8Array): number {
  const match = /^pgid (\d+)$/m.exec(new TextDecoder().decode(stdout).trim());
  if (match?.[1] === undefined) throw new Error("fixture did not report a pgid");
  return Number(match[1]);
}

export async function killSharedGroupStragglers(): Promise<void> {
  const result = Bun.spawnSync(["/bin/ps", "-axo", "pid=,command="], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error("ps failed");
  for (const line of new TextDecoder().decode(result.stdout).split("\n")) {
    if (!line.includes("spaces-codex-discovery-descendant")) continue;
    if (line.includes("bun test")) continue;
    const pid = Number(line.trim().split(/\s+/)[0]);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone between listing and signalling; nothing to clean up.
    }
  }
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await descendantProcessCount() === 0) return;
    await Bun.sleep(10);
  }
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function descendantProcessCount(): Promise<number> {
  const result = Bun.spawnSync(["/bin/ps", "-axo", "command="], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error("ps failed");
  return new TextDecoder().decode(result.stdout)
    .split("\n")
    .filter((line) =>
      line.includes("spaces-codex-discovery-descendant") && !line.includes("bun test")
    )
    .length;
}

export async function fixtureProcessCount(): Promise<number> {
  const result = Bun.spawnSync(["/bin/ps", "-axo", "command="], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error("ps failed");
  return new TextDecoder().decode(result.stdout)
    .split("\n")
    .filter((line) =>
      (line.includes(fixture) || line.includes(discoveryFixture)) && !line.includes("bun test")
    )
    .length;
}

afterEach(async () => {
  await Promise.all(temporaryHomes.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })
  ));
});

// Re-export for split test files.
export {
  afterEach,
  describe,
  expect,
  test,
} from "bun:test";
export {
  mkdtemp,
  rm,
} from "node:fs/promises";
export {
  join,
} from "node:path";
export {
  tmpdir,
} from "node:os";
export {
  canonicalForeignSchemaSha256,
  CODEX_APP_SERVER_SUPPORTED_SCHEMA,
  CodexAppServerError,
  discoverCodexAppServer,
  discoverCodexAppServerThroughTransport,
  isolatedCodexEnvironment,
  realProcessControlAbsence,
  remainingUntil,
  runBoundedCommandForTest,
  probeCodexAppServer,
} from "./codex-app-server-adapter.ts";
export {
  CodexAppServerProtocolError,
  parseAppServerMessage,
} from "./codex-app-server-protocol.ts";
