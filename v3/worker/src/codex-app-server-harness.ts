/**
 * Re-export barrel: codex-app-server-harness.ts split by domain.
 * Every declaration is re-exported so consumer imports are unchanged.
 */

export {
  BoundedLineReader,
  DEFAULT_MAXIMUM_LINE_BYTES,
  DEFAULT_MAXIMUM_MESSAGES,
  DEFAULT_MAXIMUM_STDERR_BYTES,
  DEFAULT_MAXIMUM_STDOUT_BYTES,
  DEFAULT_SHUTDOWN_GRACE_MS,
  DEFAULT_TIMEOUT_MS,
  EXACT_ENVIRONMENT_KEYS,
  PERSISTENT_CODEX_FIXTURE_EXECUTABLE_REF,
  RESTRICTED_CODEX_FIXTURE_EXECUTABLE_REF,
  SAFE_ENVIRONMENT_KEYS,
  classifyHarnessFailure,
  closeDirectChild,
  collectBounded,
  createCodexFixtureHarness,
  createCodexHarness,
  createInstalledCodexHarness,
  createPersistentCodexFixtureHarness,
  createRestrictedCodexHarness,
  declineServerRequest,
  equalBytes,
  exactTextInput,
  exitsWithin,
  isVerifiedChild,
  nextMessage,
  normalizeHarnessError,
  positiveBound,
  preEffectFailureCode,
  processArgumentVectorSha256,
  readWithAbort,
  recordResult,
  requireCorrelation,
  requireInstalledProviderPaths,
  requirePrivateFixturePaths,
  requireProviderPaths,
  requireSealedIdentity,
  requireTrustedFixtureCommand,
  requireTrustedInstalledCommand,
  requiredRecord,
  requiredString,
  response,
  restrictedEnvironment,
  sameFinalAgentItem,
  sameStrings,
  sessionMatchesFixtureProfile,
  type CodexChildProcess,
  type CodexFixtureProfile,
  type InstalledCodexHarnessOptions,
  type PersistentCodexFixtureHarnessOptions,
  type RestrictedCodexHarnessOptions,
  validFixtureObligations,
  validateHarnessAuthority,
  withShutdownDeadline,
  withTimeout,
} from "./x-codex-app-server-harness-misc.ts";
export {
  lastCompletedProviderTurnId,
  resumedThreadError,
} from "./x-codex-app-server-harness-group1.ts";

export {
  create,
  equals,
  type MessageShape,
} from "@bufbuild/protobuf";
export {
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
export {
  isAbsolute,
  join,
  resolve,
  sep,
} from "node:path";
export {
  ContentPartSchema,
  ExecutionProfile,
  TextPartSchema,
  TurnUsageSchema,
  TurnPartAddedSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
export {
  AgentTurnProgressSchema,
  ExecutionInterruptionCleanupDisposition,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
export {
  AgentProviderSessionPersistence,
  type AgentSession,
  ExecutionNetworkMode,
  MaterializedExecutionContextSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
export {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
export {
  INSTALLED_CODEX_CDHASH_BYTES,
  type InstalledCodexSealedIdentity,
} from "./installed-codex-seal.ts";
export {
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/codex-provider-profile.ts";
export {
  CODEX_PROVIDER_NETWORK_DESTINATION_REF,
  INSTALLED_CODEX_ENVIRONMENT_KEY_REFS,
  INSTALLED_CODEX_EXECUTABLE_REF,
  INSTALLED_CODEX_MAXIMUM_WALL_TIME_MS,
  installedCodexCommand,
  InstalledCodexProfileError,
  processArgumentVectorSha256 as sharedProcessArgumentVectorSha256,
} from "../../shared/ts/installed-codex-profile.ts";
export {
  type HarnessContext,
  type HarnessRunner,
  WorkerRuntimeError,
} from "./production-runtime.ts";
export {
  CodexAppServerError,
  CODEX_APP_SERVER_SUPPORTED_SCHEMA,
} from "./codex-app-server-adapter.ts";
export {
  captureResumedCodexTokenUsageBaseline,
  normalizeResumedCodexTokenUsage,
  normalizeFreshCodexTokenUsage,
  type NormalizedCodexTokenUsage,
} from "./codex-token-usage.ts";
export {
  CodexAppServerProtocolError,
  jsonRpcLine,
  parseAppServerMessage,
  type AppServerMessage,
  type JsonRpcId,
} from "./codex-app-server-protocol.ts";
export {
  PreEffectHarnessFailure,
  type PreEffectHarnessFailureCode,
} from "./pre-effect-harness-failure.ts";
export {
  createInstalledCodexTransport,
  VerifiedProviderGeneration,
  type VerifiedCodexTransportOptions,
} from "./verified-codex-transport.ts";
export {
  type VerifiedCodexChild,
  type VerifiedCodexSpawnAddon,
} from "./verified-codex-spawn.ts";
export {
  HarnessExecutionFailure,
  type HarnessExecutionPhaseRef,
} from "./harness-execution-failure.ts";
