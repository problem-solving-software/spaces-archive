/**
 * Closed, verified execution of the two operation-19 discovery commands.
 *
 * This wrapper deliberately does not expose a child. A caller chooses only one of two named
 * operations, supplies only the candidate native seal, and receives bounded
 * bytes after the exact native reap. The addon — not TypeScript — owns executable selection,
 * argv, environment, cwd derivation, process identity, signals, and the one-live-child fence.
 */

import { closeSync, createReadStream } from "node:fs";
import { dirname, join } from "node:path";
import {
  formatSealedUint64,
  INSTALLED_CODEX_CDHASH_BYTES,
  type InstalledCodexSealedIdentity,
} from "./installed-codex-seal.ts";
import {
  VERIFIED_CODEX_SPAWN_ADDON_FILENAME,
  type VerifiedCodexSpawnRequest,
  type VerifiedCodexSpawnResult,
  type VerifiedCodexWaitStatus,
} from "./verified-codex-spawn.ts";
import { hasExactCodexAddonExports } from "./codex-addon-export-validation.ts";

const VERSION_STDOUT_LIMIT = 512;
const SCHEMA_STDOUT_LIMIT = 64 * 1024;
const STDERR_LIMIT = 64 * 1024;
const SCHEMA_EVIDENCE_LIMIT = 16 * 1024 * 1024;
const NANOSECONDS_PER_SECOND = 1_000_000_000n;

export class VerifiedCodexDiscoveryError extends Error {
  constructor(readonly code: string, options?: ErrorOptions) {
    super(code, options);
    this.name = "VerifiedCodexDiscoveryError";
  }
}

export interface NativeDiscoveryIdentity {
  readonly cdhash: Uint8Array;
  readonly device: string;
  readonly inode: string;
  readonly size: string;
  readonly modificationSeconds: string;
  readonly modificationNanoseconds: string;
}

export interface VerifiedCodexDiscoveryRequest {
  readonly identity: NativeDiscoveryIdentity;
}

export interface VerifiedCodexDiscoveryWaitStatus extends VerifiedCodexWaitStatus {
  readonly schema?: Uint8Array;
  readonly v2Schema?: Uint8Array;
  readonly clientRequests?: Uint8Array;
  readonly clientNotifications?: Uint8Array;
}

/** Codex's seven operations within the shared native module; no generic mode callback. */
export interface VerifiedCodexDiscoveryAddon {
  spawnVerifiedInstalledCodex(request: VerifiedCodexSpawnRequest): VerifiedCodexSpawnResult;
  spawnVerifiedInstalledCodexVersion(
    request: VerifiedCodexDiscoveryRequest,
  ): VerifiedCodexSpawnResult;
  spawnVerifiedInstalledCodexSchema(
    request: VerifiedCodexDiscoveryRequest,
  ): VerifiedCodexSpawnResult;
  interrupt(handle: object): number;
  terminate(handle: object): number;
  closeEnrollmentMainOutput(): number;
  wait(handle: object): Promise<VerifiedCodexDiscoveryWaitStatus> | VerifiedCodexDiscoveryWaitStatus;
}

export interface VerifiedCodexDiscoveryOptions {
  readonly mode: "version" | "schema";
  readonly identity: InstalledCodexSealedIdentity;
  /** Test-only injection. Production loads the sibling signed addon. */
  readonly addon?: VerifiedCodexDiscoveryAddon;
  /** Test-only loader seam; the resolved addon path cannot be varied. */
  readonly loadAddon?: (path: string) => unknown;
}

export interface VerifiedCodexDiscoveryResult {
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly exitCode: number;
  readonly schema?: Uint8Array;
  readonly v2Schema?: Uint8Array;
  readonly clientRequests?: Uint8Array;
  readonly clientNotifications?: Uint8Array;
}

/** Runs one named discovery command and returns only after its exact reap. */
export async function runVerifiedInstalledCodexDiscovery(
  options: VerifiedCodexDiscoveryOptions,
): Promise<VerifiedCodexDiscoveryResult> {
  if (options.mode !== "version" && options.mode !== "schema") {
    throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_MODE_INVALID");
  }
  const identity = nativeIdentity(options.identity);
  const addon = options.addon ?? loadAddon(options.loadAddon);
  requireExactAddon(addon);

  let raw: unknown;
  try {
    const request = { identity };
    raw = options.mode === "version"
      ? addon.spawnVerifiedInstalledCodexVersion(request)
      : addon.spawnVerifiedInstalledCodexSchema(request);
  } catch (error) {
    throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_SPAWN_FAILED", {
      cause: error,
    });
  }

  const spawned = await requireResult(raw, addon);
  try {
    closeSync(spawned.stdin);
  } catch (error) {
    await terminateAndReap(addon, spawned.handle);
    closeDescriptor(spawned.stdout);
    closeDescriptor(spawned.stderr);
    throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_STDIN_CLOSE_FAILED", {
      cause: error,
    });
  }

  // Queue the sole authoritative wait before reading. If either reader fails, this same promise
  // remains the one reap; cleanup terminates the child and awaits it rather than starting a
  // second wait or releasing the native slot on an EOF guess.
  let wait: Promise<VerifiedCodexDiscoveryWaitStatus>;
  let waitCompleted = false;
  let waitRejected = false;
  let waitError: unknown;
  try {
    wait = Promise.resolve(addon.wait(spawned.handle)).then(
      (status) => { waitCompleted = true; return status; },
      (error) => { waitCompleted = true; waitRejected = true; waitError = error; throw error; },
    );
  } catch (error) {
    await terminateAndReap(addon, spawned.handle);
    closeDescriptor(spawned.stdout);
    closeDescriptor(spawned.stderr);
    throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_WAIT_FAILED", { cause: error });
  }
  const stdout = readBoundedDescriptor(
    spawned.stdout,
    options.mode === "version" ? VERSION_STDOUT_LIMIT : SCHEMA_STDOUT_LIMIT,
    "VERIFIED_DISCOVERY_STDOUT_LIMIT_EXCEEDED",
  );
  const stderr = readBoundedDescriptor(
    spawned.stderr,
    STDERR_LIMIT,
    "VERIFIED_DISCOVERY_STDERR_LIMIT_EXCEEDED",
  );

  let completed: [Uint8Array, Uint8Array, VerifiedCodexDiscoveryWaitStatus];
  try {
    completed = await Promise.all([stdout, stderr, wait]);
  } catch (error) {
    if (waitCompleted && !waitRejected) {
      await Promise.allSettled([stdout, stderr, wait]);
      if (error instanceof VerifiedCodexDiscoveryError) throw error;
      throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_FAILED", { cause: error });
    }
    const auditedCode = waitCompleted && waitRejected
      ? auditedNativeRejectionCode(waitError)
      : undefined;
    if (auditedCode !== undefined) {
      await Promise.allSettled([stdout, stderr, wait]);
      throw new VerifiedCodexDiscoveryError(
        auditedCode,
        { cause: waitError },
      );
    }
    // A read bound can fire while the child is blocked writing its other pipe. Terminate first,
    // then let both readers settle and await the already-queued exact reap.
    try {
      const outcome = addon.terminate(spawned.handle);
      if (outcome !== 0) {
        throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_TERMINATE_FAILED");
      }
    } catch (cleanupError) {
      await Promise.allSettled([stdout, stderr, wait]);
      throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_CLEANUP_FAILED", {
        cause: new AggregateError([error, cleanupError]),
      });
    }
    const settled = await Promise.allSettled([stdout, stderr, wait]);
    if (settled[2]?.status !== "fulfilled") {
      throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_CLEANUP_FAILED", {
        cause: new AggregateError([error, settled[2]?.reason]),
      });
    }
    if (error instanceof VerifiedCodexDiscoveryError) throw error;
    throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_FAILED", { cause: error });
  }
  const [stdoutBytes, stderrBytes, status] = completed;
  // The wait has already performed the exact reap. Validate outside the cleanup catch so a
  // signalled-but-accounted child is reported as bad discovery status without trying to signal
  // its now-stale handle.
  if (
    status === null || typeof status !== "object" ||
    status.exited !== true || !Number.isSafeInteger(status.code) ||
    status.code < 0 || status.signal !== 0
  ) {
    throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_WAIT_STATUS_INVALID");
  }
  if (options.mode === "schema") {
    const evidence = [status.schema, status.v2Schema, status.clientRequests, status.clientNotifications];
    if (evidence.some((bytes) =>
      !(bytes instanceof Uint8Array) || bytes.byteLength === 0 ||
      bytes.byteLength > SCHEMA_EVIDENCE_LIMIT
    )) {
      throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_SCHEMA_EVIDENCE_INVALID");
    }
    return {
      stdout: stdoutBytes, stderr: stderrBytes, exitCode: status.code,
      schema: Uint8Array.from(status.schema!),
      v2Schema: Uint8Array.from(status.v2Schema!),
      clientRequests: Uint8Array.from(status.clientRequests!),
      clientNotifications: Uint8Array.from(status.clientNotifications!),
    };
  }
  return { stdout: stdoutBytes, stderr: stderrBytes, exitCode: status.code };
}

type AuditedNativeRejection = "SPAWN_SCHEMA_EVIDENCE_INVALID" | "SPAWN_RESULT_INVALID";

function auditedNativeRejectionCode(error: unknown): AuditedNativeRejection | undefined {
  try {
    if (error === null || (typeof error !== "object" && typeof error !== "function")) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(error, "code");
    if (descriptor === undefined || !("value" in descriptor)) return undefined;
    return descriptor.value === "SPAWN_SCHEMA_EVIDENCE_INVALID" || descriptor.value === "SPAWN_RESULT_INVALID"
      ? descriptor.value
      : undefined;
  } catch { return undefined; }
}


function nativeIdentity(identity: InstalledCodexSealedIdentity): NativeDiscoveryIdentity {
  if (
    identity === null || typeof identity !== "object" ||
    !(identity.cdhash instanceof Uint8Array) ||
    identity.cdhash.byteLength !== INSTALLED_CODEX_CDHASH_BYTES ||
    typeof identity.modificationNanoseconds !== "bigint" ||
    identity.modificationNanoseconds < 0n ||
    identity.modificationNanoseconds >= NANOSECONDS_PER_SECOND
  ) {
    throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_SEAL_INVALID");
  }
  try {
    return {
      cdhash: Uint8Array.from(identity.cdhash),
      device: formatSealedUint64(identity.device),
      inode: formatSealedUint64(identity.inode),
      size: formatSealedUint64(identity.size),
      modificationSeconds: formatSealedUint64(identity.modificationSeconds),
      modificationNanoseconds: formatSealedUint64(identity.modificationNanoseconds),
    };
  } catch (error) {
    throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_SEAL_INVALID", { cause: error });
  }
}

function loadAddon(load?: (path: string) => unknown): VerifiedCodexDiscoveryAddon {
  const path = join(dirname(process.execPath), VERIFIED_CODEX_SPAWN_ADDON_FILENAME);
  try {
    if (load !== undefined) return load(path) as VerifiedCodexDiscoveryAddon;
    const module: { exports: unknown } = { exports: {} };
    process.dlopen(module, path);
    return module.exports as VerifiedCodexDiscoveryAddon;
  } catch (error) {
    throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_ADDON_UNAVAILABLE", {
      cause: error,
    });
  }
}

function requireExactAddon(addon: unknown): asserts addon is VerifiedCodexDiscoveryAddon {
  if (!hasExactCodexAddonExports(addon)) {
    throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_ADDON_MALFORMED");
  }
}

async function requireResult(
  raw: unknown,
  addon: VerifiedCodexDiscoveryAddon,
): Promise<VerifiedCodexSpawnResult> {
  if (raw === null || typeof raw !== "object") {
    throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_RESULT_INVALID");
  }
  const record = raw as Record<string, unknown>;
  const handle = record.handle;
  if (handle === null || typeof handle !== "object") {
    throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_RESULT_INVALID");
  }
  const exactKeys = ["handle", "stderr", "stdin", "stdout"];
  const descriptors = [record.stdin, record.stdout, record.stderr];
  if (
    JSON.stringify(Object.keys(record).sort()) !== JSON.stringify(exactKeys) ||
    descriptors.some((value) => !Number.isSafeInteger(value) || (value as number) < 0) ||
    new Set(descriptors).size !== descriptors.length
  ) {
    await terminateAndReap(addon, handle);
    throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_RESULT_INVALID");
  }
  return {
    handle,
    stdin: descriptors[0] as number,
    stdout: descriptors[1] as number,
    stderr: descriptors[2] as number,
  };
}

async function terminateAndReap(
  addon: VerifiedCodexDiscoveryAddon,
  handle: object,
): Promise<void> {
  try {
    const outcome = addon.terminate(handle);
    if (outcome !== 0) throw new Error("terminate refused");
    await addon.wait(handle);
  } catch (error) {
    throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_CLEANUP_FAILED", { cause: error });
  }
}

async function readBoundedDescriptor(
  descriptor: number,
  maximumBytes: number,
  code: string,
): Promise<Uint8Array> {
  const stream = createReadStream("", { fd: descriptor, autoClose: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
      total += bytes.byteLength;
      if (total > maximumBytes) {
        stream.destroy();
        throw new VerifiedCodexDiscoveryError(code);
      }
      chunks.push(Uint8Array.from(bytes));
    }
  } catch (error) {
    if (error instanceof VerifiedCodexDiscoveryError) throw error;
    throw new VerifiedCodexDiscoveryError("VERIFIED_DISCOVERY_READ_FAILED", { cause: error });
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function closeDescriptor(descriptor: number): void {
  try {
    closeSync(descriptor);
  } catch {
    // The native reap, not an already-closed pipe, is the lifecycle authority.
  }
}
