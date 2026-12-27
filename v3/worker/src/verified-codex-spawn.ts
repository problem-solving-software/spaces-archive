import { isAbsolute } from "node:path";
import { formatSealedUint64, INSTALLED_CODEX_CDHASH_BYTES, type InstalledCodexSealedIdentity } from "./installed-codex-seal.ts";
import {
  createVerifiedSpawnChild, loadVerifiedSpawnAddon, positiveSpawnBound, requireSpawnResult,
  type VerifiedSpawnChild, type VerifiedSpawnLifecycleAddon, type VerifiedSpawnResult,
  type VerifiedSpawnWaitStatus,
} from "./verified-spawn-child.ts";

export const VERIFIED_CODEX_SPAWN_ADDON_FILENAME = "SpacesWorkerSpawn.node";
export const VERIFIED_CODEX_CDHASH_BYTES = INSTALLED_CODEX_CDHASH_BYTES;

export class VerifiedCodexSpawnError extends Error {
  constructor(readonly code: string, options?: ErrorOptions) {
    super(code, options);
    this.name = "VerifiedCodexSpawnError";
  }
}

export type { InstalledCodexSealedIdentity };
export type VerifiedCodexSpawnResult = VerifiedSpawnResult;
export type VerifiedCodexWaitStatus = VerifiedSpawnWaitStatus;
export type VerifiedCodexChild = VerifiedSpawnChild;

export interface VerifiedCodexSpawnRequest {
  readonly pathHint: string;
  readonly identity: InstalledCodexSealedIdentity;
  readonly providerHome: string;
  readonly executionProfile?: "provider_governed";
}

export interface VerifiedCodexSpawnAddon extends VerifiedSpawnLifecycleAddon {
  spawnVerifiedInstalledCodex(request: VerifiedCodexSpawnRequest): VerifiedSpawnResult;
  spawnVerifiedInstalledCodexObserver?(request: VerifiedCodexObserverSpawnRequest): VerifiedSpawnResult;
}

export interface VerifiedCodexObserverSpawnRequest extends VerifiedCodexSpawnRequest {
  readonly socketPath: string;
}

export interface VerifiedCodexSpawnOptions {
  readonly executablePath: string;
  readonly identity: InstalledCodexSealedIdentity;
  readonly providerHome: string;
  readonly executionProfile?: "provider_governed";
  readonly maximumStdoutBytes?: number;
  readonly maximumStderrBytes?: number;
  readonly addon?: VerifiedCodexSpawnAddon;
  readonly loadAddon?: (path: string) => unknown;
  readonly closeDescriptor?: (descriptor: number) => void;
  readonly adaptStreams?: (result: VerifiedSpawnResult) => {
    readonly stdin: VerifiedSpawnChild["stdin"];
    readonly stdout: ReadableStream<Uint8Array>;
    readonly stderr: ReadableStream<Uint8Array>;
  };
}

export interface VerifiedCodexObserverSpawnOptions extends VerifiedCodexSpawnOptions {
  readonly socketPath: string;
}

const makeError = (code: string, cause?: unknown) =>
  new VerifiedCodexSpawnError(code, cause === undefined ? undefined : { cause });

export function spawnVerifiedInstalledCodex(options: VerifiedCodexSpawnOptions): VerifiedCodexChild {
  return spawnVerifiedCodex(options, "spawnVerifiedInstalledCodex");
}

export function spawnVerifiedInstalledCodexObserver(
  options: VerifiedCodexObserverSpawnOptions,
): VerifiedCodexChild {
  if (!isAbsolute(options.socketPath) || options.socketPath.includes("\0")) {
    throw makeError("VERIFIED_SPAWN_SOCKET_PATH_INVALID");
  }
  return spawnVerifiedCodex(options, "spawnVerifiedInstalledCodexObserver");
}

function spawnVerifiedCodex(
  options: VerifiedCodexSpawnOptions | VerifiedCodexObserverSpawnOptions,
  method: "spawnVerifiedInstalledCodex" | "spawnVerifiedInstalledCodexObserver",
): VerifiedCodexChild {
  if (typeof options.providerHome !== "string" || options.providerHome.length === 0 ||
      !isAbsolute(options.providerHome) || options.providerHome.includes("\0")) {
    throw makeError("VERIFIED_SPAWN_PROVIDER_HOME_INVALID");
  }
  const maximumStdoutBytes = positiveSpawnBound(options.maximumStdoutBytes, 2 * 1024 * 1024, makeError);
  const maximumStderrBytes = positiveSpawnBound(options.maximumStderrBytes, 64 * 1024, makeError);
  if (typeof options.executablePath !== "string" || !isAbsolute(options.executablePath) ||
      options.executablePath.includes("\0")) throw makeError("VERIFIED_SPAWN_SEAL_PATH_INVALID");
  const identity = nativeSealedIdentity(options.identity);
  const addon = options.addon ?? loadVerifiedSpawnAddon<VerifiedCodexSpawnAddon>(
    VERIFIED_CODEX_SPAWN_ADDON_FILENAME, makeError, options.loadAddon,
  );
  requireAddon(addon);
  const launch = addon[method];
  if (typeof launch !== "function") throw makeError("VERIFIED_SPAWN_ADDON_MALFORMED");
  let raw: unknown;
  try {
    const request = {
      pathHint: options.executablePath,
      identity: identity as unknown as InstalledCodexSealedIdentity,
      providerHome: options.providerHome,
      ...(options.executionProfile === undefined
        ? {}
        : { executionProfile: options.executionProfile }),
      ...("socketPath" in options ? { socketPath: options.socketPath } : {}),
    };
    raw = launch(request as VerifiedCodexObserverSpawnRequest);
  } catch (error) {
    throw makeError("VERIFIED_SPAWN_FAILED", error);
  }
  return createVerifiedSpawnChild({
    result: requireSpawnResult(raw, addon, makeError), addon,
    maximumStdoutBytes, maximumStderrBytes, makeError,
    ...(options.closeDescriptor === undefined ? {} : { closeDescriptor: options.closeDescriptor }),
    ...(options.adaptStreams === undefined ? {} : { adaptStreams: options.adaptStreams }),
  });
}

function nativeSealedIdentity(identity: InstalledCodexSealedIdentity) {
  if (identity === null || typeof identity !== "object") throw makeError("VERIFIED_SPAWN_SEAL_INVALID");
  if (!(identity.cdhash instanceof Uint8Array) || identity.cdhash.byteLength !== VERIFIED_CODEX_CDHASH_BYTES) {
    throw makeError("VERIFIED_SPAWN_SEAL_CDHASH_INVALID");
  }
  try {
    return {
      cdhash: Uint8Array.from(identity.cdhash),
      device: formatSealedUint64(identity.device), inode: formatSealedUint64(identity.inode),
      size: formatSealedUint64(identity.size),
      modificationSeconds: formatSealedUint64(identity.modificationSeconds),
      modificationNanoseconds: formatSealedUint64(identity.modificationNanoseconds),
    };
  } catch (error) {
    throw makeError("VERIFIED_SPAWN_SEAL_INVALID", error);
  }
}

function requireAddon(value: unknown): asserts value is VerifiedCodexSpawnAddon {
  if (value === null || typeof value !== "object") throw makeError("VERIFIED_SPAWN_ADDON_MALFORMED");
  for (const method of ["spawnVerifiedInstalledCodex", "interrupt", "terminate", "wait"]) {
    if (typeof (value as Record<string, unknown>)[method] !== "function") {
      throw makeError("VERIFIED_SPAWN_ADDON_MALFORMED");
    }
  }
}
