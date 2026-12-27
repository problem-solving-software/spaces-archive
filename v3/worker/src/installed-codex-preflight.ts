/**
 * The bounded Worker-side preflight probe for the one installed Codex
 * app-server.
 *
 * This module answers exactly one question — what does the installed
 * executable actually report right now — and it answers it with observation,
 * never with the pinned constants. That distinction is the whole point: a
 * probe that echoed `CODEX_APP_SERVER_SUPPORTED_SCHEMA` back at the Host would
 * be a tautology, and the Host's comparison against it would prove nothing.
 * So nothing here imports a pinned schema digest or version; the digests are
 * decoded from what the child produced.
 *
 * Production delegates creation and descriptor custody of its empty `0700`
 * HOME to the native addon. TypeScript creates a path only for the explicit
 * compatibility test seam, and removes it whether that seam succeeds or fails.
 */

import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INSTALLED_CODEX_EXECUTABLE_PATH } from "../../shared/ts/installed-codex-profile.ts";
import {
  CodexAppServerError,
  discoverCodexAppServerThroughTransport,
  type CodexDiscoveryTransport,
  isolatedCodexEnvironment,
} from "./codex-app-server-adapter.ts";
import {
  readInstalledCodexSealFromEnvironment,
  InstalledCodexSealError,
  type InstalledCodexSealedIdentity,
} from "./installed-codex-seal.ts";
import { runVerifiedInstalledCodexDiscovery } from "./verified-codex-discovery.ts";

/** The exact number of raw bytes in each observed schema digest. */
export const INSTALLED_CODEX_PREFLIGHT_SCHEMA_DIGEST_BYTES = 32;

/**
 * The inclusive upper bound on the reported version's printable-ASCII length.
 *
 * A u16 length prefix could carry far more; the bound is deliberately much
 * tighter than the field can express so an unexpected provider cannot inflate
 * the body the Host must decode.
 */
export const INSTALLED_CODEX_PREFLIGHT_MAXIMUM_VERSION_BYTES = 256;

/** The exact maximum encoded body size: length prefix, version, two digests. */
export const INSTALLED_CODEX_PREFLIGHT_MAXIMUM_BODY_BYTES = 2 +
  INSTALLED_CODEX_PREFLIGHT_MAXIMUM_VERSION_BYTES +
  2 * INSTALLED_CODEX_PREFLIGHT_SCHEMA_DIGEST_BYTES;

const LOWERCASE_SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Raised when the probe cannot produce evidence it is willing to stand behind.
 *
 * Deliberately distinct from `CodexAppServerError`: a discovery failure means
 * the installation is unusable, while these codes mean the probe itself
 * refused — the caller must not treat the two as interchangeable.
 */
export class InstalledCodexPreflightError extends Error {
  constructor(readonly code: string, options?: ErrorOptions) {
    super(code, options);
    this.name = "InstalledCodexPreflightError";
  }
}

/** What the installed executable reported, decoded but not yet encoded. */
export interface InstalledCodexPreflightObservation {
  readonly version: string;
  readonly schemaSha256: Uint8Array;
  readonly v2SchemaSha256: Uint8Array;
}

/** An observation; the compatibility seam also reports its now-removed HOME. */
export interface InstalledCodexPreflightResult
  extends InstalledCodexPreflightObservation {
  /** Present only for the explicit legacy discovery test seam. */
  readonly isolatedHome?: string;
}

/**
 * The discovery seam.
 *
 * This is a compatibility seam for unit tests that exercise digest handling
 * against values the real pinned provider will never emit. Production never
 * supplies it: the closed native transport is the only production path.
 */
export type InstalledCodexDiscovery = (options: {
  readonly executable: string;
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly processGroup: "shared";
}) => Promise<{
  readonly version: string;
  readonly schemaSha256: string;
  readonly v2SchemaSha256: string;
}>;

export interface InstalledCodexPreflightOptions {
  readonly executable: string;
  readonly discover?: InstalledCodexDiscovery;
  /** Canonical broker environment; test-only override for hermetic cases. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /** Test-only closed transport seam; production uses the native transport. */
  readonly transport?: CodexDiscoveryTransport;
}

/**
 * Runs one bounded discovery against the given executable under a throwaway
 * HOME and returns exactly what it observed.
 */
export async function collectInstalledCodexPreflight(
  options: InstalledCodexPreflightOptions,
): Promise<InstalledCodexPreflightResult> {
  if (!options.executable.startsWith("/") || options.executable.includes("\0")) {
    throw new InstalledCodexPreflightError("PREFLIGHT_EXECUTABLE_INVALID");
  }
  let identity: InstalledCodexSealedIdentity;
  try {
    identity = readInstalledCodexSealFromEnvironment(
      options.environment as Record<string, string | undefined> | undefined,
    );
  } catch (error) {
    if (error instanceof InstalledCodexSealError) {
      throw new InstalledCodexPreflightError(error.code, { cause: error });
    }
    throw error;
  }
  try {
    if (options.discover !== undefined) {
      // Compatibility-only seam: production never creates or passes a path.
      const canonicalTemporaryRoot = await realpath(tmpdir());
      const isolatedHome = await mkdtemp(join(canonicalTemporaryRoot, "spaces-codex-preflight."));
      try {
        await mkdir(join(isolatedHome, ".codex"), { mode: 0o700 });
        const observed = await options.discover({
          executable: options.executable,
          cwd: isolatedHome,
          environment: isolatedCodexEnvironment(isolatedHome),
          processGroup: "shared",
        });
        return {
          isolatedHome,
          version: observed.version,
          schemaSha256: decodeSchemaDigest(observed.schemaSha256),
          v2SchemaSha256: decodeSchemaDigest(observed.v2SchemaSha256),
        };
      } finally {
        await rm(isolatedHome, { recursive: true, force: true });
      }
    }
    const observed = await discoverThroughClosedTransport({
      identity,
      ...(options.transport === undefined ? {} : { transport: options.transport }),
    });
    return {
      version: observed.version,
      schemaSha256: decodeSchemaDigest(observed.schemaSha256),
      v2SchemaSha256: decodeSchemaDigest(observed.v2SchemaSha256),
    };
  } catch (error) {
    if (error instanceof InstalledCodexPreflightError) throw error;
    // A real `instanceof` rather than a `name` comparison: the name is a
    // mutable string any object can claim, so matching on it would let an
    // unrelated error smuggle in a `code` the Host would then treat as a
    // genuine discovery verdict.
    throw new InstalledCodexPreflightError(
      error instanceof CodexAppServerError ? error.code : "HARNESS_UNAVAILABLE",
      { cause: error },
    );
  }
}

/**
 * Encodes one observation as the exact bounded body the Worker writes.
 *
 * Layout: u16 big-endian version byte length, that many printable-ASCII bytes,
 * then the two 32-byte digests in order. Fixed-width digests after a
 * length-prefixed head means the body is unambiguous without a delimiter, and
 * a decoder that reads the prefix knows the total length before allocating.
 */
export function encodeInstalledCodexPreflight(
  observation: InstalledCodexPreflightObservation,
): Uint8Array {
  const version = encodePrintableAsciiVersion(observation.version);
  const schemaSha256 = requireSchemaDigest(observation.schemaSha256);
  const v2SchemaSha256 = requireSchemaDigest(observation.v2SchemaSha256);
  const body = new Uint8Array(
    2 + version.byteLength + schemaSha256.byteLength + v2SchemaSha256.byteLength,
  );
  new DataView(body.buffer).setUint16(0, version.byteLength, false);
  body.set(version, 2);
  body.set(schemaSha256, 2 + version.byteLength);
  body.set(v2SchemaSha256, 2 + version.byteLength + schemaSha256.byteLength);
  return body;
}

/**
 * The one executable this mode may ever probe.
 *
 * Fixed at module scope and never taken from a parameter, an argument, or the
 * environment: the whole value of this evidence is that the Host knows exactly
 * which binary produced it. A caller-selected path would make the report
 * unfalsifiable.
 */
export const INSTALLED_CODEX_PREFLIGHT_EXECUTABLE =
  INSTALLED_CODEX_EXECUTABLE_PATH;

const DEFAULT_MAXIMUM_FRAME_BYTES = 1024 * 1024;

/**
 * Environment that must not be present in preflight mode.
 *
 * Execution generation and control descriptors would imply a lease this mode
 * never has; the Worker ref and host signing key would imply an authority it
 * never exercises; the provider-profile paths would let a caller redirect the
 * probe away from the fixed executable. An input descriptor is included
 * because this mode reads nothing — its presence means the caller believes it
 * is talking to a different entrypoint.
 */
const PREFLIGHT_FORBIDDEN_ENVIRONMENT = Object.freeze([
  "SPACES_WORKER_GENERATION",
  "SPACES_WORKER_CONTROL_INPUT_FD",
  "SPACES_WORKER_CONTROL_OUTPUT_FD",
  "SPACES_WORKER_INPUT_FD",
  "SPACES_WORKER_REF",
  "SPACES_HOST_SIGNING_ALGORITHM",
  "SPACES_HOST_PUBLIC_KEY_HEX",
  "SPACES_CODEX_PROVIDER_STATE_REF",
  "SPACES_CODEX_PROVIDER_HOME",
  "SPACES_CODEX_EXECUTABLE",
  "SPACES_CODEX_PROVIDER_TMPDIR",
] as const);

/**
 * The closed preflight mode.
 *
 * The narrowest entrypoint in the Worker: it takes no request, no lease, no
 * signing key, and no caller-chosen path. It probes the one fixed executable,
 * writes one frame of observed evidence, and exits. Because it produces
 * evidence rather than performing work, any environment that would grant it
 * execution authority is a configuration error rather than something to
 * ignore, so it is rejected before the probe runs.
 *
 * Production calls this with zero arguments; there is deliberately no
 * environment variable, argv flag, or path override that can reach the native
 * transport. The executable is never a parameter at all — even a caller
 * holding the test seams cannot redirect which binary is probed.
 */
export async function installedCodexPreflightMain(
  discover?: InstalledCodexDiscovery,
): Promise<void> {
  for (const name of PREFLIGHT_FORBIDDEN_ENVIRONMENT) {
    if (process.env[name] !== undefined) {
      throw new InstalledCodexPreflightError("PREFLIGHT_EXECUTION_ENV_FORBIDDEN");
    }
  }
  const maximumFrameBytes = preflightFrameBound(
    process.env.SPACES_WORKER_MAXIMUM_FRAME_BYTES,
  );
  const output = new PreflightFrameWriter(
    preflightDescriptor(process.env.SPACES_WORKER_OUTPUT_FD),
    maximumFrameBytes,
  );
  try {
    const observed = await collectInstalledCodexPreflight({
      executable: INSTALLED_CODEX_PREFLIGHT_EXECUTABLE,
      ...(discover === undefined ? {} : { discover }),
    });
    await output.write(encodeInstalledCodexPreflight(observed));
  } finally {
    await output.close();
  }
}

function preflightFrameBound(value: string | undefined): number {
  if (value === undefined) return DEFAULT_MAXIMUM_FRAME_BYTES;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new InstalledCodexPreflightError("WORKER_CONFIGURATION_INVALID");
  }
  return parsed;
}

function preflightDescriptor(value: string | undefined): number {
  if (value === undefined) return 1;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new InstalledCodexPreflightError("WORKER_CONFIGURATION_INVALID");
  }
  return parsed;
}

/**
 * Writes the single length-prefixed evidence frame.
 *
 * Kept local rather than shared with the Worker's request/response framing:
 * this mode writes exactly one frame and reads none, so it needs neither the
 * reader nor the generation/lease coupling the runtime's writer carries, and
 * borrowing that machinery would widen this entrypoint's surface for no gain.
 */
class PreflightFrameWriter {
  readonly #stream: ReturnType<typeof createWriteStream>;
  readonly #maximumBytes: number;
  #closed = false;

  constructor(fd: number, maximumBytes: number) {
    this.#maximumBytes = maximumBytes;
    this.#stream = createWriteStream("", { fd, autoClose: fd > 2 });
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (this.#closed) throw new InstalledCodexPreflightError("WORKER_IPC_WRITE_FAILED");
    if (bytes.byteLength === 0 || bytes.byteLength > this.#maximumBytes) {
      throw new InstalledCodexPreflightError("EXECUTION_FRAME_LIMIT_EXCEEDED");
    }
    const frame = Buffer.allocUnsafe(4 + bytes.byteLength);
    frame.writeUInt32BE(bytes.byteLength, 0);
    frame.set(bytes, 4);
    if (!this.#stream.write(frame)) await once(this.#stream, "drain");
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#stream.end();
    await once(this.#stream, "finish");
  }
}

async function discoverThroughClosedTransport(options: {
  readonly identity: InstalledCodexSealedIdentity;
  readonly transport?: CodexDiscoveryTransport;
}): Promise<{
  readonly version: string;
  readonly schemaSha256: string;
  readonly v2SchemaSha256: string;
}> {
  const transport = options.transport ?? {
    runVersion: async () => await runVerifiedInstalledCodexDiscovery({
      mode: "version",
      identity: options.identity,
    }),
    generateSchemas: async () => await runVerifiedInstalledCodexDiscovery({
      mode: "schema",
      identity: options.identity,
    }),
  } satisfies CodexDiscoveryTransport;
  return await discoverCodexAppServerThroughTransport({
    transport,
  });
}

/**
 * Strictly decodes one observed digest.
 *
 * Lowercase only, exactly 64 characters, hex only. `Buffer.from(value, "hex")`
 * silently truncates at the first invalid pair, so the shape is checked before
 * the decode rather than after — and the decoded length is checked again.
 */
function decodeSchemaDigest(value: string): Uint8Array {
  if (typeof value !== "string" || !LOWERCASE_SHA256_HEX.test(value)) {
    throw new InstalledCodexPreflightError("PREFLIGHT_SCHEMA_DIGEST_INVALID");
  }
  const bytes = new Uint8Array(INSTALLED_CODEX_PREFLIGHT_SCHEMA_DIGEST_BYTES);
  for (let index = 0; index < bytes.byteLength; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function requireSchemaDigest(value: Uint8Array): Uint8Array {
  if (value.byteLength !== INSTALLED_CODEX_PREFLIGHT_SCHEMA_DIGEST_BYTES) {
    throw new InstalledCodexPreflightError("PREFLIGHT_SCHEMA_DIGEST_INVALID");
  }
  return value;
}

/**
 * Validates and encodes the reported version.
 *
 * Printable ASCII 0x20..0x7e only: the version crosses a process boundary and
 * ends up in a Host comparison, so a control character, a NUL, or anything
 * multi-byte is rejected rather than normalized. Because the accepted set is
 * single-byte, character length and byte length are the same bound.
 */
function encodePrintableAsciiVersion(version: string): Uint8Array {
  if (
    typeof version !== "string" ||
    version.length === 0 ||
    version.length > INSTALLED_CODEX_PREFLIGHT_MAXIMUM_VERSION_BYTES
  ) {
    throw new InstalledCodexPreflightError("PREFLIGHT_VERSION_INVALID");
  }
  const bytes = new Uint8Array(version.length);
  for (let index = 0; index < version.length; index += 1) {
    const code = version.charCodeAt(index);
    if (code < 0x20 || code > 0x7e) {
      throw new InstalledCodexPreflightError("PREFLIGHT_VERSION_INVALID");
    }
    bytes[index] = code;
  }
  return bytes;
}
