/**
 * Launch preconditions and the supervised child for the OpenCode ACP harness:
 * the exact five-key environment, the private-profile check, and one
 * isolated process group. Process-group spawn/reap mirrors the Claude Code
 * launch path, which keeps its helpers module-private.
 */

import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { requirePrivateProfileDirectories } from "./claude-code-profile.ts";
import { groupAbsentWithin, REAL_PROCESS_CONTROL } from "./codex-app-server-adapter.ts";
import { exitsWithin } from "./codex-app-server-harness.ts";
import { WorkerRuntimeError } from "./production-runtime.ts";

export interface OpenCodeAcpLaunchPaths {
  /** Absolute directory: child `HOME`; no vendor configuration store is admitted. */
  readonly profileRoot: string;
  /** Absolute workspace directory; must equal the lease's single workspace prefix. */
  readonly cwd: string;
  readonly temporaryDirectory?: string | undefined;
}

export interface OpenCodeSupervisedChild {
  readonly pid: number;
  readonly stdin: { write(chunk: string): unknown; end(): unknown };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  shutdown(graceMs: number, immediate: boolean): Promise<number>;
}

/** The complete child environment. Nothing ambient is consulted; no credential key exists. */
export function opencodeAcpEnvironment(
  options: Pick<OpenCodeAcpLaunchPaths, "profileRoot" | "temporaryDirectory">,
): Readonly<Record<string, string>> {
  const environment = Object.freeze({
    HOME: options.profileRoot,
    LANG: "C",
    NO_COLOR: "1",
    PATH: "/usr/bin:/bin",
    TMPDIR: options.temporaryDirectory ?? join(options.profileRoot, "tmp"),
  });
  if (Object.values(environment).some((value) => value.length === 0 || value.includes("\0"))) {
    throw new WorkerRuntimeError("HARNESS_ENVIRONMENT_FORBIDDEN");
  }
  return environment;
}

/**
 * Executables must be canonical regular files; the workspace a canonical
 * directory; the profile root, its `.opencode` store, and `TMPDIR` private
 * 0700 directories owned by the effective uid. Observes only, never repairs.
 */
export function requireOpenCodeProfilePaths(
  options: OpenCodeAcpLaunchPaths,
  environment: Readonly<Record<string, string>>,
): void {
  let cwdValid = false;
  try {
    const cwd = options.cwd;
    cwdValid = isAbsolute(cwd) && resolve(cwd) === cwd && cwd !== sep &&
      realpathSync(cwd) === cwd && statSync(cwd).isDirectory();
  } catch {
    // An unreadable path is an invalid one.
  }
  if (!cwdValid) throw new WorkerRuntimeError("HARNESS_ENVIRONMENT_FORBIDDEN");
  requirePrivateProfileDirectories({
    profile_root: options.profileRoot,
    config_dir: options.profileRoot,
    temporary_dir: environment.TMPDIR!,
  });
}

/** One isolated process group with piped stdio; reaped as a group on shutdown. */
export async function spawnOpenCodeProcessGroup(
  command: readonly string[],
  cwd: string,
  environment: Readonly<Record<string, string>>,
): Promise<OpenCodeSupervisedChild> {
  const [executable, ...commandArguments] = command;
  if (executable === undefined) throw new WorkerRuntimeError("HARNESS_EXECUTABLE_INVALID");
  const child = spawn(executable, commandArguments, {
    cwd, env: { ...environment }, detached: true, stdio: ["pipe", "pipe", "pipe"],
  });
  const spawnFailure = new Promise<Error>((resolveFailure) => child.once("error", resolveFailure));
  for (const emitter of [child, child.stdin, child.stdout, child.stderr]) {
    emitter.on("error", () => undefined);
  }
  const exited = new Promise<number>((resolveExit) =>
    child.once("exit", (code) => resolveExit(code ?? -1)));
  if (child.pid === undefined) throw await spawnFailure;
  const pid = child.pid;
  return {
    pid,
    stdin: {
      write(chunk) { if (child.stdin.writable) child.stdin.write(chunk); },
      end() { child.stdin.end(); },
    },
    stdout: Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
    stderr: Readable.toWeb(child.stderr) as unknown as ReadableStream<Uint8Array>,
    exited,
    async shutdown(graceMs, immediate) {
      let completed = !immediate && await exitsWithin(exited, graceMs);
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        if (completed) break;
        REAL_PROCESS_CONTROL.kill(pid, signal);
        completed = await exitsWithin(exited, graceMs);
      }
      if (!completed) throw new WorkerRuntimeError("HARNESS_SHUTDOWN_TIMEOUT");
      if (REAL_PROCESS_CONTROL.groupExists(pid)) {
        REAL_PROCESS_CONTROL.kill(pid, "SIGKILL");
        if (!await groupAbsentWithin(pid, REAL_PROCESS_CONTROL, graceMs)) {
          throw new WorkerRuntimeError("HARNESS_SHUTDOWN_TIMEOUT");
        }
      }
      return exited;
    },
  };
}
