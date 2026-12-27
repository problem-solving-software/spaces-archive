import { closeSync, createReadStream, fstatSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  formatSealedUint64,
  INSTALLED_CODEX_CDHASH_BYTES,
  type InstalledCodexSealedIdentity,
} from "./installed-codex-seal.ts";
import { type DiagnosticBodies } from "./codex-compatibility-artifact.ts";
import { hasExactCodexAddonExports } from "./codex-addon-export-validation.ts";

const addonName = "SpacesWorkerSpawn.node";
const outputLimit = 64 * 1024;

interface NativeIdentity {
  readonly cdhash: Uint8Array;
  readonly device: string;
  readonly inode: string;
  readonly size: string;
  readonly modificationSeconds: string;
  readonly modificationNanoseconds: string;
}

interface NativeResult { readonly handle: object; readonly stdin: number; readonly stdout: number; readonly stderr: number; }
interface NativeStatus {
  readonly exited: boolean;
  readonly code: number;
  readonly signal: number;
  readonly schema?: Uint8Array;
  readonly v2Schema?: Uint8Array;
  readonly clientRequests?: Uint8Array;
  readonly clientNotifications?: Uint8Array;
  readonly serverNotifications?: Uint8Array;
  readonly initializeResponse?: Uint8Array;
}
interface DiagnosticAddon {
  spawnVerifiedInstalledCodexVersion(request: { identity: NativeIdentity; diagnostic: true }): NativeResult;
  spawnVerifiedInstalledCodexSchema(request: { identity: NativeIdentity; diagnostic: true }): NativeResult;
  wait(handle: object): Promise<NativeStatus>;
  terminate(handle: object): number;
}

export interface DiagnosticNativeRun {
  readonly version: string;
  readonly candidateSeal: Uint8Array;
  readonly bodies: DiagnosticBodies;
}

export async function runDiagnosticNativeCollection(
  identity: InstalledCodexSealedIdentity,
): Promise<DiagnosticNativeRun> {
  const addon = loadAddon();
  const nativeIdentity = toNativeIdentity(identity);
  validateInheritedDiagnosticArtifact();
  const versionStatus = await runChild(addon, addon.spawnVerifiedInstalledCodexVersion({
    identity: nativeIdentity, diagnostic: true,
  }));
  const version = new TextDecoder("utf-8", { fatal: true }).decode(versionStatus.stdout).replace(/\n$/, "");
  const schemaStatus = await runChild(addon, addon.spawnVerifiedInstalledCodexSchema({
    identity: nativeIdentity, diagnostic: true,
  }));
  const bodies = [schemaStatus.schema, schemaStatus.v2Schema, schemaStatus.clientRequests,
    schemaStatus.clientNotifications, schemaStatus.serverNotifications, schemaStatus.initializeResponse];
  if (bodies.some((body) => !(body instanceof Uint8Array) || body.byteLength === 0)) {
    throw new Error("DIAGNOSTIC_BODY_MISSING");
  }
  const candidateSeal = encodeSeal(identity);
  return {
    version, candidateSeal,
    bodies: bodies.map((body) => Uint8Array.from(body!)) as unknown as DiagnosticBodies,
  };
}

function validateInheritedDiagnosticArtifact(): void {
  const facts = fstatSync(5);
  const mode = facts.mode & 0o7777;
  const uid = typeof process.geteuid === "function" ? process.geteuid() : -1;
  if (!facts.isFile() || facts.uid !== uid || facts.nlink !== 1 || mode !== 0o600) {
    throw new Error("DIAGNOSTIC_ARTIFACT_FD_INVALID");
  }
}

function loadAddon(): DiagnosticAddon {
  const path = join(dirname(process.execPath), addonName);
  const module: { exports: unknown } = { exports: {} };
  process.dlopen(module, path);
  if (!hasExactCodexAddonExports(module.exports)) throw new Error("DIAGNOSTIC_ADDON_MALFORMED");
  return module.exports as DiagnosticAddon;
}

async function runChild(addon: DiagnosticAddon, child: NativeResult): Promise<NativeStatus & { stdout: Uint8Array }> {
  closeSync(child.stdin);
  const stdout = readDescriptor(child.stdout);
  const stderr = readDescriptor(child.stderr);
  let wait: Promise<NativeStatus>;
  try { wait = addon.wait(child.handle); } catch (error) {
    addon.terminate(child.handle); await Promise.allSettled([stdout, stderr]); throw error;
  }
  try {
    const [stdoutBytes, stderrBytes, status] = await Promise.all([stdout, stderr, wait]);
    if (stderrBytes.byteLength !== 0 || !status.exited || status.code !== 0 || status.signal !== 0) {
      throw new Error("DIAGNOSTIC_CHILD_STATUS_INVALID");
    }
    return { ...status, stdout: stdoutBytes };
  } catch (error) {
    try { addon.terminate(child.handle); } catch { /* exact wait reports the original failure */ }
    await Promise.allSettled([stdout, stderr, wait]);
    throw error;
  }
}

async function readDescriptor(fd: number): Promise<Uint8Array> {
  const stream = createReadStream("", { fd, autoClose: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const bytes = chunk as Uint8Array;
    total += bytes.byteLength;
    if (total > outputLimit) throw new Error("DIAGNOSTIC_OUTPUT_LIMIT_EXCEEDED");
    chunks.push(Uint8Array.from(bytes));
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
  return output;
}

function toNativeIdentity(identity: InstalledCodexSealedIdentity): NativeIdentity {
  if (!(identity.cdhash instanceof Uint8Array) || identity.cdhash.byteLength !== INSTALLED_CODEX_CDHASH_BYTES) {
    throw new Error("DIAGNOSTIC_SEAL_INVALID");
  }
  return {
    cdhash: Uint8Array.from(identity.cdhash), device: formatSealedUint64(identity.device),
    inode: formatSealedUint64(identity.inode), size: formatSealedUint64(identity.size),
    modificationSeconds: formatSealedUint64(identity.modificationSeconds),
    modificationNanoseconds: formatSealedUint64(identity.modificationNanoseconds),
  };
}

function encodeSeal(identity: InstalledCodexSealedIdentity): Uint8Array {
  const output = new Uint8Array(60);
  output.set(identity.cdhash);
  for (const [index, value] of [identity.device, identity.inode, identity.size,
    identity.modificationSeconds, identity.modificationNanoseconds].entries()) {
    let remaining = value;
    for (let byte = 7; byte >= 0; byte -= 1) { output[20 + index * 8 + byte] = Number(remaining & 0xffn); remaining >>= 8n; }
  }
  return output;
}
