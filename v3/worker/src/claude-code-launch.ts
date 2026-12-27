import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { AgentProviderSessionPersistence } from
  "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  groupAbsentWithin, isNoSuchProcess, REAL_PROCESS_CONTROL,
} from "./codex-app-server-adapter.ts";
import { exitsWithin } from "./codex-app-server-harness.ts";
import type { InstalledClaudeCodeSealedIdentity } from "./installed-claude-code-seal.ts";
import { WorkerRuntimeError } from "./production-runtime.ts";
import {
  spawnVerifiedInstalledClaudeCode,
  type VerifiedClaudeCodeSpawnAddon,
} from "./verified-claude-code-spawn.ts";
import type { VerifiedSpawnChild, VerifiedSpawnResult } from "./verified-spawn-child.ts";

export interface ClaudeCodeSupervisedChild {
  readonly pid: number;
  readonly stdin: { write(chunk: string): unknown; end(chunk?: string): unknown };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  shutdown(graceMs: number, immediate: boolean): Promise<number>;
}

export interface ClaudeCodeLaunchOptions {
  readonly executablePath: string;
  readonly providerHome: string;
  readonly workspace: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly modelRef: string;
  readonly resumeSessionRef?: string;
  readonly verifiedSpawn?: {
    readonly sealedIdentity: InstalledClaudeCodeSealedIdentity;
    readonly addon?: VerifiedClaudeCodeSpawnAddon;
    readonly closeDescriptor?: (descriptor: number) => void;
    readonly adaptStreams?: (result: VerifiedSpawnResult) => {
      readonly stdin: VerifiedSpawnChild["stdin"];
      readonly stdout: ReadableStream<Uint8Array>;
      readonly stderr: ReadableStream<Uint8Array>;
    };
  };
}

export async function launchClaudeCodeChild(
  options: ClaudeCodeLaunchOptions,
  command: readonly string[],
  persistence: AgentProviderSessionPersistence,
): Promise<ClaudeCodeSupervisedChild> {
  if (persistence === AgentProviderSessionPersistence.PERSISTENT) {
    if (options.verifiedSpawn === undefined) {
      throw new WorkerRuntimeError("HARNESS_VERIFIED_SPAWN_REQUIRED");
    }
    return verifiedChild(options);
  }
  return spawnProcessGroup(command, options.workspace, options.environment);
}

function verifiedChild(
  options: ClaudeCodeLaunchOptions,
): ClaudeCodeSupervisedChild {
  const verified = options.verifiedSpawn!;
  const child = spawnVerifiedInstalledClaudeCode({
    executablePath: options.executablePath,
    identity: verified.sealedIdentity,
    providerHome: options.providerHome,
    workspace: options.workspace,
    modelRef: options.modelRef,
    ...(options.resumeSessionRef === undefined
      ? {} : { resumeSessionRef: options.resumeSessionRef }),
    ...(verified.addon === undefined ? {} : { addon: verified.addon }),
    ...(verified.closeDescriptor === undefined
      ? {} : { closeDescriptor: verified.closeDescriptor }),
    ...(verified.adaptStreams === undefined ? {} : { adaptStreams: verified.adaptStreams }),
  });
  return {
    pid: 0,
    stdin: {
      write(chunk) { child.stdin.write(chunk); },
      end(chunk) {
        if (chunk !== undefined) child.stdin.write(chunk);
        child.stdin.end();
      },
    },
    stdout: child.stdout,
    stderr: child.stderr,
    get exited() { return child.exited; },
    async shutdown(graceMs, immediate) {
      if (immediate) child.interrupt();
      const natural = await exitsWithin(child.exited, graceMs);
      if (!natural) child.terminate();
      await child.dispose();
      return child.exited;
    },
  };
}

/** Fixture/ephemeral path: one isolated process group, unchanged from the original harness. */
async function spawnProcessGroup(
  command: readonly string[],
  cwd: string,
  environment: Readonly<Record<string, string>>,
): Promise<ClaudeCodeSupervisedChild> {
  const [executable, ...commandArguments] = command;
  if (executable === undefined) throw new WorkerRuntimeError("HARNESS_EXECUTABLE_INVALID");
  const child = spawn(executable, commandArguments, {
    cwd, env: { ...environment }, detached: true, stdio: ["pipe", "pipe", "pipe"],
  });
  const spawnFailure = new Promise<Error>((resolve) => child.once("error", resolve));
  for (const emitter of [child, child.stdin, child.stdout, child.stderr]) {
    emitter.on("error", () => undefined);
  }
  const exited = new Promise<number>((resolve) =>
    child.once("exit", (code) => resolve(code ?? -1)));
  if (child.pid === undefined) throw await spawnFailure;
  const pid = child.pid;
  return {
    pid,
    stdin: child.stdin,
    stdout: Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
    stderr: Readable.toWeb(child.stderr) as unknown as ReadableStream<Uint8Array>,
    exited,
    async shutdown(graceMs, immediate) {
      if (immediate) interruptProcessGroup(pid);
      let completed = await exitsWithin(exited, graceMs);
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

function interruptProcessGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGINT");
  } catch (error) {
    if (!isNoSuchProcess(error)) throw error;
  }
}
