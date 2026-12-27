import {
  afterEach,
} from "bun:test";
import {
  closeSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import {
  rm,
} from "node:fs/promises";
import {
  join,
} from "node:path";
import {
  type VerifiedCodexSpawnAddon,
  type VerifiedCodexSpawnResult,
} from "./verified-codex-spawn.ts";
import type {
  InstalledCodexSealedIdentity,
} from "./installed-codex-seal.ts";

export const cleanups: Array<() => void | Promise<void>> = [];

export function pipeTriple(): {
  readonly handle: object;
  readonly stdinFd: number;
  readonly stdoutFd: number;
  readonly stderrFd: number;
  readonly childStdout: number;
  readonly childStderr: number;
  readonly readStdin: () => string;
} {
  const stdinPipe = Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "pipe" });
  cleanups.push(() => {
    stdinPipe.kill("SIGKILL");
  });
  // Use temp files as durable, seekable stand-ins for the child's ends.
  const directory = Bun.env.TMPDIR ?? "/tmp";
  const stdinPath = join(directory, `verified-stdin-${process.pid}-${counter++}`);
  const stdinWrite = openSync(stdinPath, "w+");
  const stdoutPath = join(directory, `verified-stdout-${process.pid}-${counter++}`);
  const stdoutWrite = openSync(stdoutPath, "w+");
  const stdoutRead = openSync(stdoutPath, "r");
  const stderrPath = join(directory, `verified-stderr-${process.pid}-${counter++}`);
  const stderrWrite = openSync(stderrPath, "w+");
  const stderrRead = openSync(stderrPath, "r");
  cleanups.push(async () => {
    for (const fd of [stdinWrite, stdoutWrite, stdoutRead, stderrWrite, stderrRead]) {
      try {
        closeSync(fd);
      } catch {
        // already closed by the wrapper under test
      }
    }
    await rm(stdinPath, { force: true });
    await rm(stdoutPath, { force: true });
    await rm(stderrPath, { force: true });
  });
  return {
    handle: { native: "handle" },
    stdinFd: stdinWrite,
    stdoutFd: stdoutRead,
    stderrFd: stderrRead,
    childStdout: stdoutWrite,
    childStderr: stderrWrite,
    readStdin: () => readFileSync(stdinPath, "utf8"),
  };
}

export let counter = 0;

export interface AddonCall {
  readonly pathHint: unknown;
  readonly identity: unknown;
  readonly providerHome: unknown;
  readonly executionProfile?: unknown;
}

export function recordingAddon(
  build: () => VerifiedCodexSpawnResult,
  overrides: Partial<VerifiedCodexSpawnAddon> = {},
): { readonly addon: VerifiedCodexSpawnAddon; readonly calls: AddonCall[] } {
  const calls: AddonCall[] = [];
  const addon: VerifiedCodexSpawnAddon = {
    spawnVerifiedInstalledCodex(request) {
      calls.push({
        pathHint: request.pathHint,
        identity: request.identity,
        providerHome: request.providerHome,
        ...(request.executionProfile === undefined
          ? {}
          : { executionProfile: request.executionProfile }),
      });
      return build();
    },
    interrupt: () => 0,
    terminate: () => 0,
    wait: () => ({ exited: true, code: 0, signal: 0 }),
    ...overrides,
  };
  return { addon, calls };
}

export const providerHome = "/tmp/spaces-provider-home";

export function sealOptions(): {
  readonly executablePath: string;
  readonly identity: InstalledCodexSealedIdentity;
} {
  return { executablePath: sealedFile(), identity: sealedIdentity() };
}

export const codeDirectoryHash = new Uint8Array(20).fill(7);

export function sealedIdentity(): InstalledCodexSealedIdentity {
  return {
    cdhash: codeDirectoryHash,
    device: 18446744073709551615n,
    inode: 9007199254740993n,
    size: 9007199254740995n,
    modificationSeconds: 9007199254740997n,
    modificationNanoseconds: 999999999n,
  };
}

export function sealedFile(): string {
  const path = join(Bun.env.TMPDIR ?? "/tmp", `verified-seal-${process.pid}-${counter++}`);
  writeFileSync(path, "sentinel");
  cleanups.push(async () => {
    await rm(path, { force: true });
  });
  return path;
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

// Re-export for split test files.
export {
  afterEach,
  describe,
  expect,
  test,
} from "bun:test";
export {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";
export {
  rm,
} from "node:fs/promises";
export {
  join,
} from "node:path";
export {
  spawnVerifiedInstalledCodex,
  VerifiedCodexSpawnError,
  type VerifiedCodexSpawnAddon,
  type VerifiedCodexSpawnResult,
  type VerifiedCodexWaitStatus,
} from "./verified-codex-spawn.ts";
export type {
  InstalledCodexSealedIdentity,
} from "./installed-codex-seal.ts";
