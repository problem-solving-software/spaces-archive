import { mkdtemp, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { CODEX_APP_SERVER_SUPPORTED_SCHEMA } from "../../shared/ts/installed-codex-profile.ts";
import { canonicalForeignSchemaSha256, parseStrictJsonBytes, validateJsonComplexity } from "./codex-schema-canonicalization.ts";
import {
  CodexAppServerError, safeEnvironment, requireIsolatedCwd, positiveBound,
  DEFAULT_DISCOVERY_TIMEOUT_MS, DEFAULT_SHUTDOWN_GRACE_MS, DEFAULT_MAXIMUM_SCHEMA_BYTES,
  DEFAULT_MAXIMUM_STDERR_BYTES, runBoundedCommand, remainingUntil, readBoundedFile,
  topLevelMethodEnums, requireMethods, CODEX_APP_SERVER_REQUIRED_REQUEST_METHODS,
  CODEX_APP_SERVER_REQUIRED_NOTIFICATION_METHODS,
  type CodexAppServerDiscoveryOptions, type CodexAppServerDiscoveryResult,
} from "./x-codex-app-server-adapter-misc.ts";

export interface CodexAppServerCompatibilityTuple {
  readonly version: string;
  readonly schemaSha256: string;
  readonly v2SchemaSha256: string;
}

/** Ordinary discovery always uses the production pin, including when callers pass extra keys. */
export function discoverCodexAppServer(options: CodexAppServerDiscoveryOptions): Promise<CodexAppServerDiscoveryResult> {
  return discoverWithTuple(options, CODEX_APP_SERVER_SUPPORTED_SCHEMA);
}

/** Explicit development-only inspection; its result never changes production admission. */
export function discoverCodexCandidate(
  options: CodexAppServerDiscoveryOptions, tuple: CodexAppServerCompatibilityTuple,
): Promise<CodexAppServerDiscoveryResult> {
  const expected = { ...tuple };
  if (!/^[\x20-\x7e]{1,256}$/.test(expected.version) ||
      !/^[0-9a-f]{64}$/.test(expected.schemaSha256) || !/^[0-9a-f]{64}$/.test(expected.v2SchemaSha256)) {
    throw new CodexAppServerError("HARNESS_VERSION_UNSUPPORTED");
  }
  return discoverWithTuple(options, expected);
}

async function discoverWithTuple(
  options: CodexAppServerDiscoveryOptions,
  expected: CodexAppServerCompatibilityTuple,
): Promise<CodexAppServerDiscoveryResult> {
  const safe = safeEnvironment(options.environment);
  requireIsolatedCwd(options.cwd, safe);
  if (!isAbsolute(options.executable)) {
    throw new CodexAppServerError("HARNESS_EXECUTABLE_INVALID");
  }
  const commandTimeoutMs = positiveBound(
    options.commandTimeoutMs,
    DEFAULT_DISCOVERY_TIMEOUT_MS,
  );
  const shutdownGraceMs = positiveBound(
    options.shutdownGraceMs,
    DEFAULT_SHUTDOWN_GRACE_MS,
  );
  const maximumSchemaBytes = positiveBound(
    options.maximumSchemaBytes,
    DEFAULT_MAXIMUM_SCHEMA_BYTES,
  );
  const prefix = options.commandPrefix === undefined
    ? [options.executable]
    : [...options.commandPrefix];
  if (prefix.length === 0 || prefix.some((part) => part.length === 0)) {
    throw new CodexAppServerError("HARNESS_EXECUTABLE_INVALID");
  }
  /**
   * One absolute monotonic deadline for the whole discovery, not one per
   * command.
   *
   * `commandTimeoutMs` bounds the discovery as a whole: a version probe that
   * spends most of it must leave the schema probe only the remainder, or a
   * hostile or wedged executable could stall for the bound once per command
   * and multiply the caller's exposure. `performance.now()` is monotonic, so
   * the deadline survives a wall-clock adjustment mid-probe.
   */
  const deadline = performance.now() + commandTimeoutMs;
  const schemaDirectory = await mkdtemp(join(tmpdir(), "spaces-codex-schema."));
  try {
    const versionCommand = await runBoundedCommand([...prefix, "--version"], {
      cwd: options.cwd,
      environment: safe,
      timeoutMs: remainingUntil(deadline),
      shutdownGraceMs,
      maximumStdoutBytes: 512,
      maximumStderrBytes: DEFAULT_MAXIMUM_STDERR_BYTES,
      ...(options.processGroup === undefined
        ? {}
        : { processGroup: options.processGroup }),
      ...(options.processControl === undefined
        ? {}
        : { processControl: options.processControl }),
    });
    if (versionCommand.exitCode !== 0) {
      throw new CodexAppServerError("HARNESS_NOT_INSTALLED");
    }
    const version = new TextDecoder("utf-8", { fatal: true })
      .decode(versionCommand.stdout).trim();
    if (version !== expected.version) {
      throw new CodexAppServerError("HARNESS_VERSION_UNSUPPORTED");
    }
    const schemaCommand = await runBoundedCommand([
      ...prefix,
      "app-server",
      "generate-json-schema",
      "--out",
      schemaDirectory,
    ], {
      cwd: options.cwd,
      environment: safe,
      timeoutMs: remainingUntil(deadline),
      shutdownGraceMs,
      maximumStdoutBytes: DEFAULT_MAXIMUM_STDERR_BYTES,
      maximumStderrBytes: DEFAULT_MAXIMUM_STDERR_BYTES,
      ...(options.processGroup === undefined
        ? {}
        : { processGroup: options.processGroup }),
      ...(options.processControl === undefined
        ? {}
        : { processControl: options.processControl }),
    });
    if (schemaCommand.exitCode !== 0) {
      throw new CodexAppServerError("HARNESS_VERSION_UNSUPPORTED");
    }
    const [schema, v2Schema, clientRequests, clientNotifications] = await Promise.all([
      readBoundedFile(join(schemaDirectory, "codex_app_server_protocol.schemas.json"), maximumSchemaBytes),
      readBoundedFile(join(schemaDirectory, "codex_app_server_protocol.v2.schemas.json"), maximumSchemaBytes),
      readBoundedFile(join(schemaDirectory, "ClientRequest.json"), maximumSchemaBytes),
      readBoundedFile(join(schemaDirectory, "ClientNotification.json"), maximumSchemaBytes),
    ]);
    const requestSchema = parseStrictJsonBytes(clientRequests);
    const notificationSchema = parseStrictJsonBytes(clientNotifications);
    validateJsonComplexity(requestSchema);
    validateJsonComplexity(notificationSchema);
    const requestMethods = topLevelMethodEnums(requestSchema);
    const notificationMethods = topLevelMethodEnums(notificationSchema);
    requireMethods(requestMethods, CODEX_APP_SERVER_REQUIRED_REQUEST_METHODS);
    requireMethods(notificationMethods, CODEX_APP_SERVER_REQUIRED_NOTIFICATION_METHODS);
    const result = {
      version,
      schemaSha256: canonicalForeignSchemaSha256(schema),
      v2SchemaSha256: canonicalForeignSchemaSha256(v2Schema),
      requestMethods,
      notificationMethods,
    };
    if (
      result.schemaSha256 !== expected.schemaSha256 ||
      result.v2SchemaSha256 !== expected.v2SchemaSha256
    ) {
      throw new CodexAppServerError("HARNESS_VERSION_UNSUPPORTED");
    }
    return result;
  } catch (error) {
    if (error instanceof CodexAppServerError) throw error;
    throw new CodexAppServerError("HARNESS_VERSION_UNSUPPORTED", { cause: error });
  } finally {
    await rm(schemaDirectory, { recursive: true, force: true });
  }
}
