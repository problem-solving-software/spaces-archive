/**
 * Re-export barrel: codex-app-server-adapter.ts split by domain.
 * Every declaration is re-exported so consumer imports are unchanged.
 */

export {
  BoundedLineReader,
  BoundedSink,
  CODEX_APP_SERVER_REQUIRED_NOTIFICATION_METHODS,
  CODEX_APP_SERVER_REQUIRED_REQUEST_METHODS,
  CodexAppServerError,
  DEFAULT_DISCOVERY_TIMEOUT_MS,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_MAXIMUM_LINE_BYTES,
  DEFAULT_MAXIMUM_SCHEMA_BYTES,
  DEFAULT_MAXIMUM_STDERR_BYTES,
  DEFAULT_MAXIMUM_STDOUT_BYTES,
  DEFAULT_SHUTDOWN_GRACE_MS,
  MAXIMUM_SCHEMA_DEPTH,
  MAXIMUM_SCHEMA_NODES,
  REAL_PROCESS_CONTROL,
  SAFE_ENVIRONMENT_KEYS,
  appServerResponse,
  collectBounded,
  drainBounded,
  exitsWithin,
  firstOf,
  groupAbsentWithin,
  isNoSuchProcess,
  isRecord,
  isolatedCodexEnvironment,
  positiveBound,
  probeCodexAppServer,
  readBoundedFile,
  readWithTimeout,
  realProcessControlAbsence,
  reapBoundedCommand,
  remainingUntil,
  requireIsolatedCwd,
  requireMethods,
  requirePid,
  requireSchemaEvidence,
  requireTransportResult,
  requiredRecord,
  requiredString,
  runBoundedCommand,
  runBoundedCommandForTest,
  safeEnvironment,
  sha256Hex,
  sleepFor,
  terminate,
  terminateDirectChild,
  topLevelMethodEnums,
  type BoundedCommandChild,
  type BoundedCommandOptions,
  type BoundedCommandProcessControl,
  type BoundedCommandProcessGroup,
  type CodexAppServerDiscoveryOptions,
  type CodexAppServerDiscoveryResult,
  type CodexAppServerProbeOptions,
  type CodexAppServerProbeResult,
  type CodexAppServerVersionOptions,
  type CodexDiscoveryTransport,
  type CodexDiscoveryTransportResult,
  type CodexProviderTerminalReadOptions,
  type CodexProviderTerminalReadResult,
  type CodexTransportDiscoveryOptions,
  verifyCodexAppServerVersion,
  withExitDeadline,
  withTimeoutCode,
} from "./x-codex-app-server-adapter-misc.ts";
export {
  canonicalForeignSchemaSha256,
  canonicalJson,
  parseStrictJson,
  parseStrictJsonBytes,
  requireValidUnicode,
  validateJsonComplexity,
} from "./codex-schema-canonicalization.ts";
export {
  discoverCodexAppServerThroughTransport,
} from "./codex-app-server-transport-discovery.ts";
export { discoverCodexAppServer, discoverCodexCandidate, type CodexAppServerCompatibilityTuple } from "./codex-app-server-discovery.ts";
export {
  readCodexProviderTurnTerminal,
  requireTransportBudget,
} from "./x-codex-app-server-adapter-group1.ts";

export {
  type ChildProcessByStdio,
  spawn,
} from "node:child_process";
export {
  createHash,
} from "node:crypto";
export {
  once,
} from "node:events";
export {
  type Readable,
} from "node:stream";
export {
  constants,
} from "node:fs";
export {
  mkdtemp,
  open,
  rm,
} from "node:fs/promises";
export {
  isAbsolute,
  join,
  resolve,
  sep,
} from "node:path";
export {
  tmpdir,
} from "node:os";
export {
  CodexAppServerProtocolError,
  jsonRpcLine,
  parseAppServerMessage,
} from "./codex-app-server-protocol.ts";
export {
  encodeCodexProviderTerminalEvidence,
  type CodexProviderTerminalTurnStatus,
} from "../../shared/ts/codex-provider-terminal-evidence.ts";
export {
  type VerifiedCodexTransport,
} from "./verified-codex-transport.ts";
export {
  type VerifiedCodexChild,
} from "./verified-codex-spawn.ts";
export {
  CODEX_APP_SERVER_SUPPORTED_SCHEMA,
} from "../../shared/ts/installed-codex-profile.ts";
