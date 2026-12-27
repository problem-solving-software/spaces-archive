import { isAbsolute } from "node:path";
import { formatSealedUint64 } from "./installed-codex-seal.ts";
import type { InstalledClaudeCodeSealedIdentity } from "./installed-claude-code-seal.ts";
import {
  createVerifiedSpawnChild,
  loadVerifiedSpawnAddon,
  positiveSpawnBound,
  requireSpawnResult,
  type VerifiedSpawnChild,
  type VerifiedSpawnLifecycleAddon,
  type VerifiedSpawnResult,
  type VerifiedSpawnWaitStatus,
} from "./verified-spawn-child.ts";

export const VERIFIED_CLAUDE_CODE_SPAWN_ADDON_FILENAME = "SpacesWorkerSpawn.node";

export class VerifiedClaudeCodeSpawnError extends Error {
  constructor(readonly code: string, options?: ErrorOptions) {
    super(code, options);
    this.name = "VerifiedClaudeCodeSpawnError";
  }
}

export interface VerifiedClaudeCodeSpawnRequest {
  readonly pathHint: string;
  readonly identity: {
    readonly cdhash: Uint8Array;
    readonly device: string;
    readonly inode: string;
    readonly size: string;
    readonly modificationSeconds: string;
    readonly modificationNanoseconds: string;
  };
  readonly providerHome: string;
  readonly workspace: string;
  readonly modelRef: string;
  readonly resumeSessionRef?: string;
}

export interface VerifiedClaudeCodeSpawnAddon extends VerifiedSpawnLifecycleAddon {
  spawnVerifiedInstalledClaudeCode(request: VerifiedClaudeCodeSpawnRequest): VerifiedSpawnResult;
}

export type VerifiedClaudeCodeChild = VerifiedSpawnChild;
export type VerifiedClaudeCodeSpawnResult = VerifiedSpawnResult;
export type VerifiedClaudeCodeWaitStatus = VerifiedSpawnWaitStatus;

export interface VerifiedClaudeCodeSpawnOptions {
  readonly executablePath: string;
  readonly identity: InstalledClaudeCodeSealedIdentity;
  readonly providerHome: string;
  readonly workspace: string;
  readonly modelRef: string;
  readonly resumeSessionRef?: string;
  readonly maximumStdoutBytes?: number;
  readonly maximumStderrBytes?: number;
  readonly addon?: VerifiedClaudeCodeSpawnAddon;
  readonly loadAddon?: (path: string) => unknown;
  readonly closeDescriptor?: (descriptor: number) => void;
  readonly adaptStreams?: (result: VerifiedSpawnResult) => {
    readonly stdin: VerifiedSpawnChild["stdin"];
    readonly stdout: ReadableStream<Uint8Array>;
    readonly stderr: ReadableStream<Uint8Array>;
  };
}

const makeError = (code: string, cause?: unknown) =>
  new VerifiedClaudeCodeSpawnError(code, cause === undefined ? undefined : { cause });

export function spawnVerifiedInstalledClaudeCode(
  options: VerifiedClaudeCodeSpawnOptions,
): VerifiedClaudeCodeChild {
  for (const path of [options.executablePath, options.providerHome, options.workspace]) {
    if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) {
      throw makeError("VERIFIED_SPAWN_REQUEST_INVALID");
    }
  }
  const identity = claudeCodeSpawnIdentity(options.identity);
  const addon = options.addon ?? loadVerifiedSpawnAddon<VerifiedClaudeCodeSpawnAddon>(
    VERIFIED_CLAUDE_CODE_SPAWN_ADDON_FILENAME, makeError, options.loadAddon,
  );
  requireAddon(addon);
  // Bounds are validated BEFORE the credentialed child exists: a throw after the spawn would
  // orphan a live Claude process and leave the addon's single slot occupied.
  const maximumStdoutBytes = positiveSpawnBound(options.maximumStdoutBytes, 2 * 1024 * 1024, makeError);
  const maximumStderrBytes = positiveSpawnBound(options.maximumStderrBytes, 64 * 1024, makeError);
  let raw: unknown;
  try {
    raw = addon.spawnVerifiedInstalledClaudeCode({
      pathHint: options.executablePath,
      identity,
      providerHome: options.providerHome,
      workspace: options.workspace,
      modelRef: options.modelRef,
      ...(options.resumeSessionRef === undefined ? {} : { resumeSessionRef: options.resumeSessionRef }),
    });
  } catch (error) {
    throw makeError("VERIFIED_SPAWN_FAILED", error);
  }
  return createVerifiedSpawnChild({
    result: requireSpawnResult(raw, addon, makeError),
    addon,
    maximumStdoutBytes,
    maximumStderrBytes,
    makeError,
    ...(options.closeDescriptor === undefined ? {} : { closeDescriptor: options.closeDescriptor }),
    ...(options.adaptStreams === undefined ? {} : { adaptStreams: options.adaptStreams }),
  });
}

function requireAddon(value: unknown): asserts value is VerifiedClaudeCodeSpawnAddon {
  if (value === null || typeof value !== "object") throw makeError("VERIFIED_SPAWN_ADDON_MALFORMED");
  for (const method of ["spawnVerifiedInstalledClaudeCode", "interrupt", "terminate", "wait"]) {
    if (typeof (value as Record<string, unknown>)[method] !== "function") {
      throw makeError("VERIFIED_SPAWN_ADDON_MALFORMED");
    }
  }
}

/** Shared seal-to-native representation for the two closed Claude launch purposes. */
export function claudeCodeSpawnIdentity(
  identityInput: InstalledClaudeCodeSealedIdentity,
): VerifiedClaudeCodeSpawnRequest["identity"] {
  if (identityInput === null || typeof identityInput !== "object" ||
      !(identityInput.cdhash instanceof Uint8Array) || identityInput.cdhash.byteLength !== 20) {
    throw makeError("VERIFIED_SPAWN_SEAL_CDHASH_INVALID");
  }
  let identity: VerifiedClaudeCodeSpawnRequest["identity"];
  try {
    identity = {
      cdhash: Uint8Array.from(identityInput.cdhash),
      device: formatSealedUint64(identityInput.device),
      inode: formatSealedUint64(identityInput.inode),
      size: formatSealedUint64(identityInput.size),
      modificationSeconds: formatSealedUint64(identityInput.modificationSeconds),
      modificationNanoseconds: formatSealedUint64(identityInput.modificationNanoseconds),
    };
  } catch (error) {
    throw makeError("VERIFIED_SPAWN_SEAL_INVALID", error);
  }
  return identity;
}
