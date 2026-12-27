import { CodexCompatibilityObservationError } from "./codex-compatibility-observation.ts";
import { CodexAppServerError } from "./x-codex-app-server-adapter-misc.ts";
import { InstalledCodexPreflightError } from "./installed-codex-preflight.ts";
import { InstalledCodexSealError } from "./installed-codex-seal.ts";
import { VerifiedCodexDiscoveryError } from "./verified-codex-discovery.ts";

const PREFLIGHT_CODES: Readonly<Record<string, number>> = Object.freeze({
  PREFLIGHT_EXECUTABLE_INVALID: 120,
  PREFLIGHT_SCHEMA_DIGEST_INVALID: 121,
  PREFLIGHT_VERSION_INVALID: 122,
  PREFLIGHT_EXECUTION_ENV_FORBIDDEN: 123,
  WORKER_IPC_WRITE_FAILED: 124,
  EXECUTION_FRAME_LIMIT_EXCEEDED: 125,
  WORKER_CONFIGURATION_INVALID: 126,
});
const SEAL_CODES: Readonly<Record<string, number>> = Object.freeze({
  SEAL_ABSENT: 127,
  SEAL_INCOMPLETE: 128,
  SEAL_FIELD_INVALID: 129,
  SEAL_CDHASH_INVALID: 130,
  SEAL_MTIME_NANOSECONDS_INVALID: 131,
  SEAL_DEVICE_INVALID: 171,
  SEAL_INODE_INVALID: 172,
  SEAL_SIZE_INVALID: 173,
  SEAL_MTIME_SECONDS_INVALID: 174,
});
const HARNESS_CODES: Readonly<Record<string, number>> = Object.freeze({
  HARNESS_VERSION_UNSUPPORTED: 132,
  HARNESS_OUTPUT_LIMIT_EXCEEDED: 133,
  HARNESS_NOT_INSTALLED: 134,
  HARNESS_PROTOCOL_MALFORMED: 135,
  HARNESS_PROTOCOL_OUT_OF_ORDER: 136,
  HARNESS_HANDSHAKE_TIMEOUT: 137,
  HARNESS_EXECUTABLE_INVALID: 138,
  HARNESS_UNAVAILABLE: 139,
  HARNESS_CAPABILITY_MISSING: 156,
  HARNESS_ENVIRONMENT_FORBIDDEN: 157,
  HARNESS_LIMIT_INVALID: 158,
  HARNESS_LOG_LIMIT_EXCEEDED: 159,
  HARNESS_SHUTDOWN_TIMEOUT: 160,
  HARNESS_TRANSPORT_RESULT_INVALID: 161,
});
const PIN_MISMATCH_CODES: Readonly<Record<string, number>> = Object.freeze({
  VERSION_PIN_MISMATCH: 178,
  SCHEMA_PIN_MISMATCH: 179,
  V2_SCHEMA_PIN_MISMATCH: 180,
});
const DISCOVERY_CODES: Readonly<Record<string, number>> = Object.freeze({
  VERIFIED_DISCOVERY_ADDON_UNAVAILABLE: 140,
  VERIFIED_DISCOVERY_ADDON_MALFORMED: 141,
  VERIFIED_DISCOVERY_SPAWN_FAILED: 142,
  VERIFIED_DISCOVERY_READ_FAILED: 143,
  VERIFIED_DISCOVERY_WAIT_FAILED: 144,
  VERIFIED_DISCOVERY_RESULT_INVALID: 145,
  VERIFIED_DISCOVERY_SCHEMA_EVIDENCE_INVALID: 146,
  VERIFIED_DISCOVERY_SEAL_INVALID: 147,
  VERIFIED_DISCOVERY_FAILED: 148,
  VERIFIED_DISCOVERY_WAIT_STATUS_INVALID: 162,
  VERIFIED_DISCOVERY_CLEANUP_FAILED: 163,
  VERIFIED_DISCOVERY_STDIN_CLOSE_FAILED: 164,
  VERIFIED_DISCOVERY_MODE_INVALID: 165,
  VERIFIED_DISCOVERY_STDOUT_LIMIT_EXCEEDED: 175,
  VERIFIED_DISCOVERY_STDERR_LIMIT_EXCEEDED: 176,
  VERIFIED_DISCOVERY_TERMINATE_FAILED: 177,
});
const NATIVE_CODES: Readonly<Record<string, number>> = Object.freeze({
  SPAWN_DISCOVERY_ROOT_FAILED: 149,
  SPAWN_IMAGE_NOT_SEALED: 150,
  SPAWN_FAILED: 151,
  SPAWN_RESUME_FAILED: 152,
  SPAWN_PIPE_FAILED: 153,
  SPAWN_REQUEST_INVALID: 154,
  SPAWN_LIVE_IMAGE_MISMATCH: 166,
  SPAWN_WAIT_STATUS_INVALID: 167,
  SPAWN_WAIT_FAILED: 168,
  SPAWN_RESULT_INVALID: 169,
  SPAWN_SCHEMA_EVIDENCE_INVALID: 170,
});

function ownCode(value: unknown): string | undefined {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
  try {
    if (!Object.prototype.hasOwnProperty.call(value, "code")) return undefined;
    const code = (value as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  } catch { return undefined; }
}

function lookup(table: Readonly<Record<string, number>>, code: string): number | undefined {
  return Object.prototype.hasOwnProperty.call(table, code) ? table[code] : undefined;
}

function codeFor(error: unknown, allowNative = false): number | undefined {
  const code = ownCode(error);
  try {
    if (error instanceof InstalledCodexPreflightError) return lookup(PREFLIGHT_CODES, code ?? "");
    if (error instanceof InstalledCodexSealError) return lookup(SEAL_CODES, code ?? "");
    if (error instanceof CodexAppServerError) {
      const mapped = lookup(HARNESS_CODES, code ?? "");
      if (mapped === 132 && Object.prototype.hasOwnProperty.call(error, "cause")) {
        try { void (error as { cause?: unknown }).cause; } catch { return undefined; }
        return 155;
      }
      return mapped;
    }
    if (error instanceof CodexCompatibilityObservationError) {
      const mapped = lookup(HARNESS_CODES, code ?? "");
      const pinMapped = lookup(PIN_MISMATCH_CODES, code ?? "");
      if (pinMapped !== undefined) return pinMapped;
      if (mapped === 132 && Object.prototype.hasOwnProperty.call(error, "cause")) {
        try { void (error as { cause?: unknown }).cause; } catch { return undefined; }
        return 155;
      }
      return mapped;
    }
    if (error instanceof VerifiedCodexDiscoveryError) {
      return lookup(DISCOVERY_CODES, code ?? "");
    }
    if (allowNative && error instanceof Error) return lookup(NATIVE_CODES, code ?? "");
  } catch { return undefined; }
  return undefined;
}

/** Returns a bounded diagnostic exit code only for the credential-free preflight invocation. */
export function installedCodexPreflightFailureExitCode(error: unknown): number {
  const seen = new Set<unknown>();
  let current: unknown = error;
  let allowNativeCause = false;
  let fallback: number | undefined;
  for (let depth = 0; depth < 8; depth += 1) {
    if (current === null || (typeof current !== "object" && typeof current !== "function")) break;
    if (seen.has(current)) break;
    seen.add(current);
    const parentIsDiscovery = (() => {
      try { return current instanceof VerifiedCodexDiscoveryError; } catch { return false; }
    })();
    const mapped = codeFor(current, allowNativeCause);
    if (mapped !== undefined) fallback = mapped;
    try {
      const hasCause = Object.prototype.hasOwnProperty.call(current, "cause");
      const next = hasCause ? (current as { cause?: unknown }).cause : undefined;
      allowNativeCause = parentIsDiscovery;
      current = next;
    } catch { break; }
  }
  return fallback ?? 1;
}
