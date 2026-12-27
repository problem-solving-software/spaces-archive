import { create, equals, type MessageShape } from "@bufbuild/protobuf";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import {
  ContentPartSchema,
  ExecutionProfile,
  TextPartSchema,
  TurnUsageSchema,
  TurnPartAddedSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentTurnProgressSchema,
  ExecutionInterruptionCleanupDisposition,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  AgentProviderSessionPersistence,
  type AgentSession,
  ExecutionNetworkMode,
  MaterializedExecutionContextSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  INSTALLED_CODEX_CDHASH_BYTES,
  type InstalledCodexSealedIdentity,
} from "./installed-codex-seal.ts";
import {
  CODEX_PERSISTENT_PROVIDER_STATE_REF,
} from "../../shared/ts/codex-provider-profile.ts";
import {
  CODEX_LOCAL_USER_PROVIDER_STATE_REF,
  CODEX_PROVIDER_NETWORK_DESTINATION_REF,
  INSTALLED_CODEX_ENVIRONMENT_KEY_REFS,
  INSTALLED_CODEX_EXECUTABLE_REF,
  INSTALLED_CODEX_MAXIMUM_WALL_TIME_MS,
  installedCodexCommand,
  installedCodexProviderGovernedCommand,
  InstalledCodexProfileError,
  processArgumentVectorSha256 as sharedProcessArgumentVectorSha256,
} from "../../shared/ts/installed-codex-profile.ts";
import {
  type HarnessContext,
  type HarnessRunner,
  WorkerRuntimeError,
} from "./production-runtime.ts";
import {
  CodexAppServerError,
  CODEX_APP_SERVER_SUPPORTED_SCHEMA,
} from "./codex-app-server-adapter.ts";
import {
  captureResumedCodexTokenUsageBaseline,
  normalizeResumedCodexTokenUsage,
  normalizeFreshCodexTokenUsage,
  type NormalizedCodexTokenUsage,
} from "./codex-token-usage.ts";
import {
  CodexAppServerProtocolError,
  jsonRpcLine,
  parseAppServerMessage,
  type AppServerMessage,
  type JsonRpcId,
} from "./codex-app-server-protocol.ts";
import {
  PreEffectHarnessFailure,
  type PreEffectHarnessFailureCode,
} from "./pre-effect-harness-failure.ts";
import {
  createInstalledCodexTransport,
  VerifiedProviderGeneration,
  type VerifiedCodexTransportOptions,
} from "./verified-codex-transport.ts";
import type {
  VerifiedCodexChild,
  VerifiedCodexSpawnAddon,
} from "./verified-codex-spawn.ts";
import { CodexServerRequestLoop } from "./codex-app-server-server-request-loop.ts";
import {
  codexReasoningEffortParams,
  codexThreadApprovalPolicy,
  codexThreadResultEffortMatches,
} from "./codex-app-server-thread-policy.ts";
import { launchProviderGovernedCodex } from "./codex-local-account-launch.ts";
import {
  HarnessExecutionFailure,
  type HarnessExecutionPhaseRef,
} from "./harness-execution-failure.ts";
import {
  lastCompletedProviderTurnId,
  resumedThreadError,
} from "./x-codex-app-server-harness-group1.ts";

export const DEFAULT_TIMEOUT_MS = 5_000;
export const DEFAULT_SHUTDOWN_GRACE_MS = 1_000;
export const DEFAULT_MAXIMUM_LINE_BYTES = 1024 * 1024;
export const DEFAULT_MAXIMUM_STDOUT_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAXIMUM_STDERR_BYTES = 64 * 1024;
export const DEFAULT_MAXIMUM_MESSAGES = 1_024;
export const SAFE_ENVIRONMENT_KEYS = new Set<string>(INSTALLED_CODEX_ENVIRONMENT_KEY_REFS);

export function processArgumentVectorSha256(argv: readonly string[]): Uint8Array {
  try {
    return sharedProcessArgumentVectorSha256(argv);
  } catch (error) {
    if (error instanceof InstalledCodexProfileError) {
      throw new CodexAppServerError(error.code, { cause: error });
    }
    throw error;
  }
}

export const RESTRICTED_CODEX_FIXTURE_EXECUTABLE_REF =
  "spaces.acceptance.codex-execution-fixture.v1";
export const PERSISTENT_CODEX_FIXTURE_EXECUTABLE_REF =
  "spaces.acceptance.codex-persistent-execution-fixture.v1";
export const EXACT_ENVIRONMENT_KEYS = [...SAFE_ENVIRONMENT_KEYS].sort();

export interface RestrictedCodexHarnessOptions {
  readonly executablePath: string;
  readonly fixturePath: string;
  readonly fixtureMode: string;
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly requestTimeoutMs?: number;
  readonly shutdownGraceMs?: number;
  readonly maximumLineBytes?: number;
  readonly maximumStdoutBytes?: number;
  readonly maximumStderrBytes?: number;
  readonly maximumMessages?: number;
  readonly spawn?: typeof Bun.spawn;
}

export interface PersistentCodexFixtureHarnessOptions
  extends RestrictedCodexHarnessOptions {
  readonly providerHome: string;
}

export interface InstalledCodexHarnessOptions {
  readonly executablePath: string;
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly requestTimeoutMs?: number;
  readonly shutdownGraceMs?: number;
  readonly maximumLineBytes?: number;
  readonly maximumStdoutBytes?: number;
  readonly maximumStderrBytes?: number;
  readonly maximumMessages?: number;
  readonly spawn?: typeof Bun.spawn;
  readonly verifiedSpawnAddon?: VerifiedCodexSpawnAddon;
  readonly loadVerifiedSpawnAddon?: (path: string) => unknown;
  readonly providerGeneration?: VerifiedProviderGeneration;
  readonly adaptVerifiedStreams?: VerifiedCodexTransportOptions["adaptStreams"];
  readonly sealedIdentity?: InstalledCodexSealedIdentity;
}

export type CodexChildProcess = Bun.Subprocess<"pipe", "pipe", "pipe"> | VerifiedCodexChild;
export function isVerifiedChild(child: CodexChildProcess): child is VerifiedCodexChild {
  return typeof (child as VerifiedCodexChild).dispose === "function";
}
export interface CodexFixtureProfile {
  readonly executableRef: string;
  readonly providerHome: string;
  readonly providerSessionPersistence: AgentProviderSessionPersistence;
  readonly providerStateRef?: string;
  readonly installed: boolean;
}

export function createRestrictedCodexHarness(
  options: RestrictedCodexHarnessOptions,
): HarnessRunner {
  return createCodexFixtureHarness(options, {
    executableRef: RESTRICTED_CODEX_FIXTURE_EXECUTABLE_REF,
    providerHome: options.cwd,
    providerSessionPersistence: AgentProviderSessionPersistence.EPHEMERAL,
    installed: false,
  });
}

export function createPersistentCodexFixtureHarness(
  options: PersistentCodexFixtureHarnessOptions,
): HarnessRunner {
  return createCodexFixtureHarness(options, {
    executableRef: PERSISTENT_CODEX_FIXTURE_EXECUTABLE_REF,
    providerHome: options.providerHome,
    providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
    providerStateRef: CODEX_PERSISTENT_PROVIDER_STATE_REF,
    installed: false,
  });
}

export function createInstalledCodexHarness(
  options: InstalledCodexHarnessOptions,
): HarnessRunner {
  return createCodexHarness(options, {
    executableRef: INSTALLED_CODEX_EXECUTABLE_REF,
    providerHome: options.environment.HOME ?? "",
    providerSessionPersistence: AgentProviderSessionPersistence.PERSISTENT,
    providerStateRef: CODEX_PERSISTENT_PROVIDER_STATE_REF,
    installed: true,
  }, installedCodexCommand(options.executablePath));
}

export function createCodexFixtureHarness(
  options: RestrictedCodexHarnessOptions,
  profile: CodexFixtureProfile,
): HarnessRunner {
  const command = [options.executablePath, options.fixturePath, options.fixtureMode];
  requireTrustedFixtureCommand(options, command);
  return createCodexHarness(options, profile, command);
}

export function createCodexHarness(
  options: InstalledCodexHarnessOptions | RestrictedCodexHarnessOptions,
  baseProfile: CodexFixtureProfile,
  managedCommand: readonly string[],
): HarnessRunner {
  const managedEnvironment = options.environment.LC_ALL === undefined
    ? undefined
    : restrictedEnvironment(options.environment, options.cwd, baseProfile);
  const providerGovernedEnvironment = options.environment.LC_ALL === undefined
    ? providerEnvironment(
      options.environment, options.cwd,
      { ...baseProfile, providerStateRef: CODEX_LOCAL_USER_PROVIDER_STATE_REF },
      ExecutionProfile.PROVIDER_GOVERNED,
    )
    : undefined;
  if (baseProfile.installed) requireTrustedInstalledCommand(options.executablePath, managedCommand);
  const requestTimeoutMs = positiveBound(options.requestTimeoutMs, DEFAULT_TIMEOUT_MS);
  const shutdownGraceMs = positiveBound(options.shutdownGraceMs, DEFAULT_SHUTDOWN_GRACE_MS);
  const maximumLineBytes = positiveBound(
    options.maximumLineBytes,
    DEFAULT_MAXIMUM_LINE_BYTES,
  );
  const maximumStdoutBytes = positiveBound(
    options.maximumStdoutBytes,
    DEFAULT_MAXIMUM_STDOUT_BYTES,
  );
  const maximumStderrBytes = positiveBound(
    options.maximumStderrBytes,
    DEFAULT_MAXIMUM_STDERR_BYTES,
  );
  const maximumMessages = positiveBound(options.maximumMessages, DEFAULT_MAXIMUM_MESSAGES);
  const spawn = options.spawn ?? Bun.spawn;
  const installedOptions = options as InstalledCodexHarnessOptions;
  const verifiedTransport = baseProfile.installed
    ? createInstalledCodexTransport({
      providerHome: baseProfile.providerHome,
      executablePath: options.executablePath,
      identity: requireSealedIdentity(installedOptions.sealedIdentity),
      maximumStdoutBytes,
      maximumStderrBytes,
      ...(installedOptions.verifiedSpawnAddon === undefined
        ? {}
        : { addon: installedOptions.verifiedSpawnAddon }),
      ...(installedOptions.loadVerifiedSpawnAddon === undefined
        ? {}
        : { loadAddon: installedOptions.loadVerifiedSpawnAddon }),
      ...(installedOptions.providerGeneration === undefined
        ? {}
        : { generation: installedOptions.providerGeneration }),
      ...(installedOptions.adaptVerifiedStreams === undefined
        ? {}
        : { adaptStreams: installedOptions.adaptVerifiedStreams }),
    })
    : undefined;

  return async (context) => {
    const providerGoverned = context.lease.executionProfile === ExecutionProfile.PROVIDER_GOVERNED;
    const profile = providerGoverned && baseProfile.installed
      ? { ...baseProfile, providerStateRef: CODEX_LOCAL_USER_PROVIDER_STATE_REF }
      : baseProfile;
    const command = providerGoverned
      ? installedCodexProviderGovernedCommand(options.executablePath)
      : managedCommand;
    const environment = providerGoverned
      ? providerGovernedEnvironment
      : managedEnvironment;
    if (environment === undefined) {
      throw new CodexAppServerError("HARNESS_EXECUTION_PROFILE_UNSUPPORTED");
    }
    requireProviderPaths(options.cwd, options.environment, profile);
    context.requireLeaseLive();
    const resumed = context.agentSession.providerSessionRef !== undefined;
    if (
      (context.lease.executionProfile !== ExecutionProfile.RESTRICTED && !providerGoverned) ||
      (resumed &&
        profile.providerSessionPersistence !==
          AgentProviderSessionPersistence.PERSISTENT) ||
      context.agentSession.harnessRef !== "openai.codex-app-server" ||
      context.agentSession.providerRef.length === 0 ||
      context.agentSession.modelRef.length === 0 ||
      context.acknowledgedProgressSeq !== 0n ||
      context.providerTurnBinding !== undefined ||
      !sessionMatchesFixtureProfile(context.agentSession, profile)
    ) {
      throw new CodexAppServerError("HARNESS_EXECUTION_PROFILE_UNSUPPORTED");
    }
    const input = exactTextInput(context);
    validateHarnessAuthority(context, options, command, profile);
    const maximumWallTimeMs = context.lease.authority?.resources?.maximumWallTimeMs;
    const overallDeadline = maximumWallTimeMs === undefined
      ? undefined
      : Date.now() + Number(maximumWallTimeMs);
    const boundedRequestTimeout = () => {
      if (overallDeadline === undefined) return requestTimeoutMs;
      const remaining = overallDeadline - Date.now();
      if (remaining < 1) throw new CodexAppServerError("HARNESS_REQUEST_TIMEOUT");
      return Math.min(requestTimeoutMs, remaining);
    };
    const awaitWithinRemainingTime = <T>(
      operation: (signal: AbortSignal) => Promise<T>,
    ): Promise<T> => {
      const timeoutMs = boundedRequestTimeout();
      return withTimeout(operation, timeoutMs);
    };
    const spawnChild = (): CodexChildProcess =>
      verifiedTransport === undefined
        ? spawn([...command], {
          cwd: options.cwd,
          env: environment,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        } as const)
        : providerGoverned
          ? launchProviderGovernedCodex({
            providerHome: options.cwd,
            executablePath: options.executablePath,
            identity: requireSealedIdentity(installedOptions.sealedIdentity),
            ...(installedOptions.verifiedSpawnAddon === undefined ? {} : { addon: installedOptions.verifiedSpawnAddon }),
            ...(installedOptions.loadVerifiedSpawnAddon === undefined ? {} : { loadAddon: installedOptions.loadVerifiedSpawnAddon }),
            ...(installedOptions.providerGeneration === undefined ? {} : { generation: installedOptions.providerGeneration }),
            ...(installedOptions.adaptVerifiedStreams === undefined ? {} : { adaptStreams: installedOptions.adaptVerifiedStreams }),
            maximumStdoutBytes, maximumStderrBytes,
          })
          : verifiedTransport.spawn();
    let child: CodexChildProcess;
    try {
      child = spawnChild();
    } catch (error) {
      throw new HarnessExecutionFailure(
        "provider_process_spawn_failed",
        "spawn",
        undefined,
        undefined,
        { cause: error },
      );
    }
    const stderr = collectBounded(child.stderr, maximumStderrBytes).then(
      () => ({ error: undefined }),
      (error: unknown) => ({ error }),
    );
    const lines = new BoundedLineReader(
      child.stdout.getReader(),
      maximumLineBytes,
      maximumStdoutBytes,
      maximumMessages,
    );
    const send = (value: unknown) => {
      child.stdin.write(jsonRpcLine(value));
      child.stdin.flush();
    };
    let activeThreadId: string | undefined, activeTurnId: string | undefined;
    const serverRequestLoop = new CodexServerRequestLoop(context, send, () => activeThreadId);
    let threadEffectPossible = false;
    let providerEffectPossible = false;
    let structuredFailurePending = false;
    let interruptionCleanupPending = false;
    let interruptionCleanupPromise:
      Promise<ExecutionInterruptionCleanupDisposition> | undefined;
    let latestObservedUsage: NormalizedCodexTokenUsage | undefined;
    let resumedUsageBaseline: NormalizedCodexTokenUsage | undefined;
    let acknowledgedUsage: MessageShape<typeof TurnUsageSchema> | undefined;
    let usageReportPromise: Promise<void> | undefined;
    let cleanupPromise: Promise<void> | undefined;
    let observedExitCode: number | undefined;
    const cleanupChild = () => cleanupPromise ??= (async () => {
      child.stdin.end();
      const exitCode = await closeDirectChild(child, shutdownGraceMs);
      observedExitCode = exitCode;
      if (
        exitCode !== 0 &&
        !structuredFailurePending &&
        !interruptionCleanupPending
      ) {
        throw new CodexAppServerError("HARNESS_UNAVAILABLE");
      }
      await lines.close();
      const stderrResult = await stderr;
      if (stderrResult.error !== undefined) throw stderrResult.error;
    })();
    const reportUsage = async (
      observation: NormalizedCodexTokenUsage,
      idempotencyKey = observation.idempotencyKey,
    ): Promise<void> => {
      if (
        context.lease.authority?.obligations?.reportUsage !== true ||
        context.reportProviderUsage === undefined
      ) {
        throw new CodexAppServerError("HARNESS_USAGE_AUTHORITY_MISSING");
      }
      if (
        acknowledgedUsage !== undefined &&
        equals(
          TurnUsageSchema,
          acknowledgedUsage,
          observation.leaseCumulativeUsage,
        )
      ) {
        return;
      }
      const boundedPending = awaitWithinRemainingTime((signal) => context.reportProviderUsage!(
        observation.leaseCumulativeUsage,
        idempotencyKey,
        observation.sourceEvidenceSha256,
        signal,
      )).then(() => {
        acknowledgedUsage = create(
          TurnUsageSchema,
          observation.leaseCumulativeUsage,
        );
      });
      usageReportPromise = boundedPending;
      try {
        await boundedPending;
      } finally {
        if (usageReportPromise === boundedPending) usageReportPromise = undefined;
      }
    };
    context.registerInterruptionCleanup(() =>
      interruptionCleanupPromise ??= (async () => {
        interruptionCleanupPending = true;
        if (activeThreadId !== undefined && activeTurnId !== undefined) {
          try {
            send({
              method: "turn/interrupt",
              id: 4,
              params: { threadId: activeThreadId, turnId: activeTurnId },
            });
          } catch {
            // Reaping below is the authoritative cleanup boundary.
          }
        }
        await serverRequestLoop.close("cancelled"); let settlementError: unknown;
        try {
          if (usageReportPromise !== undefined) await usageReportPromise;
        } catch (error) {
          settlementError = error;
        }
        if (
          latestObservedUsage !== undefined &&
          (
            acknowledgedUsage === undefined ||
            !equals(
              TurnUsageSchema,
              acknowledgedUsage,
              latestObservedUsage.leaseCumulativeUsage,
            )
          )
        ) {
          try {
            await reportUsage(
              latestObservedUsage,
              `${latestObservedUsage.idempotencyKey}:settlement`,
            );
            settlementError = undefined;
          } catch (error) {
            settlementError = error;
          }
        }
        await cleanupChild();
        if (settlementError !== undefined) throw settlementError;
        return ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED;
      })()
    );
    let primaryError: Error | undefined;
    let structuredFailureCode: PreEffectHarnessFailureCode | undefined;
    let phaseRef: HarnessExecutionPhaseRef = "initialize";
    try {
      send({
        method: "initialize",
        id: 1,
        params: {
          clientInfo: { name: "spaceskit", title: "Spaceskit Worker", version: "0.1.0" },
          capabilities: { experimentalApi: false, requestAttestation: false },
        },
      });
      const initialized = await response(
        lines,
        1,
        boundedRequestTimeout(),
        send,
        () => { providerEffectPossible = true; },
      );
      const initializedResult = recordResult(initialized);
      const userAgent = requiredString(initializedResult.userAgent);
      const installedUserAgentPrefix =
        `spaceskit/${CODEX_APP_SERVER_SUPPORTED_SCHEMA.version.replace("codex-cli ", "")} `;
      if (
        profile.installed
          ? !userAgent.startsWith(installedUserAgentPrefix)
          : userAgent !== "codex-execution-fixture/1.0.0"
      ) {
        throw new CodexAppServerError("HARNESS_VERSION_UNSUPPORTED");
      }
      if (requiredString(initializedResult.codexHome) !== environment.CODEX_HOME) {
        throw new CodexAppServerError("HARNESS_RESTRICTED_POSTURE_MISMATCH");
      }
      context.requireLeaseLive();
      send({ method: "initialized" });

      context.requireProviderEffectAllowed?.();
      context.requireLeaseLive();
      threadEffectPossible = true;
      phaseRef = "session";
      const approvalPolicy = codexThreadApprovalPolicy(
        context.lease.executionProfile, profile.installed,
      );
      send(resumed
        ? {
          method: "thread/resume",
          id: 2,
          params: {
            threadId: context.agentSession.providerSessionRef,
            cwd: options.cwd,
            approvalPolicy,
            ...(providerGoverned ? {} : { sandbox: "read-only" }),
            model: context.agentSession.modelRef,
            modelProvider: context.agentSession.providerRef,
            ...codexReasoningEffortParams(context.agentSession.reasoningEffortRef),
          },
        }
        : {
          method: "thread/start",
          id: 2,
          params: {
            cwd: options.cwd,
            ephemeral:
              profile.providerSessionPersistence !==
                AgentProviderSessionPersistence.PERSISTENT,
            approvalPolicy,
            ...(providerGoverned ? {} : { sandbox: "read-only" }),
            model: context.agentSession.modelRef,
            modelProvider: context.agentSession.providerRef,
            ...codexReasoningEffortParams(context.agentSession.reasoningEffortRef),
          },
        });
      const threadResult = recordResult(await response(
        lines,
        2,
        boundedRequestTimeout(),
        send,
        undefined,
        resumed ? resumedThreadError : undefined,
      ));
      const thread = requiredRecord(threadResult.thread);
      const threadId = requiredString(thread.id);
      activeThreadId = threadId;
      const sandbox = providerGoverned ? undefined : requiredRecord(threadResult.sandbox);
      if (
        threadResult.cwd !== options.cwd ||
        threadResult.approvalPolicy !== approvalPolicy ||
        threadResult.model !== context.agentSession.modelRef ||
        threadResult.modelProvider !== context.agentSession.providerRef ||
        !codexThreadResultEffortMatches(threadResult, context.agentSession.reasoningEffortRef) ||
        (!providerGoverned && (sandbox?.type !== "readOnly" || sandbox.networkAccess !== false)) ||
        thread.cwd !== options.cwd ||
        thread.ephemeral !==
          (profile.providerSessionPersistence !==
            AgentProviderSessionPersistence.PERSISTENT) ||
        (resumed && threadId !== context.agentSession.providerSessionRef)
      ) {
        throw new CodexAppServerError("HARNESS_RESTRICTED_POSTURE_MISMATCH");
      }

      if (resumed) {
        const priorTurnId = lastCompletedProviderTurnId(thread.turns);
        const baselineMessage = await nextMessage(lines, boundedRequestTimeout());
        if (
          baselineMessage.kind !== "notification" ||
          baselineMessage.method !== "thread/tokenUsage/updated"
        ) {
          throw new CodexAppServerError("HARNESS_USAGE_BASELINE_MISSING");
        }
        resumedUsageBaseline = captureResumedCodexTokenUsageBaseline(
          baselineMessage.params,
          threadId,
          priorTurnId,
        );
        latestObservedUsage = resumedUsageBaseline;
      } else {
        context.requireLeaseLive();
        const boundSession = await awaitWithinRemainingTime((signal) =>
          context.bindAgentSessionProvider(
            threadId,
            `codex-bind:${context.lease.agentSessionUid}`,
            profile.providerSessionPersistence,
            signal,
          ),
        );
        if (
          boundSession.providerSessionRef !== threadId ||
          boundSession.providerSessionPersistence !==
            profile.providerSessionPersistence ||
          boundSession.providerStateRef !== profile.providerStateRef
        ) {
          throw new CodexAppServerError("HARNESS_CORRELATION_MISMATCH");
        }
      }

      context.requireProviderEffectAllowed?.();
      context.requireLeaseLive();
      phaseRef = "turn";
      send({
        method: "turn/start",
        id: 3,
        params: {
          threadId,
          input: [{ type: "text", text: input }],
          cwd: options.cwd,
          approvalPolicy,
            ...(providerGoverned ? {} : {
            sandboxPolicy: { type: "readOnly", networkAccess: false },
          }),
          ...codexReasoningEffortParams(context.agentSession.reasoningEffortRef),
        },
      });
      const turnResult = recordResult(await response(lines, 3, boundedRequestTimeout(), send));
      const startedTurn = requiredRecord(turnResult.turn);
      const turnId = requiredString(startedTurn.id);
      activeTurnId = turnId;
      if (
        startedTurn.status !== "inProgress" ||
        !Array.isArray(startedTurn.items) ||
        startedTurn.items.length !== 0
      ) {
        throw new CodexAppServerError("HARNESS_PROTOCOL_OUT_OF_ORDER");
      }
      context.requireLeaseLive();
      const boundTurn = await awaitWithinRemainingTime((signal) =>
        context.bindAgentTurnProvider(
          turnId,
          `codex-turn-bind:${context.lease.turnUid}`,
          signal,
        ),
      );
      if (
        boundTurn.turnUid !== context.lease.turnUid ||
        boundTurn.agentSessionUid !== context.lease.agentSessionUid ||
        boundTurn.providerSessionRef !== threadId ||
        boundTurn.providerTurnRef !== turnId ||
        boundTurn.providerSessionPersistence !==
          profile.providerSessionPersistence ||
        boundTurn.providerStateRef !== profile.providerStateRef ||
        boundTurn.establishingExecutionLeaseUid !==
          context.lease.executionLeaseUid
      ) {
        throw new CodexAppServerError("HARNESS_CORRELATION_MISMATCH");
      }
      if (resumedUsageBaseline !== undefined) {
        await reportUsage(resumedUsageBaseline);
      }
      let finalPart: MessageShape<typeof ContentPartSchema> | undefined;
      let finalProviderItemRef: string | undefined;
      while (true) {
        const message = await nextMessage(lines, boundedRequestTimeout());
        if (message.kind === "server-request") {
          serverRequestLoop.accept(message);
          if (context.requestAsk === undefined) { context.requireProviderEffectAllowed?.(); throw new CodexAppServerError("HARNESS_EFFECT_REQUEST_FORBIDDEN"); }
          continue;
        }
        if (message.kind === "response") {
          throw new CodexAppServerError("HARNESS_PROTOCOL_OUT_OF_ORDER");
        }
        if (message.method === "thread/tokenUsage/updated") {
          const observation = resumedUsageBaseline === undefined
            ? normalizeFreshCodexTokenUsage(
              message.params,
              threadId,
              turnId,
              latestObservedUsage?.leaseCumulativeUsage,
            )
            : normalizeResumedCodexTokenUsage(
              message.params,
              threadId,
              turnId,
              resumedUsageBaseline,
              latestObservedUsage === resumedUsageBaseline
                ? undefined
                : latestObservedUsage,
            );
          latestObservedUsage = observation;
          if (!observation.duplicate || acknowledgedUsage === undefined) {
            await reportUsage(observation);
          }
          continue;
        }
        if (message.method === "item/completed") {
          if (finalPart !== undefined) {
            throw new CodexAppServerError("HARNESS_PROTOCOL_OUT_OF_ORDER");
          }
          const params = requiredRecord(message.params);
          requireCorrelation(params, threadId, turnId);
          const item = requiredRecord(params.item);
          if (
            item.type !== "agentMessage" ||
            item.phase !== "final_answer"
          ) {
            throw new CodexAppServerError("HARNESS_EFFECT_ITEM_FORBIDDEN");
          }
          const text = requiredString(item.text);
          finalProviderItemRef = requiredString(item.id);
          if (new TextEncoder().encode(text).byteLength > context.maximumOutputBytes) {
            throw new CodexAppServerError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
          }
          finalPart = create(ContentPartSchema, {
            part: { case: "text", value: create(TextPartSchema, { text }) },
          });
          context.requireLeaseLive();
          await awaitWithinRemainingTime((signal) =>
            context.reportProgress(create(AgentTurnProgressSchema, {
              progress: {
                case: "partAdded",
                value: create(TurnPartAddedSchema, {
                  turnUid: context.lease.turnUid!,
                  partIndex: 0,
                  part: finalPart,
                }),
              },
              providerEventRef: finalProviderItemRef,
            }), signal),
          );
          phaseRef = "completion";
          continue;
        }
        if (message.method === "turn/completed") {
          await serverRequestLoop.close("expired"); const params = requiredRecord(message.params);
          if (params.threadId !== threadId || finalPart === undefined) {
            throw new CodexAppServerError("HARNESS_PROTOCOL_OUT_OF_ORDER");
          }
          const turn = requiredRecord(params.turn);
          if (turn.id !== turnId || turn.status !== "completed") {
            throw new CodexAppServerError("HARNESS_TURN_FAILED");
          }
          if (finalPart.part.case !== "text") {
            throw new CodexAppServerError("HARNESS_PROTOCOL_MALFORMED");
          }
          const value = finalPart.part.value;
          if (
            !Array.isArray(turn.items) ||
            turn.items.length !== 1 ||
            !sameFinalAgentItem(turn.items[0], finalProviderItemRef!, value.text)
          ) {
            throw new CodexAppServerError("HARNESS_TERMINAL_SNAPSHOT_MISMATCH");
          }
          if (
            context.lease.authority?.obligations?.reportUsage === true &&
            acknowledgedUsage === undefined
          ) {
            throw new CodexAppServerError("HARNESS_USAGE_MISSING");
          }
          return {
            text: value.text,
            finalParts: [finalPart],
            finalLeaseCumulativeUsage: acknowledgedUsage === undefined
              ? create(TurnUsageSchema)
              : create(TurnUsageSchema, acknowledgedUsage),
          };
        }
        if (message.method.startsWith("item/")) {
          throw new CodexAppServerError("HARNESS_EFFECT_ITEM_FORBIDDEN");
        }
        if (message.method.startsWith("turn/")) {
          throw new CodexAppServerError("HARNESS_PROTOCOL_OUT_OF_ORDER");
        }
        // Unknown optional notifications are not execution truth.
      }
    } catch (error) {
      primaryError = normalizeHarnessError(error);
      if (
        !threadEffectPossible &&
        !providerEffectPossible &&
        preEffectFailureCode(primaryError) !== undefined
      ) {
        structuredFailureCode = preEffectFailureCode(primaryError);
        structuredFailurePending = true;
      }
    } finally {
      let cleanupError: unknown;
      try {
        if (
          interruptionCleanupPending &&
          interruptionCleanupPromise !== undefined
        ) {
          await interruptionCleanupPromise;
        } else {
          // Physical reap is governed by shutdownGraceMs, separately from execution authority.
          await cleanupChild();
        }
      } catch (error) {
        cleanupError = error;
      }
      if (
        cleanupError !== undefined &&
        (primaryError === undefined || structuredFailureCode !== undefined)
      ) {
        if (cleanupError instanceof CodexAppServerError &&
          cleanupError.code === "HARNESS_UNAVAILABLE") {
          throw new HarnessExecutionFailure(
            "cleanup_failed",
            "cleanup",
            undefined,
            undefined,
            { cause: cleanupError },
          );
        }
        throw new CodexAppServerError("HARNESS_SHUTDOWN_FAILED", { cause: cleanupError });
      }
    }
    if (structuredFailureCode !== undefined) {
      throw PreEffectHarnessFailure.proven(structuredFailureCode);
    }
    if (primaryError !== undefined) {
      if (primaryError instanceof WorkerRuntimeError &&
        (primaryError.code === "EXECUTION_LEASE_EXPIRED" ||
          primaryError.code === "EXECUTION_INTERRUPTED")) {
        throw primaryError;
      }
      throw classifyHarnessFailure(primaryError, phaseRef, observedExitCode);
    }
    throw new HarnessExecutionFailure("provider_process_exited", phaseRef);
  };
}

export function classifyHarnessFailure(
  error: Error,
  phaseRef: HarnessExecutionPhaseRef,
  childExitCode?: number,
): HarnessExecutionFailure {
  const code = error instanceof WorkerRuntimeError || error instanceof CodexAppServerError
    ? error.code
    : "HARNESS_UNAVAILABLE";
  if (code === "HARNESS_VERSION_UNSUPPORTED" ||
    code === "HARNESS_CAPABILITY_MISSING") {
    return new HarnessExecutionFailure(
      "harness_compatibility_mismatch",
      phaseRef,
      undefined,
      undefined,
      { cause: error },
    );
  }
  if (code === "HARNESS_EFFECT_REQUEST_FORBIDDEN") {
    return new HarnessExecutionFailure(
      "server_request_declined",
      phaseRef,
      undefined,
      undefined,
      { cause: error },
    );
  }
  if (code === "HARNESS_OUTPUT_LIMIT_EXCEEDED") {
    return new HarnessExecutionFailure(
      "output_limit_exceeded",
      phaseRef,
      "maximum_output_bytes",
      undefined,
      { cause: error },
    );
  }
  if (code === "HARNESS_CONTEXT_UNSUPPORTED") {
    return new HarnessExecutionFailure(
      "context_limit_exceeded",
      phaseRef,
      "maximum_context_bytes",
      undefined,
      { cause: error },
    );
  }
  if (code === "EXECUTION_USAGE_STOP_REQUIRED") {
    return new HarnessExecutionFailure(
      "token_limit_exceeded",
      phaseRef,
      "maximum_token_count",
      undefined,
      { cause: error },
    );
  }
  if (code === "HARNESS_UNAVAILABLE") {
    return HarnessExecutionFailure.providerProcessExited(phaseRef, childExitCode);
  }
  if (code === "HARNESS_REQUEST_TIMEOUT") {
    return new HarnessExecutionFailure(
      "provider_unresponsive",
      phaseRef,
      undefined,
      undefined,
      { cause: error },
    );
  }
  if (code === "HARNESS_SESSION_NOT_FOUND") {
    return new HarnessExecutionFailure(
      "provider_session_not_found",
      phaseRef,
      undefined,
      undefined,
      { cause: error },
    );
  }
  if (code === "HARNESS_SESSION_RESUME_REJECTED") {
    return new HarnessExecutionFailure(
      "provider_session_resume_rejected",
      phaseRef,
      undefined,
      undefined,
      { cause: error },
    );
  }
  return new HarnessExecutionFailure(
    "provider_protocol_violation",
    phaseRef,
    undefined,
    undefined,
    { cause: error },
  );
}

export function normalizeHarnessError(error: unknown): Error {
  if (error instanceof WorkerRuntimeError || error instanceof CodexAppServerError) {
    return error;
  }
  if (error instanceof CodexAppServerProtocolError) {
    return new CodexAppServerError(error.code, { cause: error });
  }
  return new CodexAppServerError("HARNESS_UNAVAILABLE", { cause: error });
}

export function preEffectFailureCode(
  error: Error,
): PreEffectHarnessFailureCode | undefined {
  if (!(error instanceof CodexAppServerError)) return undefined;
  switch (error.code) {
    case "HARNESS_NOT_INSTALLED":
    case "HARNESS_VERSION_UNSUPPORTED":
    case "HARNESS_CAPABILITY_MISSING":
      return error.code;
    default:
      return undefined;
  }
}

export function requireTrustedFixtureCommand(
  options: RestrictedCodexHarnessOptions,
  command: readonly string[],
): void {
  try {
    if (
      command.some((part) => part.length === 0) ||
      !isAbsolute(options.executablePath) || !isAbsolute(options.fixturePath) ||
      realpathSync(options.executablePath) !== options.executablePath ||
      realpathSync(options.fixturePath) !== options.fixturePath ||
      !statSync(options.executablePath).isFile() || !statSync(options.fixturePath).isFile()
    ) {
      throw new CodexAppServerError("HARNESS_EXECUTABLE_INVALID");
    }
  } catch (error) {
    if (error instanceof CodexAppServerError) throw error;
    throw new CodexAppServerError("HARNESS_EXECUTABLE_INVALID", { cause: error });
  }
}

export function requireSealedIdentity(
  identity: InstalledCodexSealedIdentity | undefined,
): InstalledCodexSealedIdentity {
  if (
    identity === undefined || !(identity.cdhash instanceof Uint8Array) ||
    identity.cdhash.byteLength !== INSTALLED_CODEX_CDHASH_BYTES ||
    typeof identity.device !== "bigint" || typeof identity.inode !== "bigint" ||
    typeof identity.size !== "bigint" ||
    typeof identity.modificationSeconds !== "bigint" ||
    typeof identity.modificationNanoseconds !== "bigint"
  ) {
    throw new CodexAppServerError("HARNESS_EXECUTABLE_INVALID");
  }
  return identity;
}

export function requireTrustedInstalledCommand(
  executablePath: string,
  command: readonly string[],
): void {
  try {
    if (
      !isAbsolute(executablePath) ||
      realpathSync(executablePath) !== executablePath ||
      !statSync(executablePath).isFile() ||
      !sameStrings(command, installedCodexCommand(executablePath))
    ) {
      throw new CodexAppServerError("HARNESS_EXECUTABLE_INVALID");
    }
  } catch (error) {
    if (error instanceof CodexAppServerError) throw error;
    throw new CodexAppServerError("HARNESS_EXECUTABLE_INVALID", { cause: error });
  }
}

export function validateHarnessAuthority(
  context: HarnessContext,
  options: InstalledCodexHarnessOptions | RestrictedCodexHarnessOptions,
  command: readonly string[],
  profile: CodexFixtureProfile,
): void {
  const manifest = context.lease.contextManifest;
  const authority = context.lease.authority;
  const process = authority?.process;
  const resources = authority?.resources;
  const contextByteLength = canonicalProtoBytes(
    MaterializedExecutionContextSchema,
    context.materializedContext,
  ).byteLength;
  const expectedEnvironmentKeys = context.lease.executionProfile === ExecutionProfile.PROVIDER_GOVERNED
    ? ["CODEX_HOME", "HOME", "LANG", "NO_COLOR", "PATH", "TMPDIR"]
    : EXACT_ENVIRONMENT_KEYS;
  if (resources?.maximumContextBytes !== undefined &&
    resources.maximumContextBytes > 0n &&
    BigInt(contextByteLength) > resources.maximumContextBytes) {
    throw new HarnessExecutionFailure(
      "context_limit_exceeded",
      "session",
      "maximum_context_bytes",
    );
  }
  if (
    manifest === undefined || authority === undefined || process === undefined || resources === undefined ||
    !sameStrings(manifest.turnUids, [context.materializedContext.inputTurnUid]) ||
    manifest.memoryEntryUids.length !== 0 || manifest.selectedArtifacts.length !== 0 ||
    !sameStrings(manifest.workspacePathPrefixes, [options.cwd]) ||
    manifest.toolRefs.length !== 0 || manifest.mcpServerRefs.length !== 0 ||
    !sameStrings(manifest.environmentKeyRefs, expectedEnvironmentKeys) ||
    manifest.secretHandleRefs.length !== 0 || manifest.selectedTurns.length !== 0 ||
    manifest.toolSchemas.length !== 0 || manifest.harnessOptions.length !== 0 ||
    manifest.networkPolicy?.mode !== (profile.installed
      ? ExecutionNetworkMode.ALLOW_LIST
      : ExecutionNetworkMode.NONE) ||
    !sameStrings(manifest.networkPolicy.destinationRefs, profile.installed
      ? [CODEX_PROVIDER_NETWORK_DESTINATION_REF]
      : []) ||
    authority.capabilityAllowances.length !== 0 ||
    !sameStrings(authority.workspacePathPrefixes, [options.cwd]) ||
    authority.tools.length !== 0 || authority.mcpServerRefs.length !== 0 ||
    authority.effectRefs.length !== 0 ||
    authority.networkPolicy?.mode !== (profile.installed
      ? ExecutionNetworkMode.ALLOW_LIST
      : ExecutionNetworkMode.NONE) ||
    !sameStrings(authority.networkPolicy.destinationRefs, profile.installed
      ? [CODEX_PROVIDER_NETWORK_DESTINATION_REF]
      : []) ||
    !sameStrings(process.executableRefs, [profile.executableRef]) ||
    process.argumentVectorSha256s.length !== 1 ||
    !equalBytes(process.argumentVectorSha256s[0]!, processArgumentVectorSha256(command)) ||
    !sameStrings(process.environmentKeyRefs, expectedEnvironmentKeys) ||
    process.secretHandleRefs.length !== 0 || process.maximumChildProcessCount !== 1 ||
    (profile.installed
      ? resources.maximumWallTimeMs !== INSTALLED_CODEX_MAXIMUM_WALL_TIME_MS
      : resources.maximumWallTimeMs !== undefined) ||
    resources.maximumOutputBytes === undefined || resources.maximumOutputBytes <= 0n ||
    resources.maximumOutputBytes > BigInt(Number.MAX_SAFE_INTEGER) ||
    resources.maximumContextBytes === undefined || resources.maximumContextBytes <= 0n ||
    resources.maximumCpuTimeMs !== undefined || resources.maximumMemoryBytes !== undefined ||
    (
      resources.maximumTokenCount !== undefined &&
      (
        resources.maximumTokenCount <= 0n ||
        authority.obligations?.reportUsage !== true
      )
    ) ||
    (
      (authority.obligations?.reportUsage === true) !==
        (resources.maximumTokenCount !== undefined)
    ) ||
    resources.maximumCost !== undefined ||
    !validFixtureObligations(authority.obligations) ||
    context.maximumOutputBytes < 1 ||
    BigInt(context.maximumOutputBytes) > resources.maximumOutputBytes ||
    !sameStrings(Object.keys(options.environment).sort(), expectedEnvironmentKeys)
  ) {
    throw new CodexAppServerError("HARNESS_AUTHORITY_MISMATCH");
  }
}

export function validFixtureObligations(
  obligations: NonNullable<
    NonNullable<HarnessContext["lease"]["authority"]>["obligations"]
  > | undefined,
): boolean {
  return obligations === undefined ||
    (
      obligations.progressIntervalMs === 0n &&
      obligations.reportToolCalls === false &&
      obligations.reportFileChanges === false &&
      obligations.reportUsage === true &&
      obligations.reportFinalVerification === false
    );
}

export function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((value, index) => value === right[index]);
}

export function exactTextInput(context: HarnessContext): string {
  const materialized = context.materializedContext;
  if (materialized.turns.length !== 1) {
    throw new CodexAppServerError("HARNESS_CONTEXT_UNSUPPORTED");
  }
  const turn = materialized.turns[0]!;
  if (
    turn.turnUid !== materialized.inputTurnUid ||
    turn.threadUid !== context.agentSession.threadUid ||
    turn.spaceUid !== context.agentSession.spaceUid ||
    turn.contentParts.length !== 1 ||
    turn.contentParts[0]?.part === undefined ||
    turn.contentParts[0].partIndex !== 0 ||
    turn.contentParts[0].part.part.case !== "text"
  ) {
    throw new CodexAppServerError("HARNESS_CONTEXT_UNSUPPORTED");
  }
  return requiredString(turn.contentParts[0].part.part.value.text);
}

export async function response(
  lines: BoundedLineReader,
  id: JsonRpcId,
  timeoutMs: number,
  send: (value: unknown) => void,
  markProviderEffectPossible: () => void = () => undefined,
  mapError: (error: unknown) => CodexAppServerError = () =>
    new CodexAppServerError("HARNESS_REQUEST_FAILED"),
): Promise<Extract<AppServerMessage, { kind: "response" }>> {
  while (true) {
    const message = await nextMessage(lines, timeoutMs);
    if (message.kind === "notification") {
      if (message.method.startsWith("item/") || message.method.startsWith("turn/")) {
        markProviderEffectPossible();
        throw new CodexAppServerError("HARNESS_PROTOCOL_OUT_OF_ORDER");
      }
      continue;
    }
    if (message.kind === "server-request") {
      declineServerRequest(message.id, send);
      throw new CodexAppServerError("HARNESS_EFFECT_REQUEST_FORBIDDEN");
    }
    if (message.id !== id) throw new CodexAppServerError("HARNESS_PROTOCOL_OUT_OF_ORDER");
    if (message.error !== undefined) throw mapError(message.error);
    return message;
  }
}

export async function nextMessage(
  lines: BoundedLineReader,
  timeoutMs: number,
): Promise<AppServerMessage> {
  return parseAppServerMessage(await lines.next(timeoutMs), lines.maximumLineBytes);
}

export function declineServerRequest(id: JsonRpcId, send: (value: unknown) => void): void {
  send({ id, error: { code: -32601, message: "disabled by restricted Spaceskit execution" } });
}

export function recordResult(
  response: Extract<AppServerMessage, { kind: "response" }>,
): Record<string, unknown> {
  return requiredRecord(response.result);
}

export function requireCorrelation(
  params: Record<string, unknown>,
  threadId: string,
  turnId: string,
): void {
  if (params.threadId !== threadId || params.turnId !== turnId) {
    throw new CodexAppServerError("HARNESS_CORRELATION_MISMATCH");
  }
}

export function sameFinalAgentItem(value: unknown, id: string, text: string): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return item.id === id && item.type === "agentMessage" && item.phase === "final_answer" &&
    item.text === text;
}

export function restrictedEnvironment(
  source: Readonly<Record<string, string>>,
  cwd: string,
  profile: CodexFixtureProfile,
): Readonly<Record<string, string>> {
  return providerEnvironment(source, cwd, profile, ExecutionProfile.RESTRICTED);
}

function providerEnvironment(
  source: Readonly<Record<string, string>>,
  cwd: string,
  profile: CodexFixtureProfile,
  executionProfile: ExecutionProfile,
): Readonly<Record<string, string>> {
  requireProviderPaths(cwd, source, profile);
  const entries = Object.entries(source);
  const allowed = executionProfile === ExecutionProfile.PROVIDER_GOVERNED
    ? new Set(["CODEX_HOME", "HOME", "LANG", "NO_COLOR", "PATH", "TMPDIR"])
    : SAFE_ENVIRONMENT_KEYS;
  if (
    entries.length !== allowed.size ||
    source.PATH !== "/usr/bin:/bin" ||
    source.LANG !== "C" ||
    (executionProfile !== ExecutionProfile.PROVIDER_GOVERNED && source.LC_ALL !== "C") ||
    source.NO_COLOR !== "1" ||
    source.TMPDIR === undefined ||
    !isAbsolute(source.TMPDIR) ||
    entries.some(([key, value]) =>
      !allowed.has(key) || value.length === 0 || value.includes("\0")
    )
  ) {
    throw new CodexAppServerError("HARNESS_ENVIRONMENT_FORBIDDEN");
  }
  return Object.freeze(Object.fromEntries(entries));
}

export function requireProviderPaths(
  cwd: string,
  source: Readonly<Record<string, string>>,
  profile: CodexFixtureProfile,
): void {
  if (profile.installed) {
    requireInstalledProviderPaths(cwd, source, profile);
  } else {
    requirePrivateFixturePaths(cwd, source, profile);
  }
}

export function requireInstalledProviderPaths(
  cwd: string,
  source: Readonly<Record<string, string>>,
  profile: CodexFixtureProfile,
): void {
  try {
    const cwdStat = statSync(cwd);
    const providerHomeStat = statSync(profile.providerHome);
    const codexHome = join(profile.providerHome, ".codex");
    const codexHomeStat = statSync(codexHome);
    if (
      !isAbsolute(cwd) || resolve(cwd) !== cwd || cwd === sep ||
      realpathSync(cwd) !== cwd || !cwdStat.isDirectory() ||
      (cwdStat.mode & 0o077) !== 0 || readdirSync(cwd).length !== 0 ||
      !isAbsolute(profile.providerHome) || resolve(profile.providerHome) !== profile.providerHome ||
      realpathSync(profile.providerHome) !== profile.providerHome || !providerHomeStat.isDirectory() ||
      realpathSync(codexHome) !== codexHome || !codexHomeStat.isDirectory() ||
      source.HOME !== profile.providerHome || source.CODEX_HOME !== codexHome ||
      source.TMPDIR === undefined || !isAbsolute(source.TMPDIR)
    ) {
      throw new CodexAppServerError("HARNESS_ENVIRONMENT_FORBIDDEN");
    }
  } catch (error) {
    if (error instanceof CodexAppServerError) throw error;
    throw new CodexAppServerError("HARNESS_ENVIRONMENT_FORBIDDEN", { cause: error });
  }
}

export function requirePrivateFixturePaths(
  cwd: string,
  source: Readonly<Record<string, string>>,
  profile: CodexFixtureProfile,
): void {
  let cwdStat;
  let canonicalCwd;
  let providerHomeStat;
  let canonicalProviderHome;
  try {
    cwdStat = statSync(cwd);
    canonicalCwd = realpathSync(cwd);
    providerHomeStat = statSync(profile.providerHome);
    canonicalProviderHome = realpathSync(profile.providerHome);
  } catch {
    throw new CodexAppServerError("HARNESS_ENVIRONMENT_FORBIDDEN");
  }
  if (
    !isAbsolute(cwd) || resolve(cwd) !== cwd || cwd === sep || canonicalCwd !== cwd ||
    !cwdStat.isDirectory() || (cwdStat.mode & 0o077) !== 0 || readdirSync(cwd).length !== 0 ||
    !isAbsolute(profile.providerHome) ||
    resolve(profile.providerHome) !== profile.providerHome ||
    profile.providerHome === sep ||
    canonicalProviderHome !== profile.providerHome ||
    !providerHomeStat.isDirectory() ||
    (providerHomeStat.mode & 0o077) !== 0 ||
    source.HOME !== profile.providerHome ||
    source.CODEX_HOME !== join(profile.providerHome, ".codex")
  ) {
    throw new CodexAppServerError("HARNESS_ENVIRONMENT_FORBIDDEN");
  }
  if (
    profile.providerSessionPersistence === AgentProviderSessionPersistence.EPHEMERAL
  ) {
    if (profile.providerHome !== cwd) {
      throw new CodexAppServerError("HARNESS_ENVIRONMENT_FORBIDDEN");
    }
    return;
  }
  const codexHome = join(profile.providerHome, ".codex");
  const temporaryDirectory = join(profile.providerHome, "tmp");
  let codexHomeStat;
  let temporaryStat;
  try {
    codexHomeStat = statSync(codexHome);
    temporaryStat = statSync(temporaryDirectory);
  } catch {
    throw new CodexAppServerError("HARNESS_ENVIRONMENT_FORBIDDEN");
  }
  if (
    profile.providerHome === cwd ||
    (cwdStat.mode & 0o777) !== 0o700 ||
    (providerHomeStat.mode & 0o777) !== 0o700 ||
    !sameStrings(readdirSync(profile.providerHome).sort(), [".codex", "tmp"]) ||
    realpathSync(codexHome) !== codexHome ||
    realpathSync(temporaryDirectory) !== temporaryDirectory ||
    !codexHomeStat.isDirectory() ||
    !temporaryStat.isDirectory() ||
    (codexHomeStat.mode & 0o777) !== 0o700 ||
    (temporaryStat.mode & 0o777) !== 0o700 ||
    source.TMPDIR !== temporaryDirectory
  ) {
    throw new CodexAppServerError("HARNESS_ENVIRONMENT_FORBIDDEN");
  }
}

export function sessionMatchesFixtureProfile(
  session: AgentSession,
  profile: CodexFixtureProfile,
): boolean {
  if (
    profile.providerSessionPersistence === AgentProviderSessionPersistence.PERSISTENT
  ) {
    return session.providerRef === "openai" &&
      session.providerSessionPersistence ===
        AgentProviderSessionPersistence.PERSISTENT &&
      session.providerStateRef === profile.providerStateRef;
  }
  return (
    session.providerSessionPersistence ===
      AgentProviderSessionPersistence.UNSPECIFIED ||
    session.providerSessionPersistence === AgentProviderSessionPersistence.EPHEMERAL
  ) && session.providerStateRef === undefined;
}

export class BoundedLineReader {
  readonly maximumLineBytes: number;
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #maximumTotalBytes: number;
  readonly #maximumMessages: number;
  #buffer = new Uint8Array();
  #totalBytes = 0;
  #messageCount = 0;

  constructor(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    maximumLineBytes: number,
    maximumTotalBytes: number,
    maximumMessages: number,
  ) {
    this.#reader = reader;
    this.maximumLineBytes = maximumLineBytes;
    this.#maximumTotalBytes = maximumTotalBytes;
    this.#maximumMessages = maximumMessages;
  }

  async next(timeoutMs: number): Promise<string> {
    while (true) {
      const newline = this.#buffer.indexOf(0x0a);
      if (newline >= 0) {
        this.#messageCount += 1;
        if (this.#messageCount > this.#maximumMessages) {
          throw new CodexAppServerError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
        }
        const bytes = this.#buffer.slice(0, newline);
        this.#buffer = this.#buffer.slice(newline + 1);
        if (bytes.byteLength === 0 || bytes.byteLength > this.maximumLineBytes) {
          throw new CodexAppServerError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
        }
        try {
          return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch (error) {
          throw new CodexAppServerError("HARNESS_PROTOCOL_MALFORMED", { cause: error });
        }
      }
      const read = await withTimeout(
        (signal) => readWithAbort(this.#reader, signal),
        timeoutMs,
      );
      if (read.done) {
        throw new CodexAppServerError(
          this.#buffer.byteLength === 0 ? "HARNESS_UNAVAILABLE" : "HARNESS_PROTOCOL_MALFORMED",
        );
      }
      this.#totalBytes += read.value.byteLength;
      if (this.#totalBytes > this.#maximumTotalBytes) {
        throw new CodexAppServerError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
      }
      const combined = new Uint8Array(this.#buffer.byteLength + read.value.byteLength);
      combined.set(this.#buffer);
      combined.set(read.value, this.#buffer.byteLength);
      this.#buffer = combined;
      if (this.#buffer.byteLength > this.maximumLineBytes && this.#buffer.indexOf(0x0a) < 0) {
        throw new CodexAppServerError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
      }
    }
  }

  async close(): Promise<void> {
    await this.#reader.cancel().catch(() => undefined);
  }
}

export async function collectBounded(
  stream: ReadableStream<Uint8Array>,
  maximumBytes: number,
): Promise<void> {
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.byteLength;
    if (total > maximumBytes) throw new CodexAppServerError("HARNESS_LOG_LIMIT_EXCEEDED");
  }
}

export async function closeDirectChild(
  child: CodexChildProcess,
  graceMs: number,
): Promise<number> {
  if (isVerifiedChild(child)) {
    if (await exitsWithin(child.exited, graceMs)) return child.exited;
    child.terminate();
    return await withShutdownDeadline(child.exited, graceMs);
  }
  if (await exitsWithin(child.exited, graceMs)) {
    return child.exited;
  }
  child.kill("SIGTERM");
  if (await exitsWithin(child.exited, graceMs)) return child.exited;
  child.kill("SIGKILL");
  if (!await exitsWithin(child.exited, graceMs)) {
    throw new CodexAppServerError("HARNESS_SHUTDOWN_TIMEOUT");
  }
  return child.exited;
}

export async function withShutdownDeadline(
  exited: Promise<number>,
  graceMs: number,
): Promise<number> {
  const settled = await Promise.race([
    exited.then((code) => ({ code }), (error: unknown) => ({ error })),
    Bun.sleep(graceMs).then(() => undefined),
  ]);
  if (settled === undefined) {
    throw new CodexAppServerError("HARNESS_SHUTDOWN_TIMEOUT");
  }
  if ("error" in settled) {
    throw new CodexAppServerError("HARNESS_SHUTDOWN_FAILED", { cause: settled.error });
  }
  return settled.code;
}

export async function exitsWithin(exited: Promise<number>, milliseconds: number): Promise<boolean> {
  return await Promise.race([
    exited.then(() => true),
    Bun.sleep(milliseconds).then(() => false),
  ]);
}

export async function withTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  milliseconds: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(controller.signal),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => {
            const error = new CodexAppServerError("HARNESS_REQUEST_TIMEOUT");
            controller.abort(error);
            reject(error);
          },
          milliseconds,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function readWithAbort<T>(
  reader: ReadableStreamDefaultReader<T>,
  signal: AbortSignal,
) {
  if (signal.aborted) return Promise.reject(signal.reason);
  const cancel = () => {
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  return reader.read().finally(() => signal.removeEventListener("abort", cancel));
}

export function positiveBound(value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new CodexAppServerError("HARNESS_LIMIT_INVALID");
  }
  return resolved;
}

export function requiredRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CodexAppServerError("HARNESS_PROTOCOL_MALFORMED");
  }
  return value as Record<string, unknown>;
}

export function requiredString(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new CodexAppServerError("HARNESS_PROTOCOL_MALFORMED");
  }
  return value;
}
