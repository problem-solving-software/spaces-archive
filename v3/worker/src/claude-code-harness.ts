/**
 * Claude Code as a managed execution harness (spec 05 §2, §4.1, §6): one
 * supervised child per turn — bidirectional stream-json with Ask mediation,
 * an exact six-key environment, its own process group. Lines are hostile input
 * (`claude-code-events.ts`); every bound ends the run with a typed error.
 */

import { create, type MessageShape } from "@bufbuild/protobuf";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import {
  ContentPartSchema, ExecutionProfile, TextPartSchema, TurnPartAddedSchema, TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentTurnProgressSchema, ExecutionInterruptionCleanupDisposition,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  AgentProviderSessionPersistence, type AgentSession, ExecutionNetworkMode,
  MaterializedExecutionContextSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  CLAUDE_CODE_ENVIRONMENT_KEY_REFS as SHARED_CLAUDE_CODE_ENVIRONMENT_KEY_REFS,
  CLAUDE_CODE_PROVIDER_NETWORK_DESTINATION_REF as SHARED_CLAUDE_CODE_PROVIDER_NETWORK_DESTINATION_REF,
  CLAUDE_CODE_EXECUTABLE_REF as SHARED_CLAUDE_CODE_EXECUTABLE_REF,
  CLAUDE_CODE_HARNESS_REF as SHARED_CLAUDE_CODE_HARNESS_REF,
  claudeCodeArgumentVectorSha256 as sharedClaudeCodeArgumentVectorSha256,
  claudeCodeCommand as sharedClaudeCodeCommand,
  ClaudeCodeCommandError,
} from "../../shared/ts/claude-code-command.ts";
import {
  BoundedLineReader, classifyHarnessFailure, collectBounded, DEFAULT_MAXIMUM_LINE_BYTES,
  DEFAULT_MAXIMUM_MESSAGES, DEFAULT_MAXIMUM_STDERR_BYTES, DEFAULT_MAXIMUM_STDOUT_BYTES,
  DEFAULT_SHUTDOWN_GRACE_MS, DEFAULT_TIMEOUT_MS, equalBytes, exactTextInput,
  normalizeHarnessError, positiveBound, sameStrings, withTimeout,
} from "./codex-app-server-harness.ts";
import { normalizeClaudeCodeUsage, parseClaudeCodeEvent } from "./claude-code-events.ts";
import { ClaudeCodeControlLoop } from "./claude-code-control-loop.ts";
import {
  launchClaudeCodeChild, type ClaudeCodeLaunchOptions, type ClaudeCodeSupervisedChild,
} from "./claude-code-launch.ts";
import { requirePrivateProfileDirectories } from "./claude-code-profile.ts";
import {
  HarnessExecutionFailure, type HarnessExecutionPhaseRef,
} from "./harness-execution-failure.ts";
import {
  type HarnessContext, type HarnessResult, type HarnessRunner, WorkerRuntimeError,
} from "./production-runtime.ts";

export const CLAUDE_CODE_HARNESS_REF = SHARED_CLAUDE_CODE_HARNESS_REF;
export const CLAUDE_CODE_EXECUTABLE_REF = SHARED_CLAUDE_CODE_EXECUTABLE_REF;
export const CLAUDE_CODE_PROVIDER_NETWORK_DESTINATION_REF = SHARED_CLAUDE_CODE_PROVIDER_NETWORK_DESTINATION_REF;
/** Lexically ordered; manifest and process authority must name exactly this set. */
export const CLAUDE_CODE_ENVIRONMENT_KEY_REFS = SHARED_CLAUDE_CODE_ENVIRONMENT_KEY_REFS;
export const DEFAULT_CLAUDE_CODE_WALL_TIME_MS = 300_000;

export interface ClaudeCodeHarnessOptions {
  /** Absolute, canonical executable path. No PATH lookup. */
  readonly executablePath: string;
  /** Absolute directory: child `HOME`, with `CLAUDE_CONFIG_DIR=<profileRoot>/.claude`. */
  readonly profileRoot: string;
  /** Absolute workspace directory; must equal the lease's single workspace prefix. */
  readonly cwd: string;
  readonly temporaryDirectory?: string;
  /** Longest wait between two provider lines, and longest wall time for the whole turn. */
  readonly requestTimeoutMs?: number;
  readonly wallTimeMs?: number;
  readonly shutdownGraceMs?: number;
  readonly maximumLineBytes?: number;
  readonly maximumStdoutBytes?: number;
  readonly maximumStderrBytes?: number;
  readonly maximumEvents?: number;
  /** Test seam: `executablePath` is then Bun and this script stands in for Claude Code. */
  readonly fixtureScriptPath?: string | undefined;
  readonly verifiedSpawn?: ClaudeCodeLaunchOptions["verifiedSpawn"];
}

/** The exact managed argv: stdio permissions on, customizations disabled by safe mode. */
export const claudeCodeCommand = sharedClaudeCodeCommand;
export const claudeCodeArgumentVectorSha256 = sharedClaudeCodeArgumentVectorSha256;

/** The complete child environment. Nothing ambient is consulted. */
export function claudeCodeEnvironment(
  options: Pick<ClaudeCodeHarnessOptions, "profileRoot" | "temporaryDirectory">,
): Readonly<Record<string, string>> {
  const environment = Object.freeze({
    CLAUDE_CONFIG_DIR: join(options.profileRoot, ".claude"),
    HOME: options.profileRoot,
    LANG: "C",
    NO_COLOR: "1",
    PATH: "/usr/bin:/bin",
    TMPDIR: options.temporaryDirectory ?? join(options.profileRoot, "tmp"),
  });
  if (Object.values(environment).some((value) => value.length === 0 || value.includes("\0"))) {
    throw new WorkerRuntimeError("HARNESS_ENVIRONMENT_FORBIDDEN");
  }
  return environment;
}

export function createClaudeCodeHarness(options: ClaudeCodeHarnessOptions): HarnessRunner {
  const environment = claudeCodeEnvironment(options);
  requireProfilePaths(options, environment);
  const requestTimeoutMs = positiveBound(options.requestTimeoutMs, DEFAULT_TIMEOUT_MS);
  const wallTimeMs = positiveBound(options.wallTimeMs, DEFAULT_CLAUDE_CODE_WALL_TIME_MS);
  const shutdownGraceMs = positiveBound(options.shutdownGraceMs, DEFAULT_SHUTDOWN_GRACE_MS);
  const maximumLineBytes = positiveBound(options.maximumLineBytes, DEFAULT_MAXIMUM_LINE_BYTES);
  const maximumStdoutBytes = positiveBound(options.maximumStdoutBytes, DEFAULT_MAXIMUM_STDOUT_BYTES);
  const maximumStderrBytes = positiveBound(options.maximumStderrBytes, DEFAULT_MAXIMUM_STDERR_BYTES);
  const maximumEvents = positiveBound(options.maximumEvents, DEFAULT_MAXIMUM_MESSAGES);

  return async (context) => {
    requireProfilePaths(options, environment);
    context.requireLeaseLive();
    const resumeSessionRef = context.agentSession.providerSessionRef;
    const persistence = sessionPersistence(context.agentSession);
    if (
      context.lease.executionProfile !== ExecutionProfile.RESTRICTED ||
      context.agentSession.harnessRef !== CLAUDE_CODE_HARNESS_REF ||
      context.agentSession.providerRef.length === 0 || context.agentSession.modelRef.length === 0 ||
      context.acknowledgedProgressSeq !== 0n || context.providerTurnBinding !== undefined ||
      persistence === undefined ||
      (resumeSessionRef !== undefined && persistence !== AgentProviderSessionPersistence.PERSISTENT)
    ) {
      throw new WorkerRuntimeError("HARNESS_EXECUTION_PROFILE_UNSUPPORTED");
    }
    const input = exactTextInput(context);
    const command = claudeCodeCommand({
      executablePath: options.executablePath,
      fixtureScriptPath: options.fixtureScriptPath,
      modelRef: context.agentSession.modelRef,
      persistent: persistence === AgentProviderSessionPersistence.PERSISTENT,
      resumeSessionRef,
    });
    try {
      validateClaudeCodeAuthority(context, options.cwd, command);
    } catch (error) {
      if (error instanceof ClaudeCodeCommandError) {
        throw new WorkerRuntimeError(error.code);
      }
      throw error;
    }
    if (persistence === AgentProviderSessionPersistence.PERSISTENT
        && options.verifiedSpawn === undefined) {
      throw new WorkerRuntimeError("HARNESS_VERIFIED_SPAWN_REQUIRED");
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

    let child: ClaudeCodeSupervisedChild;
    try {
      child = await launchClaudeCodeChild({
        executablePath: options.executablePath,
        providerHome: options.profileRoot,
        workspace: options.cwd,
        environment,
        modelRef: context.agentSession.modelRef,
        ...(resumeSessionRef === undefined ? {} : { resumeSessionRef }),
        ...(options.verifiedSpawn === undefined ? {} : { verifiedSpawn: options.verifiedSpawn }),
      }, command, persistence);
    } catch (error) {
      throw new HarnessExecutionFailure(
        "provider_process_spawn_failed", "spawn", undefined, undefined, { cause: error });
    }
    const stderr = collectBounded(child.stderr, maximumStderrBytes)
      .then(() => ({ error: undefined }), (error: unknown) => ({ error }));
    const lines = new BoundedLineReader(
      child.stdout.getReader(), maximumLineBytes, maximumStdoutBytes, maximumEvents,
    );
    let providerSessionId: string | undefined;
    const control = new ClaudeCodeControlLoop(
      context,
      (value) => child.stdin.write(`${JSON.stringify(value)}\n`),
      () => providerSessionId,
    );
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
      void control.close("cancelled");
      cleanupChild().catch(() => undefined);
    };
    if (context.interruptionSignal.aborted) onInterruption();
    else context.interruptionSignal.addEventListener("abort", onInterruption, { once: true });
    context.registerInterruptionCleanup(() =>
      interruptionCleanupPromise ??= (async () => {
        interruptionCleanupPending = true;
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

    let primaryError: Error | undefined;
    let result: HarnessResult | undefined;
    let phaseRef: HarnessExecutionPhaseRef = "initialize";
    const parts: MessageShape<typeof ContentPartSchema>[] = [];
    let lastAssistantText: string | undefined;
    let outputBytes = 0;
    let acknowledgedUsage: MessageShape<typeof TurnUsageSchema> | undefined;
    try {
      child.stdin.write(claudeCodeUserMessage(input));
      const nextLine = () => Promise.race([lines.next(boundedTimeout()), control.failure]);
      const first = parseClaudeCodeEvent(await nextLine());
      if (first.kind !== "init") throw new WorkerRuntimeError("HARNESS_PROTOCOL_OUT_OF_ORDER");
      if (first.mcpServerCount !== 0) {
        throw new WorkerRuntimeError("HARNESS_RESTRICTED_POSTURE_MISMATCH");
      }
      const sessionId = first.sessionId;
      providerSessionId = sessionId;
      context.requireLeaseLive();
      phaseRef = "session";
      if (resumeSessionRef === undefined) {
        const bound = await awaitWithinRemainingTime((signal) =>
          context.bindAgentSessionProvider(
            sessionId, `claude-code-bind:${context.lease.agentSessionUid}`, persistence, signal,
          ));
        if (bound.providerSessionRef !== sessionId || bound.providerSessionPersistence !== persistence ||
          bound.providerStateRef !== context.agentSession.providerStateRef) {
          throw new WorkerRuntimeError("HARNESS_CORRELATION_MISMATCH");
        }
      } else if (sessionId !== resumeSessionRef) {
        throw new WorkerRuntimeError("HARNESS_CORRELATION_MISMATCH");
      }
      context.requireProviderEffectAllowed?.();
      context.requireLeaseLive();
      phaseRef = "turn";
      while (result === undefined) {
        const line = await nextLine();
        const event = parseClaudeCodeEvent(line);
        if (event.kind === "init") throw new WorkerRuntimeError("HARNESS_PROTOCOL_OUT_OF_ORDER");
        if ("sessionId" in event && event.sessionId !== undefined && event.sessionId !== sessionId) {
          throw new WorkerRuntimeError("HARNESS_CORRELATION_MISMATCH");
        }
        if (event.kind === "controlRequest") {
          control.accept(event.value);
          continue;
        }
        if (event.kind === "controlCancel") {
          control.cancel(event.requestId);
          continue;
        }
        if (event.kind === "keepAlive" || event.kind === "status" || event.kind === "user") continue;
        if (event.kind === "assistant") {
          if (event.text.length === 0) continue;
          outputBytes += new TextEncoder().encode(event.text).byteLength;
          if (outputBytes > context.maximumOutputBytes) {
            throw new WorkerRuntimeError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
          }
          const part = create(ContentPartSchema, {
            part: { case: "text", value: create(TextPartSchema, { text: event.text }) },
          });
          const added = create(TurnPartAddedSchema, {
            turnUid: context.lease.turnUid!, partIndex: parts.length, part,
          });
          context.requireLeaseLive();
          await awaitWithinRemainingTime((signal) => context.reportProgress(create(
            AgentTurnProgressSchema,
            { progress: { case: "partAdded", value: added }, providerEventRef: event.providerEventRef },
          ), signal));
          parts.push(part);
          lastAssistantText = event.text;
          continue;
        }
        phaseRef = "completion";
        await control.close("expired");
        if (!event.succeeded) throw new WorkerRuntimeError("HARNESS_TURN_FAILED");
        if (lastAssistantText === undefined || event.text !== lastAssistantText) {
          throw new WorkerRuntimeError(lastAssistantText === undefined
            ? "HARNESS_PROTOCOL_OUT_OF_ORDER" : "HARNESS_TERMINAL_SNAPSHOT_MISMATCH");
        }
        if (context.lease.authority?.obligations?.reportUsage === true) {
          if (event.usage === undefined) throw new WorkerRuntimeError("HARNESS_USAGE_MISSING");
          if (context.reportProviderUsage === undefined) {
            throw new WorkerRuntimeError("HARNESS_USAGE_AUTHORITY_MISSING");
          }
          const observation = normalizeClaudeCodeUsage(event.usage, line);
          usageReportPromise = awaitWithinRemainingTime((signal) => context.reportProviderUsage!(
            observation.leaseCumulativeUsage, observation.idempotencyKey,
            observation.sourceEvidenceSha256, signal,
          )).then(() => {
            acknowledgedUsage = create(TurnUsageSchema, observation.leaseCumulativeUsage);
          });
          await usageReportPromise.finally(() => { usageReportPromise = undefined; });
        }
        result = {
          text: event.text,
          finalParts: parts,
          finalLeaseCumulativeUsage: acknowledgedUsage ?? create(TurnUsageSchema),
        };
      }
    } catch (error) {
      primaryError = normalizeHarnessError(error);
    } finally {
      context.interruptionSignal.removeEventListener("abort", onInterruption);
      let cleanupError: unknown;
      try {
        await control.close(context.interruptionSignal.aborted ? "cancelled" : "expired");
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
      throw classifyHarnessFailure(primaryError, phaseRef, observedExitCode);
    }
    if (result === undefined) throw new HarnessExecutionFailure("provider_process_exited", phaseRef);
    return result;
  };
}

function claudeCodeUserMessage(text: string): string {
  return `${JSON.stringify({
    type: "user", session_id: "", message: { role: "user", content: text },
    parent_tool_use_id: null,
  })}\n`;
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

export function validateClaudeCodeAuthority(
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
  const environmentKeyRefs = [...CLAUDE_CODE_ENVIRONMENT_KEY_REFS];
  const destinationRefs = [CLAUDE_CODE_PROVIDER_NETWORK_DESTINATION_REF];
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
    manifest.networkPolicy?.mode !== ExecutionNetworkMode.ALLOW_LIST ||
    !sameStrings(manifest.networkPolicy.destinationRefs, destinationRefs) ||
    authority.capabilityAllowances.length !== 0 ||
    !sameStrings(authority.workspacePathPrefixes, [cwd]) ||
    authority.tools.length !== 0 || authority.mcpServerRefs.length !== 0 ||
    authority.effectRefs.length !== 0 ||
    authority.networkPolicy?.mode !== ExecutionNetworkMode.ALLOW_LIST ||
    !sameStrings(authority.networkPolicy.destinationRefs, destinationRefs) ||
    !sameStrings(process.executableRefs, [CLAUDE_CODE_EXECUTABLE_REF]) ||
    process.argumentVectorSha256s.length !== 1 ||
    !equalBytes(process.argumentVectorSha256s[0]!, claudeCodeArgumentVectorSha256(command)) ||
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

function requireProfilePaths(
  options: ClaudeCodeHarnessOptions,
  environment: Readonly<Record<string, string>>,
): void {
  let executablesValid = false;
  let cwdValid = false;
  try {
    executablesValid = [options.executablePath, options.fixtureScriptPath ?? options.executablePath]
      .every((path) => isAbsolute(path) && realpathSync(path) === path && statSync(path).isFile());
    const cwd = options.cwd;
    cwdValid = isAbsolute(cwd) && resolve(cwd) === cwd && cwd !== sep &&
      realpathSync(cwd) === cwd && statSync(cwd).isDirectory();
  } catch {
    // An unreadable path is an invalid one.
  }
  if (!executablesValid) throw new WorkerRuntimeError("HARNESS_EXECUTABLE_INVALID");
  if (!cwdValid) throw new WorkerRuntimeError("HARNESS_ENVIRONMENT_FORBIDDEN");
  requirePrivateProfileDirectories({
    profile_root: options.profileRoot,
    config_dir: environment.CLAUDE_CONFIG_DIR!,
    temporary_dir: environment.TMPDIR!,
  });
}
