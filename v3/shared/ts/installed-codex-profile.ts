/**
 * The dependency-neutral identity of the one installed Codex app-server this
 * repo authorizes.
 *
 * Host and Worker both need these values, and they must agree byte-for-byte:
 * the Host signs an authority naming the executable ref and the argv digest,
 * and the Worker refuses to spawn anything that does not reproduce them. That
 * shared need is exactly why this file exists — the D6 boundary forbids the
 * Host importing `worker/src`, so the agreed constants live here and the
 * Worker re-exports them for its existing callers.
 *
 * Nothing here touches the filesystem, spawns a process, or imports a
 * transport. It is pure identity plus the pure helpers that derive from it.
 */

import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";

/** The only installed Codex executable the native Host may ever probe. */
export const INSTALLED_CODEX_EXECUTABLE_PATH =
  "/Applications/ChatGPT.app/Contents/Resources/codex";

/** The explicit model selected by the bounded native hosted-Codex profile. */
export const INSTALLED_CODEX_MODEL_REF = "gpt-5.6-sol";

/** The immutable Host/Worker binding name for the internal Codex agent. */
export const INSTALLED_CODEX_RUNTIME_BINDING_REF =
  "spaces.native-hosted-codex/1" as const;

/** The existing effective user's Codex account source. */
export const CODEX_LOCAL_USER_PROVIDER_STATE_REF =
  "spaces.provider-state.codex.local-user.v1" as const;

/**
 * The exact Codex app-server release this repo is pinned to, with the digests
 * of the two JSON schemas it must emit. A provider that reports any other
 * version or schema digest is not the thing we authorized.
 */
export const CODEX_APP_SERVER_SUPPORTED_SCHEMA = Object.freeze({
  version: "codex-cli 0.153.4",
  schemaSha256: "e59f6d85b90aea65fc9ccae4cd0c477b6e02ac8afff9987c10667e69cd9a5aa7",
  v2SchemaSha256: "34e30a06f1be8f98dccfb6d47e08ef2237fb07a616f2140ccd86071227d6c403",
});

/**
 * The installed-provider executable ref, versioned by the pinned schema so a
 * provider upgrade cannot silently satisfy an authority signed for the old one.
 */
export const INSTALLED_CODEX_EXECUTABLE_REF =
  `openai.codex-app-server/${CODEX_APP_SERVER_SUPPORTED_SCHEMA.version.replace("codex-cli ", "")}`;

/**
 * The exact Developer ID signing identity the installed Codex executable must
 * carry (spec 05 §8.2.3).
 *
 * These are identity, not configuration: an executable that reports any other
 * signing identifier or team is a different program, however plausible its
 * path. They live here because the Host authorizes against them and a future
 * native evidence collector reports them, and the D6 boundary forbids either
 * side owning the other's copy.
 */
export const INSTALLED_CODEX_SIGNING_IDENTIFIER = "codex";
/** The current OpenAI Apple Developer team. */
export const INSTALLED_CODEX_TEAM_IDENTIFIER = "TEAM000000";

/** The single network destination a restricted Codex child may reach. */
export const CODEX_PROVIDER_NETWORK_DESTINATION_REF =
  "openai.codex-app-server/provider";

/** The bounded wall time a single installed-Codex turn may consume. */
export const INSTALLED_CODEX_MAXIMUM_WALL_TIME_MS = 120_000n;

/**
 * The lexically ordered safe environment-key set the restricted Codex child
 * receives. Authority and manifest both name exactly this set, so a widening
 * is visible in the signed lease rather than hidden in spawn code.
 */
export const INSTALLED_CODEX_ENVIRONMENT_KEY_REFS = Object.freeze([
  "CODEX_HOME",
  "HOME",
  "LANG",
  "LC_ALL",
  "NO_COLOR",
  "PATH",
  "TMPDIR",
] as const);

const PROCESS_ARGUMENT_VECTOR_DOMAIN = new TextEncoder().encode(
  "spaces.v1/process-argument-vector/v1\0",
);

/**
 * Raised when an argv cannot be digested because it is not a well-formed
 * command. Neutral by design: the Worker maps this onto its own harness error
 * code, and the Host surfaces it as a construction failure.
 */
export class InstalledCodexProfileError extends Error {
  constructor(readonly code: string, options?: ErrorOptions) {
    super(code, options);
    this.name = "InstalledCodexProfileError";
  }
}

/**
 * The pinned full argv for the installed Codex app-server.
 *
 * Every `-c` pair here disables a capability the restricted profile does not
 * grant. The digest of this vector is what the Host signs, so adding or
 * reordering a flag changes the authority rather than quietly widening the
 * child.
 */
export function installedCodexCommand(executablePath: string): readonly string[] {
  return Object.freeze([
    executablePath,
    "app-server",
    "--listen",
    "stdio://",
    "--strict-config",
    "-c",
    "mcp_servers={}",
    "-c",
    "features.shell_tool=false",
    "-c",
    "features.unified_exec=false",
    "-c",
    "features.apps=false",
    "-c",
    "features.browser_use=false",
    "-c",
    "features.computer_use=false",
    "-c",
    "features.image_generation=false",
    "-c",
    "features.multi_agent=false",
    "-c",
    "features.enable_fanout=false",
  ]);
}

/** Exact app-server argv when the provider, rather than Spaces, governs effects. */
export function installedCodexProviderGovernedCommand(
  executablePath: string,
): readonly string[] {
  return Object.freeze([executablePath, "app-server", "--listen", "stdio://"]);
}

/** Exact read-only observer argv for a Spaces-owned local Unix socket. */
export function installedCodexObserverCommand(
  executablePath: string,
  socketPath: string,
): readonly string[] {
  if (!isAbsolute(executablePath) || executablePath.includes("\0") ||
      !isAbsolute(socketPath) || socketPath.includes("\0")) {
    throw new InstalledCodexProfileError("HARNESS_EXECUTABLE_INVALID");
  }
  return Object.freeze([
    executablePath,
    "app-server",
    "--listen",
    `unix://${socketPath}`,
  ]);
}

/**
 * Canonical digest of the complete child argv, including the resolved
 * executable at index zero.
 *
 * Length-prefixed under a domain tag so no two distinct vectors can collide by
 * concatenation. A caller that passes a different resolved executable path
 * gets a different digest, which is what forces Host and Worker onto the same
 * canonical path.
 */
export function processArgumentVectorSha256(argv: readonly string[]): Uint8Array {
  if (argv.length === 0 || argv.length > 0xffff_ffff) {
    throw new InstalledCodexProfileError("HARNESS_EXECUTABLE_INVALID");
  }
  const parts: Uint8Array[] = [PROCESS_ARGUMENT_VECTOR_DOMAIN, uint32be(argv.length)];
  for (const argument of argv) {
    if (argument.includes("\0") || hasUnpairedSurrogate(argument)) {
      throw new InstalledCodexProfileError("HARNESS_EXECUTABLE_INVALID");
    }
    const bytes = new TextEncoder().encode(argument);
    if (bytes.byteLength > 0xffff_ffff) {
      throw new InstalledCodexProfileError("HARNESS_EXECUTABLE_INVALID");
    }
    parts.push(uint32be(bytes.byteLength), bytes);
  }
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest();
}

function uint32be(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}

function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 >= value.length) return true;
      const next = value.charCodeAt(++index);
      if (next < 0xdc00 || next > 0xdfff) return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}
