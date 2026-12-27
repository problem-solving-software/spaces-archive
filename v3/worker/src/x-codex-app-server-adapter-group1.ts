
import {
  isAbsolute,
} from "node:path";

import {
  CodexAppServerProtocolError,
  jsonRpcLine,
} from "./codex-app-server-protocol.ts";
import {
  encodeCodexProviderTerminalEvidence,
  type CodexProviderTerminalTurnStatus,
} from "../../shared/ts/codex-provider-terminal-evidence.ts";

import type {
  VerifiedCodexChild,
} from "./verified-codex-spawn.ts";

import {
  BoundedLineReader,
  CodexAppServerError,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_MAXIMUM_LINE_BYTES,
  DEFAULT_MAXIMUM_STDERR_BYTES,
  DEFAULT_MAXIMUM_STDOUT_BYTES,
  appServerResponse,
  collectBounded,
  isRecord,
  positiveBound,
  remainingUntil,
  requireIsolatedCwd,
  requiredRecord,
  safeEnvironment,
  type CodexProviderTerminalReadOptions,
  type CodexProviderTerminalReadResult,
} from "./x-codex-app-server-adapter-misc.ts";

export function requireTransportBudget(deadline: number): void {
  if (remainingUntil(deadline) < 1) {
    throw new CodexAppServerError("HARNESS_DISCOVERY_TIMEOUT");
  }
}

export async function readCodexProviderTurnTerminal(
  options: CodexProviderTerminalReadOptions,
): Promise<CodexProviderTerminalReadResult> {
  const environment = safeEnvironment(options.environment);
  requireIsolatedCwd(options.cwd, environment);
  if (
    !isAbsolute(options.executable) ||
    options.providerSessionRef.length === 0 ||
    options.providerTurnRef.length === 0
  ) {
    throw new CodexAppServerError("PROVIDER_TERMINAL_REQUEST_INVALID");
  }
  const requestTimeoutMs = positiveBound(
    options.handshakeTimeoutMs,
    DEFAULT_HANDSHAKE_TIMEOUT_MS,
  );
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
  const maximumReadAttempts = positiveBound(options.maximumReadAttempts, 3);
  const readBackoffMs = positiveBound(options.readBackoffMs, 25);
  const command = options.command === undefined
    ? [options.executable, "app-server", "--listen", "stdio://"]
    : [...options.command];
  if (command.length === 0 || command.some((part) => part.length === 0)) {
    throw new CodexAppServerError("HARNESS_EXECUTABLE_INVALID");
  }
  if (options.verifiedTransport === undefined) {
    throw new CodexAppServerError("PROVIDER_TERMINAL_UNAVAILABLE");
  }

  /**
   * The child is started by the addon, which derives what it runs from the
   * seal it holds. The `command` and `environment` above are still computed
   * and validated, but neither reaches the child through this call.
   */
  let child: VerifiedCodexChild;
  try {
    child = options.verifiedTransport.spawn();
  } catch (error) {
    throw new CodexAppServerError("PROVIDER_TERMINAL_UNAVAILABLE", { cause: error });
  }
  const stderr = collectBounded(child.stderr, maximumStderrBytes).then(
    () => ({ error: undefined }),
    (error: unknown) => ({ error }),
  );
  const lines = new BoundedLineReader(
    child.stdout.getReader(),
    maximumLineBytes,
    maximumStdoutBytes,
  );
  const send = (value: unknown) => {
    child.stdin.write(jsonRpcLine(value));
    child.stdin.flush();
  };
  let requestId = 1;
  let primaryError: unknown;
  try {
    send({
      method: "initialize",
      id: requestId,
      params: {
        clientInfo: { name: "spaceskit", title: "Spaceskit Cleanup", version: "0.1.0" },
        capabilities: { experimentalApi: false, requestAttestation: false },
      },
    });
    await appServerResponse(lines, requestId, requestTimeoutMs, send);
    send({ method: "initialized" });

    let interruptSent = false;
    for (let readAttempts = 1; readAttempts <= maximumReadAttempts; readAttempts += 1) {
      requestId += 1;
      send({
        method: "thread/read",
        id: requestId,
        params: { threadId: options.providerSessionRef, includeTurns: true },
      });
      const result = await appServerResponse(lines, requestId, requestTimeoutMs, send);
      const thread = requiredRecord(result.thread, "PROVIDER_TERMINAL_RESPONSE_INVALID");
      if (thread.id !== options.providerSessionRef || !Array.isArray(thread.turns)) {
        throw new CodexAppServerError("PROVIDER_TERMINAL_CORRELATION_MISMATCH");
      }
      const matches = thread.turns.filter((turn) =>
        isRecord(turn) && turn.id === options.providerTurnRef
      );
      if (matches.length !== 1) {
        throw new CodexAppServerError("PROVIDER_TERMINAL_CORRELATION_MISMATCH");
      }
      const turn = matches[0]!;
      if (turn.status === "completed" || turn.status === "interrupted" ||
          turn.status === "failed") {
        if (!Number.isSafeInteger(turn.completedAt) || (turn.completedAt as number) < 0) {
          throw new CodexAppServerError("PROVIDER_TERMINAL_RESPONSE_INVALID");
        }
        return {
          evidence: encodeCodexProviderTerminalEvidence({
            providerSessionRef: options.providerSessionRef,
            providerTurnRef: options.providerTurnRef,
            turnStatus: turn.status as CodexProviderTerminalTurnStatus,
            completedAt: turn.completedAt as number,
          }),
          interruptSent,
          readAttempts,
        };
      }
      if (turn.status !== "inProgress") {
        throw new CodexAppServerError("PROVIDER_TERMINAL_RESPONSE_INVALID");
      }
      if (!interruptSent) {
        requestId += 1;
        send({
          method: "turn/interrupt",
          id: requestId,
          params: {
            threadId: options.providerSessionRef,
            turnId: options.providerTurnRef,
          },
        });
        await appServerResponse(lines, requestId, requestTimeoutMs, send);
        interruptSent = true;
      }
      if (readAttempts < maximumReadAttempts) await Bun.sleep(readBackoffMs);
    }
    throw new CodexAppServerError("PROVIDER_TERMINAL_NOT_PROVEN");
  } catch (error) {
    primaryError = error;
    if (error instanceof CodexAppServerError) throw error;
    if (error instanceof CodexAppServerProtocolError) {
      throw new CodexAppServerError(error.code, { cause: error });
    }
    throw new CodexAppServerError("PROVIDER_TERMINAL_UNAVAILABLE", { cause: error });
  } finally {
    child.stdin.end();
    let cleanupError: unknown;
    try {
      // The addon owns this child's lifetime; JS holds no pid to signal.
      //
      // `dispose` is awaited without an outer deadline on purpose: it is the
      // call that closes the descriptors and reaps, and abandoning it partway
      // would leave exactly the orphan it exists to prevent. Its own bounds
      // are what keep it from hanging.
      child.terminate();
      await child.dispose();
      await lines.close();
      const stderrResult = await stderr;
      if (stderrResult.error !== undefined) throw stderrResult.error;
    } catch (error) {
      cleanupError = error;
    }
    if (cleanupError !== undefined && primaryError === undefined) {
      throw new CodexAppServerError("HARNESS_SHUTDOWN_FAILED", { cause: cleanupError });
    }
  }
}
