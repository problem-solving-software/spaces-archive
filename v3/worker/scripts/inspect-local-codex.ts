import { closeSync, createReadStream, fstatSync, readSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  DIAGNOSTIC_CONTAINER_MAX_BYTES,
  DIAGNOSTIC_BODY_MAX_BYTES,
  encodeCompatibilityArtifact,
  decodeCompatibilityArtifact,
  type DiagnosticObservation,
} from "../src/codex-compatibility-artifact.ts";
import { canonicalForeignSchemaSha256, canonicalJson, parseStrictJsonBytes, validateJsonComplexity } from "../src/codex-schema-canonicalization.ts";
import { hasExactCodexAddonExports } from "../src/codex-addon-export-validation.ts";

const HELPER = "./local-codex-image-report";
const MAX_STDOUT = 4096;
const VERSION_STDOUT = 512;
const MAX_STDERR = 65536;
const SEAL_HEX_BYTES = 120;
const encoder = new TextEncoder();
const MAX_VERIFY_INPUT = DIAGNOSTIC_CONTAINER_MAX_BYTES;

interface Identity { readonly cdhash: Uint8Array; readonly device: string; readonly inode: string; readonly size: string; readonly modificationSeconds: string; readonly modificationNanoseconds: string; }
interface Child { readonly handle: object; readonly stdin: number; readonly stdout: number; readonly stderr: number; }
interface Addon {
  spawnVerifiedInstalledCodexVersion(request: { identity: Identity; diagnostic: true }): Child;
  spawnVerifiedInstalledCodexSchema(request: { identity: Identity; diagnostic: true }): Child;
  wait(handle: object): Promise<{ exited: boolean; code: number; signal: number; schema?: Uint8Array; v2Schema?: Uint8Array; clientRequests?: Uint8Array; clientNotifications?: Uint8Array; serverNotifications?: Uint8Array; initializeResponse?: Uint8Array }>;
  terminate(handle: object): number;
}

function fail(code: string, cause?: unknown): never { throw new Error(code, cause === undefined ? undefined : { cause }); }

function validateArtifact(): void {
  const facts = fstatSync(5);
  const mode = facts.mode & 0o7777;
  const uid = typeof process.geteuid === "function" ? process.geteuid() : -1;
  if (!facts.isFile() || facts.uid !== uid || facts.nlink !== 1 || mode !== 0o600 || facts.size !== 0) {
    fail("ARTIFACT_FD_INVALID");
  }
}

async function readHelper(): Promise<Uint8Array> {
  const child = Bun.spawn([HELPER], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { PATH: "/usr/bin:/bin", LC_ALL: "C", LANG: "C" } });
  const [stdout, stderr, status] = await Promise.all([
    readBounded(child.stdout, MAX_STDOUT), readBounded(child.stderr, MAX_STDERR), child.exited,
  ]);
  if (status !== 0 || stderr.byteLength !== 0) fail("IMAGE_REPORT_FAILED");
  if (stdout.byteLength !== SEAL_HEX_BYTES + 1 || stdout.at(-1) !== 0x0a) fail("IMAGE_REPORT_INVALID");
  const text = new TextDecoder("ascii", { fatal: true }).decode(stdout);
  if (!/^[0-9a-f]{120}\n$/.test(text)) fail("IMAGE_REPORT_INVALID");
  return Uint8Array.from(Buffer.from(text.slice(0, -1), "hex"));
}

async function readBounded(stream: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array> {
  if (stream === null) fail("IMAGE_PIPE_INVALID");
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    if (total > limit) fail("IMAGE_OUTPUT_LIMIT_EXCEEDED");
    chunks.push(next.value);
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
  return output;
}

async function observe(): Promise<DiagnosticObservation> {
  const before = await readHelper();
  const run = await collectNative(before);
  const after = await readHelper();
  if (Buffer.from(before).compare(Buffer.from(after)) !== 0 ||
      Buffer.from(run.candidateSeal).compare(Buffer.from(before)) !== 0) fail("IMAGE_SEAL_CHANGED");
  if (run.version.length === 0 || encoder.encode(run.version).byteLength > 256 ||
      !/^[\x20-\x7e]+$/.test(run.version)) fail("VERSION_INVALID");
  const bodies = run.bodies.map((body) => {
    if (body.byteLength > DIAGNOSTIC_BODY_MAX_BYTES) fail("BODY_LIMIT_EXCEEDED");
    return canonicalizeGeneratedSchema(body);
  }) as unknown as DiagnosticObservation["bodies"];
  return Object.freeze({ version: run.version, candidateSeal: before, bodies });
}

function loadAddon(): Addon {
  const addonPath = process.env.SPACES_CODEX_INSPECTOR_ADDON;
  if (typeof addonPath !== "string" || !addonPath.startsWith("/") || addonPath.includes("\0") ||
      !addonPath.endsWith("/SpacesWorkerSpawn.node")) fail("ADDON_PATH_INVALID");
  const module: { exports: unknown } = { exports: {} };
  process.dlopen(module, addonPath);
  if (!hasExactCodexAddonExports(module.exports)) fail("ADDON_MALFORMED");
  return module.exports as Addon;
}

function nativeIdentity(seal: Uint8Array): Identity {
  const decimal = (offset: number): string => {
    let value = 0n; for (let index = 0; index < 8; index += 1) value = (value << 8n) | BigInt(seal[offset + index]!); return value.toString();
  };
  return { cdhash: Uint8Array.from(seal.slice(0, 20)), device: decimal(20), inode: decimal(28), size: decimal(36), modificationSeconds: decimal(44), modificationNanoseconds: decimal(52) };
}

async function collectNative(seal: Uint8Array): Promise<{ version: string; candidateSeal: Uint8Array; bodies: DiagnosticObservation["bodies"] }> {
  const addon = loadAddon();
  const identity = nativeIdentity(seal);
  const version = await nativeChild(addon, addon.spawnVerifiedInstalledCodexVersion({ identity, diagnostic: true }), VERSION_STDOUT);
  const schema = await nativeChild(addon, addon.spawnVerifiedInstalledCodexSchema({ identity, diagnostic: true }), MAX_STDERR);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(version.stdout);
  if (!text.endsWith("\n") || text.slice(0, -1).includes("\n")) fail("VERSION_INVALID");
  const bodies = [schema.schema, schema.v2Schema, schema.clientRequests, schema.clientNotifications, schema.serverNotifications, schema.initializeResponse];
  if (bodies.some((body) => !(body instanceof Uint8Array) || body.byteLength === 0)) fail("BODY_MISSING");
  return { version: text.slice(0, -1), candidateSeal: seal, bodies: bodies as unknown as DiagnosticObservation["bodies"] };
}

export async function nativeChild(addon: Addon, child: Child, stdoutLimit = MAX_STDOUT): Promise<{ stdout: Uint8Array; schema?: Uint8Array; v2Schema?: Uint8Array; clientRequests?: Uint8Array; clientNotifications?: Uint8Array; serverNotifications?: Uint8Array; initializeResponse?: Uint8Array }> {
  closeSync(child.stdin);
  const stdout = readDescriptor(child.stdout, stdoutLimit);
  const stderr = readDescriptor(child.stderr, MAX_STDERR);
  let waitCompleted = false;
  let waitRejected = false;
  let waitError: unknown;
  let waited: Promise<Awaited<ReturnType<Addon["wait"]>>>;
  try {
    waited = Promise.resolve(addon.wait(child.handle)).then((value) => { waitCompleted = true; return value; }, (error) => { waitCompleted = true; waitRejected = true; waitError = error; throw error; });
  } catch (error) {
    try { addon.terminate(child.handle); } catch { /* preserve the synchronous wait cause */ }
    await Promise.allSettled([stdout, stderr]);
    throw error;
  }
  try {
    const [out, , status] = await Promise.all([stdout, stderr, waited]);
    if (status === null || typeof status !== "object" || status.exited !== true || !Number.isSafeInteger(status.code) || status.code !== 0 || status.signal !== 0) fail("CHILD_STATUS_INVALID");
    for (const key of ["schema", "v2Schema", "clientRequests", "clientNotifications", "serverNotifications", "initializeResponse"] as const) {
      const value = status[key];
      if (value !== undefined && (!(value instanceof Uint8Array) || value.byteLength === 0 || value.byteLength > DIAGNOSTIC_BODY_MAX_BYTES)) fail("SPAWN_SCHEMA_EVIDENCE_INVALID");
    }
    return { ...status, stdout: out };
  } catch (error) {
    if (waitCompleted && waitRejected) {
      const code = auditedNativeCode(waitError);
      if (code !== undefined) {
        await Promise.allSettled([stdout, stderr, waited]);
        throw Object.assign(new Error(code), { code, cause: waitError });
      }
      try { addon.terminate(child.handle); } catch (terminationError) {
        await Promise.allSettled([stdout, stderr, waited]);
        throw Object.assign(new Error("SPAWN_CLEANUP_FAILED"), { cause: new AggregateError([error, terminationError]) });
      }
      await Promise.allSettled([stdout, stderr, waited]);
      throw error;
    }
    if (waitCompleted) { await Promise.allSettled([stdout, stderr, waited]); throw error; }
    try { addon.terminate(child.handle); } catch (terminationError) { await Promise.allSettled([stdout, stderr, waited]); throw Object.assign(new Error("SPAWN_CLEANUP_FAILED"), { cause: new AggregateError([error, terminationError]) }); }
    await Promise.allSettled([stdout, stderr, waited]); throw error;
  }
}

function auditedNativeCode(error: unknown): "SPAWN_SCHEMA_EVIDENCE_INVALID" | "SPAWN_RESULT_INVALID" | undefined {
  try {
    if (error === null || (typeof error !== "object" && typeof error !== "function")) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(error, "code");
    if (descriptor === undefined || !("value" in descriptor)) return undefined;
    return descriptor.value === "SPAWN_SCHEMA_EVIDENCE_INVALID" || descriptor.value === "SPAWN_RESULT_INVALID" ? descriptor.value : undefined;
  } catch { return undefined; }
}

export function canonicalizeGeneratedSchema(bytes: Uint8Array): Uint8Array {
  try {
    const value = parseStrictJsonBytes(bytes);
    validateJsonComplexity(value);
    return encoder.encode(canonicalJson(value));
  } catch (error) { fail("BODY_JSON_INVALID", error); }
}

async function readDescriptor(fd: number, limit: number): Promise<Uint8Array> {
  const stream = createReadStream("", { fd, autoClose: true }); const chunks: Uint8Array[] = []; let total = 0;
  for await (const chunk of stream) { const bytes = chunk as Uint8Array; total += bytes.byteLength; if (total > limit) fail("CHILD_OUTPUT_LIMIT_EXCEEDED"); chunks.push(Uint8Array.from(bytes)); }
  const output = new Uint8Array(total); let offset = 0; for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; } return output;
}

function writeAll(bytes: Uint8Array): void {
  if (bytes.byteLength > DIAGNOSTIC_CONTAINER_MAX_BYTES) fail("ARTIFACT_LIMIT_EXCEEDED");
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = writeSync(5, bytes, offset, bytes.byteLength - offset);
    if (written <= 0) fail("ARTIFACT_WRITE_FAILED");
    offset += written;
  }
}

function readVerifyInput(): Uint8Array {
  const chunks: Uint8Array[] = []; let total = 0; const buffer = new Uint8Array(65536);
  for (;;) { const count = readSync(0, buffer, 0, buffer.byteLength, null); if (count === 0) break; total += count; if (total > MAX_VERIFY_INPUT) fail("VERIFY_INPUT_LIMIT_EXCEEDED"); chunks.push(Uint8Array.from(buffer.subarray(0, count))); }
  const output = new Uint8Array(total); let offset = 0; for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; } return output;
}

export interface VerificationSummary { readonly version: string; readonly schema_sha256: string; readonly v2_schema_sha256: string; readonly body_digests: readonly string[]; readonly seal_sha256: string; readonly artifact_sha256: string; readonly artifact_size_bytes: number; readonly label_development_only: true; }

export function verifyCompatibilityArtifact(bytes: Uint8Array): VerificationSummary {
  if (bytes.byteLength > MAX_VERIFY_INPUT) fail("VERIFY_INPUT_LIMIT_EXCEEDED");
  const artifact = decodeCompatibilityArtifact(bytes);
  validateObservationPair(artifact.observations[0], artifact.observations[1]);
  const first = artifact.observations[0];
  const bodyDigests = first.bodies.map(canonicalForeignSchemaSha256);
  return { version: first.version, schema_sha256: bodyDigests[0]!, v2_schema_sha256: bodyDigests[1]!, body_digests: bodyDigests, seal_sha256: first.manifest.candidate_seal_sha256, artifact_sha256: createHash("sha256").update(bytes).digest("hex"), artifact_size_bytes: bytes.byteLength, label_development_only: true };
}

export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 1 || (args[0] !== "--collect" && args[0] !== "--verify")) fail("ARGUMENTS_INVALID");
  if (args[0] === "--verify") { const summary = verifyCompatibilityArtifact(readVerifyInput()); const output = encoder.encode(`${canonicalJson(summary)}\n`); if (output.byteLength > MAX_STDOUT) fail("VERIFY_OUTPUT_LIMIT_EXCEEDED"); writeSync(1, output); return; }
  validateArtifact();
  const first = await observe();
  const second = await observe();
  validateObservationPair(first, second);
  writeAll(encodeCompatibilityArtifact([first, second]));
}

export function validateObservationPair(
  first: Pick<DiagnosticObservation, "version" | "bodies"> & Partial<Pick<DiagnosticObservation, "candidateSeal">>,
  second: Pick<DiagnosticObservation, "version" | "bodies"> & Partial<Pick<DiagnosticObservation, "candidateSeal">>,
): void {
  if (first.bodies.length !== 6 || second.bodies.length !== 6 || first.version !== second.version ||
      (first.candidateSeal !== undefined || second.candidateSeal !== undefined) &&
        (first.candidateSeal === undefined || second.candidateSeal === undefined || Buffer.from(first.candidateSeal).compare(Buffer.from(second.candidateSeal)) !== 0) ||
      first.bodies.some((body, index) => canonicalForeignSchemaSha256(body) !== canonicalForeignSchemaSha256(second.bodies[index]!))) {
    fail("OBSERVATIONS_MISMATCH");
  }
}

if (import.meta.main) {
  main().catch((error) => {
    const code = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : "INSPECTION_FAILED";
    process.stderr.write(`${code}\n`);
    process.exitCode = 1;
  });
}
