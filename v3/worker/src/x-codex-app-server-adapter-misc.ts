import {
  type ChildProcessByStdio,
  spawn,
} from "node:child_process";
import {
  createHash,
} from "node:crypto";
import {
  once,
} from "node:events";
import type {
  Readable,
} from "node:stream";
import {
  constants,
} from "node:fs";
import {
  open,
} from "node:fs/promises";
import {
  isAbsolute,
  join,
  resolve,
  sep,
} from "node:path";
import {
  tmpdir,
} from "node:os";
import {
  CodexAppServerProtocolError,
  jsonRpcLine,
  parseAppServerMessage,
} from "./codex-app-server-protocol.ts";
import type {
  VerifiedCodexTransport,
} from "./verified-codex-transport.ts";

import {
  CODEX_APP_SERVER_SUPPORTED_SCHEMA,
} from "../../shared/ts/installed-codex-profile.ts";


export const CODEX_APP_SERVER_REQUIRED_REQUEST_METHODS = Object.freeze([
  "initialize",
  "thread/start",
  "thread/resume",
  "thread/read",
  "turn/start",
  "turn/interrupt",
] as const);

export const CODEX_APP_SERVER_REQUIRED_NOTIFICATION_METHODS = Object.freeze([
  "initialized",
] as const);

export const DEFAULT_MAXIMUM_LINE_BYTES = 1024 * 1024;

export const DEFAULT_MAXIMUM_STDOUT_BYTES = 2 * 1024 * 1024;

export const DEFAULT_MAXIMUM_STDERR_BYTES = 64 * 1024;

export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;

export const DEFAULT_SHUTDOWN_GRACE_MS = 1_000;

export const DEFAULT_DISCOVERY_TIMEOUT_MS = 5_000;

export const DEFAULT_MAXIMUM_SCHEMA_BYTES = 16 * 1024 * 1024;

export const MAXIMUM_SCHEMA_DEPTH = 128;

export const MAXIMUM_SCHEMA_NODES = 1_000_000;

export const SAFE_ENVIRONMENT_KEYS = new Set([
  "CODEX_HOME",
  "HOME",
  "LANG",
  "LC_ALL",
  "NO_COLOR",
  "PATH",
  "TMPDIR",
]);

export class CodexAppServerError extends Error {
  constructor(readonly code: string, options?: ErrorOptions) {
    super(code, options);
    this.name = "CodexAppServerError";
  }
}

export interface CodexAppServerProbeOptions {
  readonly executable: string;
  readonly command?: readonly string[];
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly handshakeTimeoutMs?: number;
  readonly shutdownGraceMs?: number;
  readonly maximumLineBytes?: number;
  readonly maximumStdoutBytes?: number;
  readonly maximumStderrBytes?: number;
}

export interface CodexAppServerProbeResult {
  readonly pid: number;
  readonly userAgent: string;
  readonly platformFamily: string;
  readonly platformOs: string;
  readonly ignoredNotificationCount: number;
  readonly deniedServerRequestCount: number;
  readonly stderrByteCount: number;
  readonly forcedTermination: boolean;
}

export interface CodexAppServerDiscoveryResult {
  readonly version: string;
  readonly schemaSha256: string;
  readonly v2SchemaSha256: string;
  readonly requestMethods: ReadonlySet<string>;
  readonly notificationMethods: ReadonlySet<string>;
}

export interface CodexDiscoveryTransportResult {
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly exitCode: number;
  readonly schema?: Uint8Array;
  readonly v2Schema?: Uint8Array;
  readonly clientRequests?: Uint8Array;
  readonly clientNotifications?: Uint8Array;
}

export interface CodexDiscoveryTransport {
  readonly runVersion: () => Promise<CodexDiscoveryTransportResult>;
  readonly generateSchemas: () => Promise<CodexDiscoveryTransportResult>;
}

export interface CodexTransportDiscoveryOptions {
  readonly transport: CodexDiscoveryTransport;
  readonly commandTimeoutMs?: number;
  readonly maximumSchemaBytes?: number;
}

export interface CodexAppServerDiscoveryOptions {
  readonly executable: string;
  readonly commandPrefix?: readonly string[];
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly commandTimeoutMs?: number;
  readonly shutdownGraceMs?: number;
  readonly maximumSchemaBytes?: number;
  /**
   * Who owns the process group both discovery commands run in.
   *
   * Defaults to `isolated`, which is what every caller before the installed
   * preflight relied on. The installed preflight passes `shared` because it
   * runs underneath a native probe that already owns the group and enforces a
   * single outer deadline; two owners of one group would mean this runner
   * signalling its own supervisor.
   */
  readonly processGroup?: BoundedCommandProcessGroup;
  /**
   * Test-only process-control seam, forwarded verbatim to each bounded
   * command. Production omits it and gets the real syscalls. It can only
   * signal and probe — never choose what runs — so substituting it cannot fake
   * the command's own result.
   */
  readonly processControl?: BoundedCommandProcessControl;
}

export type CodexAppServerVersionOptions = Pick<
  CodexAppServerDiscoveryOptions,
  "executable" | "cwd" | "environment" | "commandTimeoutMs" | "shutdownGraceMs"
>;

export interface CodexProviderTerminalReadOptions extends CodexAppServerProbeOptions {
  readonly providerSessionRef: string;
  readonly providerTurnRef: string;
  readonly maximumReadAttempts?: number;
  readonly readBackoffMs?: number;
  /**
   * The verified transport this read must use.
   *
   * Cleanup runs against the same credentials and the same durable Codex state
   * as execution, so it gets the same verified path rather than a second,
   * weaker way in. Its absence is a configuration failure: a cleanup that
   * quietly fell back to an ordinary spawn would be the weakest link in the
   * pair it is meant to settle.
   */
  readonly verifiedTransport?: VerifiedCodexTransport;
}

export interface CodexProviderTerminalReadResult {
  readonly evidence: Uint8Array;
  readonly interruptSent: boolean;
  readonly readAttempts: number;
}

export async function probeCodexAppServer(
  options: CodexAppServerProbeOptions,
): Promise<CodexAppServerProbeResult> {
  const environment = safeEnvironment(options.environment);
  requireIsolatedCwd(options.cwd, environment);
  if (!isAbsolute(options.executable)) {
    throw new CodexAppServerError("HARNESS_EXECUTABLE_INVALID");
  }
  const maximumLineBytes = positiveBound(options.maximumLineBytes, DEFAULT_MAXIMUM_LINE_BYTES);
  const maximumStdoutBytes = positiveBound(options.maximumStdoutBytes, DEFAULT_MAXIMUM_STDOUT_BYTES);
  const maximumStderrBytes = positiveBound(options.maximumStderrBytes, DEFAULT_MAXIMUM_STDERR_BYTES);
  const handshakeTimeoutMs = positiveBound(options.handshakeTimeoutMs, DEFAULT_HANDSHAKE_TIMEOUT_MS);
  const shutdownGraceMs = positiveBound(options.shutdownGraceMs, DEFAULT_SHUTDOWN_GRACE_MS);
  const command = options.command === undefined
    ? [options.executable, "app-server", "--listen", "stdio://"]
    : [...options.command];
  if (command.length === 0 || command.some((part) => part.length === 0)) {
    throw new CodexAppServerError("HARNESS_EXECUTABLE_INVALID");
  }

  const child = Bun.spawn(command, {
    cwd: options.cwd,
    env: environment,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = collectBounded(child.stderr, maximumStderrBytes).then(
    (byteCount) => ({ byteCount, error: undefined }),
    (error: unknown) => ({ byteCount: 0, error }),
  );
  const lines = new BoundedLineReader(child.stdout.getReader(), maximumLineBytes, maximumStdoutBytes);
  let ignoredNotificationCount = 0;
  let deniedServerRequestCount = 0;
  let forcedTermination = false;
  const handshakeDeadline = Date.now() + handshakeTimeoutMs;
  try {
    child.stdin.write(jsonRpcLine({
      method: "initialize",
      id: 1,
      params: {
        clientInfo: { name: "spaceskit", title: "Spaceskit Worker", version: "0.1.0" },
        capabilities: { experimentalApi: false, requestAttestation: false },
      },
    }));
    child.stdin.flush();

    let initializeResult: Record<string, unknown> | undefined;
    while (initializeResult === undefined) {
      const remainingHandshakeMs = handshakeDeadline - Date.now();
      if (remainingHandshakeMs < 1) {
        throw new CodexAppServerError("HARNESS_HANDSHAKE_TIMEOUT");
      }
      const line = await lines.next(remainingHandshakeMs);
      const message = parseAppServerMessage(line, maximumLineBytes);
      if (message.kind === "notification") {
        ignoredNotificationCount += 1;
        continue;
      }
      if (message.kind === "server-request") {
        deniedServerRequestCount += 1;
        child.stdin.write(jsonRpcLine({
          id: message.id,
          error: { code: -32601, message: "disabled during capability probe" },
        }));
        child.stdin.flush();
        continue;
      }
      if (message.id !== 1) {
        throw new CodexAppServerError("HARNESS_PROTOCOL_OUT_OF_ORDER");
      }
      if (message.error !== undefined || !isRecord(message.result)) {
        throw new CodexAppServerError("HARNESS_VERSION_UNSUPPORTED");
      }
      initializeResult = message.result;
    }
    const userAgent = requiredString(initializeResult.userAgent);
    requiredString(initializeResult.codexHome);
    const platformFamily = requiredString(initializeResult.platformFamily);
    const platformOs = requiredString(initializeResult.platformOs);
    child.stdin.write(jsonRpcLine({ method: "initialized" }));
    child.stdin.end();

    const remainingOutput = lines.drain(shutdownGraceMs).then(
      (outputLines) => ({ outputLines, error: undefined }),
      (error: unknown) => ({ outputLines: [] as string[], error }),
    );
    const exitedNaturally = await exitsWithin(child.exited, shutdownGraceMs);
    if (!exitedNaturally) {
      forcedTermination = true;
      await terminateDirectChild(child, shutdownGraceMs);
    }
    const exitCode = await withExitDeadline(child.exited, shutdownGraceMs);
    const remainingResult = await remainingOutput;
    if (remainingResult.error !== undefined) throw remainingResult.error;
    for (const line of remainingResult.outputLines) {
      const message = parseAppServerMessage(line, maximumLineBytes);
      if (message.kind !== "notification") {
        throw new CodexAppServerError("HARNESS_PROTOCOL_OUT_OF_ORDER");
      }
      ignoredNotificationCount += 1;
    }
    const stderrResult = await stderr;
    if (stderrResult.error !== undefined) throw stderrResult.error;
    const stderrByteCount = stderrResult.byteCount;
    if (!forcedTermination && exitCode !== 0) {
      throw new CodexAppServerError("HARNESS_UNAVAILABLE");
    }
    return {
      pid: child.pid,
      userAgent,
      platformFamily,
      platformOs,
      ignoredNotificationCount,
      deniedServerRequestCount,
      stderrByteCount,
      forcedTermination,
    };
  } catch (error) {
    child.stdin.end();
    try {
      await terminateDirectChild(child, shutdownGraceMs);
    } catch (cleanupError) {
      throw new CodexAppServerError("HARNESS_SHUTDOWN_TIMEOUT", {
        cause: new AggregateError([error, cleanupError]),
      });
    }
    await stderr;
    if (error instanceof CodexAppServerError) throw error;
    if (error instanceof CodexAppServerProtocolError) {
      throw new CodexAppServerError(error.code, { cause: error });
    }
    throw new CodexAppServerError("HARNESS_UNAVAILABLE", { cause: error });
  } finally {
    await lines.close();
  }
}


export function requireTransportResult(result: CodexDiscoveryTransportResult): void {
  if (
    result === null || typeof result !== "object" ||
    !(result.stdout instanceof Uint8Array) ||
    !(result.stderr instanceof Uint8Array) ||
    !Number.isSafeInteger(result.exitCode) ||
    result.exitCode < 0 || result.exitCode > 255
  ) {
    throw new CodexAppServerError("HARNESS_TRANSPORT_RESULT_INVALID");
  }
}

export function requireSchemaEvidence(
  result: CodexDiscoveryTransportResult,
  maximumBytes: number,
): readonly [Uint8Array, Uint8Array, Uint8Array, Uint8Array] {
  const evidence = [
    result.schema, result.v2Schema, result.clientRequests, result.clientNotifications,
  ] as const;
  if (evidence.some((bytes) =>
    !(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > maximumBytes
  )) {
    throw new CodexAppServerError("HARNESS_TRANSPORT_RESULT_INVALID");
  }
  return evidence as readonly [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
}

export async function verifyCodexAppServerVersion(
  options: CodexAppServerVersionOptions,
): Promise<void> {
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
  const result = await runBoundedCommand([options.executable, "--version"], {
    cwd: options.cwd,
    environment: safe,
    timeoutMs: commandTimeoutMs,
    shutdownGraceMs,
    maximumStdoutBytes: 512,
    maximumStderrBytes: DEFAULT_MAXIMUM_STDERR_BYTES,
  });
  let version: string;
  try {
    version = new TextDecoder("utf-8", { fatal: true }).decode(result.stdout).trim();
  } catch (error) {
    throw new CodexAppServerError("HARNESS_VERSION_UNSUPPORTED", { cause: error });
  }
  if (
    result.exitCode !== 0 ||
    version !== CODEX_APP_SERVER_SUPPORTED_SCHEMA.version
  ) {
    throw new CodexAppServerError("HARNESS_VERSION_UNSUPPORTED");
  }
}

export function isolatedCodexEnvironment(home: string): Readonly<Record<string, string>> {
  return {
    HOME: home,
    CODEX_HOME: join(home, ".codex"),
    PATH: "/usr/bin:/bin",
    TMPDIR: tmpdir(),
    LANG: "C",
    LC_ALL: "C",
    NO_COLOR: "1",
  };
}

export async function appServerResponse(
  lines: BoundedLineReader,
  requestId: number,
  timeoutMs: number,
  send: (value: unknown) => void,
): Promise<Record<string, unknown>> {
  while (true) {
    const message = parseAppServerMessage(await lines.next(timeoutMs), DEFAULT_MAXIMUM_LINE_BYTES);
    if (message.kind === "notification") continue;
    if (message.kind === "server-request") {
      send({
        id: message.id,
        error: { code: -32601, message: "disabled during provider cleanup" },
      });
      continue;
    }
    if (message.id !== requestId || message.error !== undefined || !isRecord(message.result)) {
      throw new CodexAppServerError("HARNESS_PROTOCOL_OUT_OF_ORDER");
    }
    return message.result;
  }
}

export function requiredRecord(value: unknown, code: string): Record<string, unknown> {
  if (!isRecord(value)) throw new CodexAppServerError(code);
  return value;
}

export function safeEnvironment(environment: Readonly<Record<string, string>>): Record<string, string> {
  const copy: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment)) {
    if (!SAFE_ENVIRONMENT_KEYS.has(key) || value.length === 0 || value.includes("\0")) {
      throw new CodexAppServerError("HARNESS_ENVIRONMENT_FORBIDDEN");
    }
    copy[key] = value;
  }
  if (copy.HOME === undefined || copy.CODEX_HOME === undefined || copy.PATH === undefined) {
    throw new CodexAppServerError("HARNESS_ENVIRONMENT_FORBIDDEN");
  }
  if (resolve(copy.CODEX_HOME) !== resolve(copy.HOME, ".codex")) {
    throw new CodexAppServerError("HARNESS_ENVIRONMENT_FORBIDDEN");
  }
  return copy;
}

export function requireIsolatedCwd(cwd: unknown, environment: Readonly<Record<string, string>>): void {
  const home = environment.HOME;
  if (
    typeof cwd !== "string" ||
    home === undefined ||
    !isAbsolute(cwd) ||
    resolve(cwd) !== resolve(home) ||
    resolve(cwd) === sep
  ) {
    throw new CodexAppServerError("HARNESS_ENVIRONMENT_FORBIDDEN");
  }
}

export function topLevelMethodEnums(value: unknown): Set<string> {
  const methods = new Set<string>();
  if (!isRecord(value) || !Array.isArray(value.oneOf)) {
    throw new CodexAppServerError("HARNESS_VERSION_UNSUPPORTED");
  }
  for (const variant of value.oneOf) {
    if (!isRecord(variant) || !isRecord(variant.properties)) continue;
    const method = variant.properties.method;
    if (!isRecord(method) || !Array.isArray(method.enum)) continue;
    for (const candidate of method.enum) {
      if (typeof candidate === "string" && candidate.length > 0) methods.add(candidate);
    }
  }
  return methods;
}

export function requireMethods(actual: ReadonlySet<string>, required: readonly string[]): void {
  if (required.some((method) => !actual.has(method))) {
    throw new CodexAppServerError("HARNESS_CAPABILITY_MISSING");
  }
}

export class BoundedLineReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #maximumLineBytes: number;
  readonly #maximumTotalBytes: number;
  #buffer = new Uint8Array();
  #totalBytes = 0;

  constructor(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    maximumLineBytes: number,
    maximumTotalBytes: number,
  ) {
    this.#reader = reader;
    this.#maximumLineBytes = maximumLineBytes;
    this.#maximumTotalBytes = maximumTotalBytes;
  }

  async next(timeoutMs: number): Promise<string> {
    while (true) {
      const line = this.#takeLine();
      if (line !== undefined) return line;
      const read = await readWithTimeout(
        this.#reader,
        timeoutMs,
        "HARNESS_HANDSHAKE_TIMEOUT",
      );
      if (read.done) throw new CodexAppServerError("HARNESS_UNAVAILABLE");
      this.#append(read.value);
    }
  }

  async drain(timeoutMs: number): Promise<string[]> {
    const lines: string[] = [];
    const deadline = Date.now() + timeoutMs;
    while (true) {
      let line = this.#takeLine();
      while (line !== undefined) {
        lines.push(line);
        line = this.#takeLine();
      }
      const remaining = deadline - Date.now();
      if (remaining < 1) throw new CodexAppServerError("HARNESS_SHUTDOWN_TIMEOUT");
      const read = await readWithTimeout(
        this.#reader,
        remaining,
        "HARNESS_SHUTDOWN_TIMEOUT",
      );
      if (read.done) {
        if (this.#buffer.byteLength !== 0) {
          throw new CodexAppServerError("HARNESS_PROTOCOL_MALFORMED");
        }
        return lines;
      }
      this.#append(read.value);
    }
  }

  async close(): Promise<void> {
    await this.#reader.cancel().catch(() => undefined);
  }

  #takeLine(): string | undefined {
    const newline = this.#buffer.indexOf(0x0a);
    if (newline < 0) return undefined;
    const bytes = this.#buffer.slice(0, newline);
    this.#buffer = this.#buffer.slice(newline + 1);
    if (bytes.byteLength === 0 || bytes.byteLength > this.#maximumLineBytes) {
      throw new CodexAppServerError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (error) {
      throw new CodexAppServerError("HARNESS_PROTOCOL_MALFORMED", { cause: error });
    }
  }

  #append(bytes: Uint8Array): void {
    this.#totalBytes += bytes.byteLength;
    if (this.#totalBytes > this.#maximumTotalBytes) {
      throw new CodexAppServerError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
    }
    const combined = new Uint8Array(this.#buffer.byteLength + bytes.byteLength);
    combined.set(this.#buffer);
    combined.set(bytes, this.#buffer.byteLength);
    this.#buffer = combined;
    if (this.#buffer.byteLength > this.#maximumLineBytes && this.#buffer.indexOf(0x0a) < 0) {
      throw new CodexAppServerError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
    }
  }
}

export async function collectBounded(
  stream: ReadableStream<Uint8Array>,
  maximumBytes: number,
): Promise<number> {
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.byteLength;
    if (total > maximumBytes) throw new CodexAppServerError("HARNESS_LOG_LIMIT_EXCEEDED");
  }
  return total;
}

export type BoundedCommandChild = ChildProcessByStdio<null, Readable, Readable>;

export interface BoundedCommandProcessControl {
  /** Delivers `signal` to the process group led by `pid`. */
  kill(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
  /** True when the group led by `pid` still exists. */
  groupExists(pid: number): boolean;
  /**
   * Delivers `signal` to the single process `pid`, never to its group.
   *
   * Kept separate from `kill` because that method's whole contract is
   * group-wide delivery — it negates the pid itself. Shared mode must signal
   * one process and only one, so reusing `kill` would have meant either
   * changing its meaning for every existing caller or handing it a
   * pre-negated pid, both of which make the dangerous case the easy one to
   * write by accident. Optional so every existing substitute keeps working;
   * the real syscall is used when a control omits it.
   */
  killChild?(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
}

export const REAL_PROCESS_CONTROL: BoundedCommandProcessControl = {
  kill(pid, signal) {
    try {
      process.kill(-pid, signal);
    } catch (error) {
      if (!isNoSuchProcess(error)) throw error;
    }
  },
  groupExists(pid) {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      if (isNoSuchProcess(error)) return false;
      throw error;
    }
  },
  killChild(pid, signal) {
    try {
      process.kill(pid, signal);
    } catch (error) {
      if (!isNoSuchProcess(error)) throw error;
    }
  },
};

export function isNoSuchProcess(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    (error as NodeJS.ErrnoException).code === "ESRCH";
}

export type BoundedCommandProcessGroup = "isolated" | "shared";

export interface BoundedCommandOptions {
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly shutdownGraceMs: number;
  readonly maximumStdoutBytes: number;
  readonly maximumStderrBytes: number;
  /** Defaults to `isolated`, which is the pre-existing behaviour exactly. */
  readonly processGroup?: BoundedCommandProcessGroup;
  /** Test-only seam; production leaves this unset and gets the real syscalls. */
  readonly processControl?: BoundedCommandProcessControl;
}

export async function runBoundedCommand(
  command: readonly string[],
  options: BoundedCommandOptions,
): Promise<{ readonly exitCode: number; readonly stdout: Uint8Array }> {
  const [executable, ...commandArguments] = command;
  if (executable === undefined) {
    throw new CodexAppServerError("HARNESS_EXECUTABLE_INVALID");
  }
  /**
   * A command with no budget left is refused before it is spawned.
   *
   * `remainingUntil` used to clamp an expired deadline up to one millisecond,
   * so a caller that had already spent its whole bound still got a child
   * spawned and then immediately timed out — real work started after the
   * deadline, and the process-group cleanup it required ran on every such
   * call. Refusing here means the second command of an exhausted discovery is
   * never launched at all.
   */
  if (options.timeoutMs < 1) {
    throw new CodexAppServerError("HARNESS_SHUTDOWN_TIMEOUT");
  }
  const control = options.processControl ?? REAL_PROCESS_CONTROL;
  const processGroup = options.processGroup ?? "isolated";
  const isolated = processGroup === "isolated";
  let child: BoundedCommandChild;
  try {
    child = spawn(executable, commandArguments, {
      cwd: options.cwd,
      env: { ...options.environment },
      // `detached` is precisely what makes the child a group leader. In shared
      // mode it must stay false so the child inherits the caller's group and
      // the outer owner's single signal reaches it.
      detached: isolated,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    throw new CodexAppServerError("HARNESS_NOT_INSTALLED", { cause: error });
  }

  const stdout = new BoundedSink(options.maximumStdoutBytes);
  const stderr = new BoundedSink(options.maximumStderrBytes);
  child.stdout.on("data", (chunk: Uint8Array) => stdout.append(chunk));
  child.stderr.on("data", (chunk: Uint8Array) => stderr.append(chunk));
  // A pipe error after the group is killed is expected, never fatal.
  child.stdout.on("error", () => undefined);
  child.stderr.on("error", () => undefined);

  const spawnFailure = new Promise<never>((_resolve, reject) => {
    child.once("error", (error: Error) =>
      reject(new CodexAppServerError("HARNESS_NOT_INSTALLED", { cause: error })));
  });
  // An unobserved rejection is possible whenever the command completes before
  // `error` fires; the handler keeps that from becoming a process-level
  // unhandled rejection without changing which error the caller sees.
  spawnFailure.catch(() => undefined);
  // `exit` fires when the direct child is reaped, regardless of whether any
  // descendant still holds the pipes open. `close` would wait for the pipes.
  let exitObserved = false;
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => child.once("exit", (code, signal) => {
      exitObserved = true;
      resolve({ code, signal });
    }),
  );

  let primary: unknown;
  let failed = false;
  let status: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let cleanupError: CodexAppServerError | undefined;
  try {
    status = await firstOf(
      [exit, spawnFailure],
      options.timeoutMs,
    );
    if (status === undefined) {
      terminate(control, requirePid(child), "SIGTERM", isolated);
      status = await firstOf([exit], options.shutdownGraceMs);
      if (status === undefined) {
        terminate(control, requirePid(child), "SIGKILL", isolated);
        status = await firstOf([exit], options.shutdownGraceMs);
        if (status === undefined) {
          throw new CodexAppServerError("HARNESS_SHUTDOWN_TIMEOUT");
        }
      }
    }
  } catch (error) {
    primary = error;
    failed = true;
  } finally {
    /**
     * The one cleanup owner. It must run even when the body already threw, and
     * it must not replace the body's error: the caller's diagnosis of *why*
     * the command failed is more informative than the fact that the cleanup
     * that followed also failed. So a cleanup failure is surfaced only when
     * the body succeeded, and otherwise attached to the primary error's
     * `cause` chain via `AggregateError`.
     */
    cleanupError = await reapBoundedCommand(
      child,
      control,
      options.shutdownGraceMs,
      isolated,
      exit,
      () => exitObserved,
    );
  }

  // `exit` can precede delivery of data already buffered in stdout/stderr.
  // The finally block above has completed the one bounded reap and drain, so
  // the sinks are now authoritative and late bytes cannot evade the limits.
  if (stdout.overflowed || stderr.overflowed) {
    const context: unknown[] = [];
    if (failed) context.push(primary);
    if (cleanupError !== undefined) context.push(cleanupError);
    throw new CodexAppServerError(
      "HARNESS_OUTPUT_LIMIT_EXCEEDED",
      context.length === 0
        ? undefined
        : { cause: new AggregateError(context, "HARNESS_OUTPUT_LIMIT_EXCEEDED") },
    );
  }
  if (cleanupError !== undefined) {
    // Nothing failed before cleanup, so the cleanup failure *is* the result:
    // the command must not be reported as succeeding when its group was never
    // proven gone. If the body already failed, keep its code and aggregate the
    // cleanup failure so neither diagnosis is lost.
    if (!failed) throw cleanupError;
    const code = primary instanceof CodexAppServerError
      ? primary.code
      : "HARNESS_SHUTDOWN_TIMEOUT";
    throw new CodexAppServerError(code, {
      cause: new AggregateError([primary, cleanupError], code),
    });
  }
  if (failed) {
    throw primary;
  }
  if (status === undefined) {
    // Every path without a status throws from the body or cleanup. Keep this
    // defensive guard explicit so the returned exit status cannot be guessed.
    throw new CodexAppServerError("HARNESS_SHUTDOWN_TIMEOUT");
  }
  return {
    exitCode: status.code ?? (status.signal === null ? 1 : 128),
    stdout: stdout.bytes(),
  };
}

export function realProcessControlAbsence(error: unknown): boolean {
  if (isNoSuchProcess(error)) return false;
  throw error;
}

export const runBoundedCommandForTest = runBoundedCommand;

export async function reapBoundedCommand(
  child: BoundedCommandChild,
  control: BoundedCommandProcessControl,
  graceMs: number,
  isolated: boolean,
  exit: Promise<unknown>,
  exitObserved: () => boolean,
): Promise<CodexAppServerError | undefined> {
  let failure: CodexAppServerError | undefined;
  try {
    if (child.pid !== undefined) {
      /**
       * What counts as "reaped" differs by owner, and conflating the two is
       * exactly the hole this closes.
       *
       * Isolated: this runner owns the group, so nothing less than an observed
       * empty group is proof — a descendant left running is this function's
       * failure and nobody else's.
       *
       * Shared: the group is the caller's and still contains the caller, so
       * group emptiness is unreachable by construction and demanding it would
       * hang for the full grace on every successful command. The provable
       * thing here is the direct child's own exit, which is what is waited on;
       * anything it left in the shared group belongs to the outer owner, which
       * clears the whole group under its own deadline.
       */
      let reaped: boolean;
      if (isolated) {
        terminate(control, child.pid, "SIGKILL", isolated);
        reaped = await groupAbsentWithin(child.pid, control, graceMs);
      } else if (exitObserved()) {
        reaped = true;
      } else {
        terminate(control, child.pid, "SIGKILL", isolated);
        reaped = await firstOf([exit.then(() => true)], graceMs) === true;
      }
      if (!reaped) {
        failure = new CodexAppServerError("HARNESS_SHUTDOWN_TIMEOUT");
      }
    }
  } catch (error) {
    // A non-`ESRCH` signalling or probing error (`EPERM`, most importantly) is
    // a failure to reap, not a reap. It must never read as absence.
    failure = new CodexAppServerError("HARNESS_SHUTDOWN_TIMEOUT", { cause: error });
  }
  try {
    await drainBounded(child, graceMs);
  } catch (error) {
    failure ??= new CodexAppServerError("HARNESS_SHUTDOWN_TIMEOUT", { cause: error });
  } finally {
    child.stdout.destroy();
    child.stderr.destroy();
  }
  return failure;
}

export function terminate(
  control: BoundedCommandProcessControl,
  pid: number,
  signal: "SIGTERM" | "SIGKILL",
  isolated: boolean,
): void {
  if (isolated) {
    control.kill(pid, signal);
    return;
  }
  const killChild = control.killChild;
  if (killChild !== undefined) {
    killChild.call(control, pid, signal);
    return;
  }
  try {
    process.kill(pid, signal);
  } catch (error) {
    // The child exiting on its own between the decision and the signal is the
    // ordinary case, not a failure to reap.
    if (!isNoSuchProcess(error)) throw error;
  }
}

export function requirePid(child: BoundedCommandChild): number {
  if (child.pid === undefined) {
    throw new CodexAppServerError("HARNESS_NOT_INSTALLED");
  }
  return child.pid;
}

export async function drainBounded(
  child: BoundedCommandChild,
  graceMs: number,
): Promise<void> {
  if (child.stdout.closed && child.stderr.closed) return;
  const closed = Promise.all([
    child.stdout.closed ? Promise.resolve([]) : once(child.stdout, "close"),
    child.stderr.closed ? Promise.resolve([]) : once(child.stderr, "close"),
  ]).then(() => true, () => true);
  await firstOf([closed], graceMs);
}

export async function firstOf<T>(
  promises: readonly Promise<T>[],
  milliseconds: number,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      ...promises,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), milliseconds);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function groupAbsentWithin(
  pid: number,
  control: BoundedCommandProcessControl,
  graceMs: number,
): Promise<boolean> {
  const deadline = performance.now() + graceMs;
  for (;;) {
    if (!control.groupExists(pid)) return true;
    if (performance.now() >= deadline) return false;
    await sleepFor(Math.min(10, Math.max(1, Math.ceil(deadline - performance.now()))));
  }
}

export function sleepFor(milliseconds: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

export class BoundedSink {
  readonly #chunks: Uint8Array[] = [];
  readonly #maximumBytes: number;
  #total = 0;
  overflowed = false;

  constructor(maximumBytes: number) {
    this.#maximumBytes = maximumBytes;
  }

  append(chunk: Uint8Array): void {
    this.#total += chunk.byteLength;
    if (this.#total > this.#maximumBytes) {
      this.overflowed = true;
      return;
    }
    this.#chunks.push(Uint8Array.from(chunk));
  }

  bytes(): Uint8Array {
    const result = new Uint8Array(this.overflowed ? 0 : this.#total);
    let offset = 0;
    for (const chunk of this.#chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result;
  }
}

export async function terminateDirectChild(
  child: { readonly exited: Promise<number>; kill(signal: "SIGTERM" | "SIGKILL"): unknown },
  graceMs: number,
): Promise<void> {
  if (await exitsWithin(child.exited, 1)) return;
  child.kill("SIGTERM");
  if (await exitsWithin(child.exited, graceMs)) return;
  child.kill("SIGKILL");
  if (!await exitsWithin(child.exited, graceMs)) {
    throw new CodexAppServerError("HARNESS_SHUTDOWN_TIMEOUT");
  }
}

export async function withExitDeadline(exited: Promise<number>, milliseconds: number): Promise<number> {
  return await withTimeoutCode(exited, milliseconds, "HARNESS_SHUTDOWN_TIMEOUT");
}

export async function readWithTimeout<T>(
  reader: ReadableStreamDefaultReader<T>,
  milliseconds: number,
  code: string,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new CodexAppServerError(code);
          reject(error);
          void reader.cancel(error).catch(() => undefined);
        }, milliseconds);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function withTimeoutCode<T>(
  promise: Promise<T>,
  milliseconds: number,
  code: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new CodexAppServerError(code)),
          milliseconds,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function exitsWithin(exited: Promise<number>, milliseconds: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      exited.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), milliseconds);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function remainingUntil(deadline: number): number {
  return Math.max(0, Math.ceil(deadline - performance.now()));
}

export function positiveBound(value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new CodexAppServerError("HARNESS_LIMIT_INVALID");
  }
  return resolved;
}

export function requiredString(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new CodexAppServerError("HARNESS_VERSION_UNSUPPORTED");
  }
  return value;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function readBoundedFile(path: string, maximumBytes: number): Promise<Uint8Array> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size < 1 || metadata.size > maximumBytes) {
      throw new CodexAppServerError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (total <= maximumBytes) {
      const buffer = new Uint8Array(Math.min(64 * 1024, maximumBytes + 1 - total));
      const read = await handle.read(buffer, 0, buffer.byteLength, null);
      if (read.bytesRead === 0) break;
      total += read.bytesRead;
      chunks.push(buffer.subarray(0, read.bytesRead));
    }
    if (total !== metadata.size || total > maximumBytes) {
      throw new CodexAppServerError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  } finally {
    await handle.close();
  }
}
