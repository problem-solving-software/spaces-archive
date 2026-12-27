/**
 * The offline OpenCode ACP fixture as a restricted execution harness over the
 * Agent Client Protocol (spec 05 §2, §4.1, §6): one supervised child per
 * Turn, JSON-RPC 2.0 over its stdio, no tools, no fs/terminal capabilities,
 * an exact five-key environment, its own process group. Every client
 * request and every tool-call update is an effect the RESTRICTED lease
 * forbids: it is answered `cancelled`, the session is cancelled, and the
 * Turn fails closed. Lines are hostile input (`opencode-acp-protocol.ts`).
 */

import { create, type MessageShape } from "@bufbuild/protobuf";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  ExecutionProfile, TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ExecutionInterruptionCleanupDisposition,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  AgentProviderSessionPersistence, type AgentSession, ExecutionNetworkMode,
  MaterializedExecutionContextSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  OPENCODE_ACP_ENVIRONMENT_KEY_REFS as SHARED_ENVIRONMENT_KEY_REFS,
  OPENCODE_ACP_FIXTURE_EXECUTABLE_REF as SHARED_EXECUTABLE_REF,
  OPENCODE_ACP_HARNESS_REF as SHARED_HARNESS_REF,
  OPENCODE_ACP_PROTOCOL_VERSION, OPENCODE_ACP_VERSION,
  opencodeAcpArgumentVectorSha256 as sharedArgumentVectorSha256,
  opencodeAcpCommand as sharedCommand, OpenCodeAcpCommandError,
} from "../../shared/ts/opencode-acp-command.ts";
import {
  BoundedLineReader, classifyHarnessFailure, collectBounded, DEFAULT_MAXIMUM_LINE_BYTES,
  DEFAULT_MAXIMUM_MESSAGES, DEFAULT_MAXIMUM_STDERR_BYTES, DEFAULT_MAXIMUM_STDOUT_BYTES,
  DEFAULT_SHUTDOWN_GRACE_MS, DEFAULT_TIMEOUT_MS, equalBytes, exactTextInput,
  normalizeHarnessError, positiveBound, sameStrings, withTimeout,
} from "./codex-app-server-harness.ts";
import { HarnessExecutionFailure, type HarnessExecutionPhaseRef } from "./harness-execution-failure.ts";
import {
  type ChunkProgressState, classifyClientRequest, classifyRpcError, classifyStopReason, finalText,
  INITIAL_CHUNK_PROGRESS_STATE, normalizeOpenCodeUsage, progressForChunk,
} from "./opencode-acp-events.ts";
import {
  type OpenCodeAcpLaunchPaths, type OpenCodeSupervisedChild, opencodeAcpEnvironment,
  requireOpenCodeProfilePaths, spawnOpenCodeProcessGroup,
} from "./opencode-acp-launch.ts";
import {
  type AcpFrame, type AcpSessionUpdateParams, decodeConfigOptionsResult, decodeInitializeResult,
  decodePromptResult, decodeRequestPermissionParams, decodeSessionNewResult, decodeSessionUpdateParams, encodeInitializeRequest,
  encodeMethodNotFoundResponse, encodePermissionCancelledResponse, encodePromptRequest,
  encodeSessionCancelNotification, encodeSessionCloseRequest,
  encodeSessionNewRequest, encodeSetModelRequest, parseAcpFrame,
} from "./opencode-acp-protocol.ts";
import {
  type HarnessContext, type HarnessResult, type HarnessRunner, WorkerRuntimeError,
} from "./production-runtime.ts";

export const OPENCODE_ACP_HARNESS_REF = SHARED_HARNESS_REF;
export const OPENCODE_ACP_FIXTURE_EXECUTABLE_REF = SHARED_EXECUTABLE_REF;
/** Lexically ordered; manifest and process authority must name exactly this set. */
export const OPENCODE_ACP_ENVIRONMENT_KEY_REFS = SHARED_ENVIRONMENT_KEY_REFS;
export const DEFAULT_OPENCODE_ACP_WALL_TIME_MS = 300_000;
/** OpenCode Zen models run without any credential; a Host model policy must admit them first. */
const CREDENTIAL_FREE_PROVIDER_REF = "opencode";

export interface OpenCodeAcpHarnessOptions extends OpenCodeAcpLaunchPaths {
  /** Configured trusted registry mapping; refs in a lease never select paths directly. */
  readonly executableRegistry: Readonly<Record<string, string>>;
  /** Longest wait between two provider lines, and longest wall time for the whole turn. */
  readonly requestTimeoutMs?: number;
  readonly wallTimeMs?: number;
  readonly shutdownGraceMs?: number;
  readonly maximumLineBytes?: number;
  readonly maximumStdoutBytes?: number;
  readonly maximumStderrBytes?: number;
  readonly maximumEvents?: number;
}

export const opencodeAcpCommand = sharedCommand;
export const opencodeAcpArgumentVectorSha256 = sharedArgumentVectorSha256;
export { opencodeAcpEnvironment };

export function createOpenCodeAcpHarness(options: OpenCodeAcpHarnessOptions): HarnessRunner {
  const environment = opencodeAcpEnvironment(options);
  requireOpenCodeProfilePaths(options, environment);
  const requestTimeoutMs = positiveBound(options.requestTimeoutMs, DEFAULT_TIMEOUT_MS);
  const wallTimeMs = positiveBound(options.wallTimeMs, DEFAULT_OPENCODE_ACP_WALL_TIME_MS);
  const shutdownGraceMs = positiveBound(options.shutdownGraceMs, DEFAULT_SHUTDOWN_GRACE_MS);
  const maximumLineBytes = positiveBound(options.maximumLineBytes, DEFAULT_MAXIMUM_LINE_BYTES);
  const maximumStdoutBytes = positiveBound(options.maximumStdoutBytes, DEFAULT_MAXIMUM_STDOUT_BYTES);
  const maximumStderrBytes = positiveBound(options.maximumStderrBytes, DEFAULT_MAXIMUM_STDERR_BYTES);
  const maximumEvents = positiveBound(options.maximumEvents, DEFAULT_MAXIMUM_MESSAGES);

  return async (context) => {
    requireOpenCodeProfilePaths(options, environment);
    context.requireLeaseLive();
    const session = context.agentSession;
    const persistence = sessionPersistence(session);
    if (
      context.lease.executionProfile !== ExecutionProfile.RESTRICTED ||
      session.harnessRef !== OPENCODE_ACP_HARNESS_REF ||
      session.providerRef.length === 0 || session.modelRef.length === 0 ||
      context.acknowledgedProgressSeq !== 0n || context.providerTurnBinding !== undefined ||
      persistence === undefined || persistence === AgentProviderSessionPersistence.PERSISTENT ||
      session.providerSessionRef !== undefined
    ) {
      throw new WorkerRuntimeError("HARNESS_EXECUTION_PROFILE_UNSUPPORTED");
    }
    if (session.providerRef === CREDENTIAL_FREE_PROVIDER_REF) {
      throw new WorkerRuntimeError("HARNESS_PROVIDER_FORBIDDEN");
    }
    if (!session.modelRef.startsWith(`${session.providerRef}/`)) {
      throw new WorkerRuntimeError("HARNESS_MODEL_MISMATCH");
    }
    const input = exactTextInput(context);
    const executablePath = resolveOpenCodeExecutable(options, context.lease.authority?.process?.executableRefs);
    const command = opencodeAcpCommand({ cwd: options.cwd, executablePath });
    try {
      validateOpenCodeAcpAuthority(context, options.cwd, command);
    } catch (error) {
      if (error instanceof OpenCodeAcpCommandError) throw new WorkerRuntimeError(error.code);
      throw error;
    }
    const leaseWallTimeMs = context.lease.authority?.resources?.maximumWallTimeMs;
    const overallDeadline = Date.now() +
      Math.min(wallTimeMs, Number(leaseWallTimeMs ?? BigInt(wallTimeMs)));
    const boundedTimeout = () => {
      const remaining = overallDeadline - Date.now();
      if (remaining < 1) throw new WorkerRuntimeError("HARNESS_REQUEST_TIMEOUT");
      return Math.min(requestTimeoutMs, remaining);
    };
    const awaitWithinRemainingTime = <T>(operation: (signal: AbortSignal) => Promise<T>) =>
      withTimeout(operation, boundedTimeout());

    let child: OpenCodeSupervisedChild;
    try {
      child = await spawnOpenCodeProcessGroup(command, options.cwd, environment);
    } catch (error) {
      throw new HarnessExecutionFailure(
        "provider_process_spawn_failed", "spawn", undefined, undefined, { cause: error });
    }
    const stderr = collectBounded(child.stderr, maximumStderrBytes)
      .then(() => ({ error: undefined }), (error: unknown) => ({ error }));
    const lines = new BoundedLineReader(
      child.stdout.getReader(), maximumLineBytes, maximumStdoutBytes, maximumEvents,
    );
    let sessionId: string | undefined;
    let cancelRequested = false;
    let cancellationCause: "server_request_declined" | undefined;
    const cancelSession = () => {
      if (sessionId === undefined || cancelRequested) return;
      cancelRequested = true;
      child.stdin.write(encodeSessionCancelNotification(sessionId));
    };
    let interruptionCleanupPending = false;
    let interruptionCleanupPromise:
      Promise<ExecutionInterruptionCleanupDisposition> | undefined;
    let usageReportPromise: Promise<void> | undefined;
    let cleanupPromise: Promise<void> | undefined;
    let observedExitCode: number | undefined;
    const cleanupChild = () => cleanupPromise ??= (async () => {
      child.stdin.end();
      const exitCode = await child.shutdown(shutdownGraceMs, interruptionCleanupPending);
      observedExitCode = exitCode;
      await lines.close();
      const stderrResult = await stderr;
      if (stderrResult.error !== undefined) throw stderrResult.error;
      if (exitCode !== 0 && !interruptionCleanupPending) {
        throw new WorkerRuntimeError("HARNESS_UNAVAILABLE");
      }
    })();
    const onInterruption = () => {
      interruptionCleanupPending = true;
      cancelSession();
      cleanupChild().catch(() => undefined);
    };
    if (context.interruptionSignal.aborted) onInterruption();
    else context.interruptionSignal.addEventListener("abort", onInterruption, { once: true });
    context.registerInterruptionCleanup(() =>
      interruptionCleanupPromise ??= (async () => {
        interruptionCleanupPending = true;
        cancelSession();
        let settlementError: unknown;
        try {
          if (usageReportPromise !== undefined) await usageReportPromise;
        } catch (error) {
          settlementError = error;
        }
        await cleanupChild();
        if (settlementError !== undefined) throw settlementError;
        return ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED;
      })()
    );

    let nextRequestId = 1;
    /**
     * Sends one request and reads until its response. Interleaved
     * `session/update` notifications go to `onUpdate`; any client request is
     * refused, the session cancelled, and the Turn failed closed.
     */
    const call = async <T>(
      encode: (id: number) => string,
      decode: (result: unknown) => T,
      onUpdate: (params: AcpSessionUpdateParams) => Promise<void>,
    ): Promise<{ readonly value: T; readonly rawLine: string }> => {
      const id = nextRequestId++;
      child.stdin.write(encode(id));
      for (;;) {
        const rawLine = await lines.next(boundedTimeout());
        const frame: AcpFrame = parseAcpFrame(rawLine);
        switch (frame.kind) {
          case "response":
            if (frame.id !== id) throw new WorkerRuntimeError("HARNESS_PROTOCOL_OUT_OF_ORDER");
            return { value: decode(frame.result), rawLine };
          case "error":
            if (frame.id !== id) throw new WorkerRuntimeError("HARNESS_PROTOCOL_OUT_OF_ORDER");
            throw new WorkerRuntimeError(classifyRpcError(frame.error));
          case "notification":
            if (frame.method !== "session/update") {
              throw new WorkerRuntimeError("HARNESS_PROTOCOL_UNKNOWN_EVENT");
            }
            const update = decodeSessionUpdateParams(frame.params);
            if (sessionId !== undefined && update.sessionId !== sessionId) {
              throw new WorkerRuntimeError("HARNESS_CORRELATION_MISMATCH");
            }
            await onUpdate(update);
            break;
          case "client_request": {
            const requestClass = classifyClientRequest(frame.method);
            if (requestClass === "permission") {
              const permission = decodeRequestPermissionParams(frame.params);
              if (sessionId === undefined || permission.sessionId !== sessionId) {
                throw new WorkerRuntimeError("HARNESS_CORRELATION_MISMATCH");
              }
            }
            child.stdin.write(requestClass === "permission"
              ? encodePermissionCancelledResponse(frame.id)
              : encodeMethodNotFoundResponse(frame.id));
            cancelSession();
            if (requestClass !== "unknown") cancellationCause = "server_request_declined";
            throw new WorkerRuntimeError(requestClass === "unknown"
              ? "HARNESS_PROTOCOL_UNKNOWN_EVENT" : "HARNESS_EFFECT_ITEM_FORBIDDEN");
          }
        }
      }
    };
    const requireSession = (params: AcpSessionUpdateParams) => {
      if (params.sessionId !== sessionId) throw new WorkerRuntimeError("HARNESS_CORRELATION_MISMATCH");
      if (params.update.kind === "tool_call" || params.update.kind === "tool_call_update") {
        cancelSession();
        cancellationCause = "server_request_declined";
        throw new WorkerRuntimeError("HARNESS_EFFECT_ITEM_FORBIDDEN");
      }
    };
    /** Replayed history and advisory updates are consumed and dropped. */
    const discardUpdate = async (params: AcpSessionUpdateParams) => { requireSession(params); };

    let primaryError: Error | undefined;
    let result: HarnessResult | undefined;
    let phaseRef: HarnessExecutionPhaseRef = "initialize";
    let progressState: ChunkProgressState = INITIAL_CHUNK_PROGRESS_STATE;
    let outputBytes = 0;
    let acknowledgedUsage: MessageShape<typeof TurnUsageSchema> | undefined;
    try {
      const initialized = await call(
        (id) => encodeInitializeRequest(id, OPENCODE_ACP_PROTOCOL_VERSION),
        decodeInitializeResult,
        async () => { throw new WorkerRuntimeError("HARNESS_PROTOCOL_OUT_OF_ORDER"); },
      );
      if (initialized.value.protocolVersion !== OPENCODE_ACP_PROTOCOL_VERSION ||
        initialized.value.agentVersion !== OPENCODE_ACP_VERSION) {
        throw new WorkerRuntimeError("HARNESS_VERSION_UNSUPPORTED");
      }
      context.requireLeaseLive();
      phaseRef = "session";
      const created = await call(
        (id) => encodeSessionNewRequest(id, options.cwd), decodeSessionNewResult,
        async () => { throw new WorkerRuntimeError("HARNESS_PROTOCOL_OUT_OF_ORDER"); },
      );
      sessionId = created.value.sessionId;
      const bound = await awaitWithinRemainingTime((signal) =>
        context.bindAgentSessionProvider(
          created.value.sessionId, `opencode-acp-bind:${context.lease.agentSessionUid}`,
          persistence, signal,
        ));
      if (bound.providerSessionRef !== sessionId || bound.providerSessionPersistence !== persistence ||
        bound.providerStateRef !== session.providerStateRef) {
        throw new WorkerRuntimeError("HARNESS_CORRELATION_MISMATCH");
      }
      if (sessionId === undefined) throw new WorkerRuntimeError("HARNESS_CORRELATION_MISMATCH");
      const selectedSessionId = sessionId;
      const configured = await call(
        (id) => encodeSetModelRequest(id, selectedSessionId, session.modelRef),
        decodeConfigOptionsResult, discardUpdate,
      );
      const model = configured.value.find((option) => option.id === "model");
      if (model === undefined || model.currentValue !== session.modelRef) {
        throw new WorkerRuntimeError("HARNESS_MODEL_MISMATCH");
      }
      context.requireProviderEffectAllowed?.();
      context.requireLeaseLive();
      phaseRef = "turn";
      const prompted = await call(
        (id) => encodePromptRequest(id, selectedSessionId, input), decodePromptResult,
        async (params) => {
          requireSession(params);
          const update = params.update;
          if (update.kind !== "agent_message_chunk") {
            if (update.kind === "user_message_chunk") {
              throw new WorkerRuntimeError("HARNESS_PROTOCOL_OUT_OF_ORDER");
            }
            return;
          }
          if (update.text.length === 0) return;
          outputBytes += new TextEncoder().encode(update.text).byteLength;
          if (outputBytes > context.maximumOutputBytes) {
            throw new WorkerRuntimeError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
          }
          const next = progressForChunk(progressState, update, context.lease.turnUid!);
          context.requireLeaseLive();
          await awaitWithinRemainingTime((signal) => context.reportProgress(next.progress, signal));
          progressState = next.state;
        },
      );
      phaseRef = "completion";
      const stopCode = classifyStopReason(prompted.value.stopReason, cancelRequested);
      if (stopCode !== undefined) throw new WorkerRuntimeError(stopCode);
      const text = finalText(progressState);
      if (text === undefined) throw new WorkerRuntimeError("HARNESS_PROTOCOL_OUT_OF_ORDER");
      if (context.lease.authority?.obligations?.reportUsage === true) {
        if (prompted.value.usage === undefined) throw new WorkerRuntimeError("HARNESS_USAGE_MISSING");
        if (context.reportProviderUsage === undefined) {
          throw new WorkerRuntimeError("HARNESS_USAGE_AUTHORITY_MISSING");
        }
        const observation = normalizeOpenCodeUsage(prompted.value.usage, prompted.rawLine);
        usageReportPromise = awaitWithinRemainingTime((signal) => context.reportProviderUsage!(
          observation.leaseCumulativeUsage, observation.idempotencyKey,
          observation.sourceEvidenceSha256, signal,
        )).then(() => {
          acknowledgedUsage = create(TurnUsageSchema, observation.leaseCumulativeUsage);
        });
        await usageReportPromise.finally(() => { usageReportPromise = undefined; });
      }
      if (persistence === AgentProviderSessionPersistence.EPHEMERAL) {
        child.stdin.write(encodeSessionCloseRequest(nextRequestId++, selectedSessionId));
      }
      result = {
        text,
        finalParts: progressState.parts,
        finalLeaseCumulativeUsage: acknowledgedUsage ?? create(TurnUsageSchema),
      };
    } catch (error) {
      primaryError = normalizeHarnessError(error);
    } finally {
      context.interruptionSignal.removeEventListener("abort", onInterruption);
      let cleanupError: unknown;
      try {
        if (interruptionCleanupPending && interruptionCleanupPromise !== undefined) {
          await interruptionCleanupPromise;
        } else {
          await cleanupChild();
        }
      } catch (error) {
        cleanupError = error;
      }
      if (cleanupError !== undefined && primaryError === undefined) {
        const cause = { cause: cleanupError };
        throw new HarnessExecutionFailure("cleanup_failed", "cleanup", undefined, undefined, cause);
      }
    }
    if (primaryError !== undefined) {
      if (context.interruptionSignal.aborted) throw new WorkerRuntimeError("EXECUTION_INTERRUPTED");
      if (primaryError instanceof WorkerRuntimeError &&
        ["EXECUTION_LEASE_EXPIRED", "EXECUTION_INTERRUPTED"].includes(primaryError.code)) {
        throw primaryError;
      }
      if (cancellationCause !== undefined ||
        (primaryError instanceof WorkerRuntimeError && primaryError.code === "HARNESS_EFFECT_ITEM_FORBIDDEN")) {
        throw new HarnessExecutionFailure(
          "server_request_declined", phaseRef, undefined, undefined, { cause: primaryError });
      }
      if (primaryError instanceof WorkerRuntimeError &&
        ["HARNESS_AUTH_REQUIRED", "HARNESS_UNAVAILABLE"].includes(primaryError.code)) {
        throw new HarnessExecutionFailure("provider_process_exited", phaseRef, undefined, observedExitCode, {
          cause: primaryError,
        });
      }
      throw classifyHarnessFailure(primaryError, phaseRef, observedExitCode);
    }
    if (result === undefined) throw new HarnessExecutionFailure("provider_process_exited", phaseRef);
    return result;
  };
}

/** The persistence a fresh binding declares, derived from the Host-owned session shape. */
function sessionPersistence(session: AgentSession): AgentProviderSessionPersistence | undefined {
  const persistent =
    session.providerSessionPersistence === AgentProviderSessionPersistence.PERSISTENT;
  if (persistent !== (session.providerStateRef !== undefined)) return undefined;
  return persistent
    ? AgentProviderSessionPersistence.PERSISTENT
    : AgentProviderSessionPersistence.EPHEMERAL;
}

function resolveOpenCodeExecutable(
  options: OpenCodeAcpHarnessOptions,
  executableRefs: readonly string[] | undefined,
): string {
  if (!sameStrings(executableRefs ?? [], [OPENCODE_ACP_FIXTURE_EXECUTABLE_REF])) {
    throw new WorkerRuntimeError("HARNESS_AUTHORITY_MISMATCH");
  }
  const configuredPath = options.executableRegistry[OPENCODE_ACP_FIXTURE_EXECUTABLE_REF];
  if (configuredPath === undefined) throw new WorkerRuntimeError("HARNESS_EXECUTABLE_INVALID");
  try {
    if (!isAbsolute(configuredPath) || resolve(configuredPath) !== configuredPath ||
      realpathSync(configuredPath) !== configuredPath || !statSync(configuredPath).isFile()) {
      throw new Error("invalid executable registry entry");
    }
  } catch {
    throw new WorkerRuntimeError("HARNESS_EXECUTABLE_INVALID");
  }
  return configuredPath;
}

export function validateOpenCodeAcpAuthority(
  context: HarnessContext,
  cwd: string,
  command: readonly string[],
): void {
  const manifest = context.lease.contextManifest;
  const authority = context.lease.authority;
  const process = authority?.process;
  const resources = authority?.resources;
  const obligations = authority?.obligations;
  const contextBytes = BigInt(canonicalProtoBytes(
    MaterializedExecutionContextSchema, context.materializedContext,
  ).byteLength);
  if (resources?.maximumContextBytes !== undefined && resources.maximumContextBytes > 0n &&
    contextBytes > resources.maximumContextBytes) {
    throw new HarnessExecutionFailure("context_limit_exceeded", "session", "maximum_context_bytes");
  }
  const environmentKeyRefs = [...OPENCODE_ACP_ENVIRONMENT_KEY_REFS];
  const destinationRefs: string[] = [];
  if (
    manifest === undefined || authority === undefined || process === undefined ||
    resources === undefined ||
    !sameStrings(manifest.turnUids, [context.materializedContext.inputTurnUid]) ||
    manifest.memoryEntryUids.length !== 0 || manifest.selectedArtifacts.length !== 0 ||
    !sameStrings(manifest.workspacePathPrefixes, [cwd]) ||
    manifest.toolRefs.length !== 0 || manifest.mcpServerRefs.length !== 0 ||
    !sameStrings(manifest.environmentKeyRefs, environmentKeyRefs) ||
    manifest.secretHandleRefs.length !== 0 || manifest.selectedTurns.length !== 0 ||
    manifest.toolSchemas.length !== 0 || manifest.harnessOptions.length !== 0 ||
    manifest.networkPolicy?.mode !== ExecutionNetworkMode.NONE ||
    !sameStrings(manifest.networkPolicy.destinationRefs, destinationRefs) ||
    authority.capabilityAllowances.length !== 0 ||
    !sameStrings(authority.workspacePathPrefixes, [cwd]) ||
    authority.tools.length !== 0 || authority.mcpServerRefs.length !== 0 ||
    authority.effectRefs.length !== 0 ||
    authority.networkPolicy?.mode !== ExecutionNetworkMode.NONE ||
    !sameStrings(authority.networkPolicy.destinationRefs, destinationRefs) ||
    !sameStrings(process.executableRefs, [OPENCODE_ACP_FIXTURE_EXECUTABLE_REF]) ||
    process.argumentVectorSha256s.length !== 1 ||
    !equalBytes(process.argumentVectorSha256s[0]!, opencodeAcpArgumentVectorSha256(command)) ||
    !sameStrings(process.environmentKeyRefs, environmentKeyRefs) ||
    process.secretHandleRefs.length !== 0 || process.maximumChildProcessCount !== 1 ||
    (resources.maximumWallTimeMs !== undefined && resources.maximumWallTimeMs <= 0n) ||
    resources.maximumOutputBytes === undefined || resources.maximumOutputBytes <= 0n ||
    resources.maximumOutputBytes > BigInt(Number.MAX_SAFE_INTEGER) ||
    resources.maximumContextBytes === undefined || resources.maximumContextBytes <= 0n ||
    resources.maximumCpuTimeMs !== undefined || resources.maximumMemoryBytes !== undefined ||
    resources.maximumCost !== undefined ||
    (resources.maximumTokenCount !== undefined && resources.maximumTokenCount <= 0n) ||
    (obligations?.reportUsage === true) !== (resources.maximumTokenCount !== undefined) ||
    (obligations !== undefined && (
      obligations.progressIntervalMs !== 0n || obligations.reportToolCalls ||
      obligations.reportFileChanges || !obligations.reportUsage ||
      obligations.reportFinalVerification
    )) ||
    context.maximumOutputBytes < 1 ||
    BigInt(context.maximumOutputBytes) > resources.maximumOutputBytes
  ) {
    throw new WorkerRuntimeError("HARNESS_AUTHORITY_MISMATCH");
  }
}
