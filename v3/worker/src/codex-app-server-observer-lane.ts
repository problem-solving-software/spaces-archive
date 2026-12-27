import { chmod, lstat, mkdir, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { randomBytes } from "node:crypto";
import { INSTALLED_CODEX_EXECUTABLE_PATH } from "../../shared/ts/installed-codex-profile.ts";
import { CodexAppServerObserver } from "./codex-app-server-observer.ts";
import { submitNativeObservation, type ObservationSubmissionOutcome } from "./observation-submission-native.ts";
import type { ObservationSubmissionReceipt } from "./observation-submission-protocol.ts";
import { readInstalledCodexSealFromEnvironment, type InstalledCodexSealedIdentity } from "./installed-codex-seal.ts";
import { WorkerRuntimeError } from "./production-runtime.ts";
import { spawnVerifiedInstalledCodexObserver } from "./verified-codex-spawn.ts";

const SUBMISSION_DELAYS_MS = [100, 250] as const;
const RECONNECT_DELAYS_MS = [100, 250, 500, 1_000, 2_000] as const;
const MAXIMUM_PENDING_RECEIPTS = 256;

export interface CodexObserverLaneChild {
  readonly exited: Promise<number>;
  readonly stdout?: ReadableStream<Uint8Array>;
  readonly stderr?: ReadableStream<Uint8Array>;
  terminate(): void;
  dispose(): Promise<void>;
}

export interface CodexObserverLaneObserver {
  start(): Promise<void>;
  stop(): void;
}

export interface CodexObserverLaneObserverOptions {
  readonly endpoint: string;
  readonly sourceUid: string;
  readonly connectionEpoch: string;
  readonly onReceipt: (receipt: ObservationSubmissionReceipt) => void;
  readonly onState?: (state: "connecting" | "connected" | "disconnected" | "unavailable", error?: WorkerRuntimeError) => void;
  readonly onDrop?: (error: WorkerRuntimeError) => void;
}

export async function deliverCodexObservationReceipt(
  token: Uint8Array,
  receipt: ObservationSubmissionReceipt,
  dependencies: {
    readonly submit?: (token: Uint8Array, receipt: ObservationSubmissionReceipt) => ObservationSubmissionOutcome;
    readonly sleep?: (milliseconds: number) => Promise<void>;
  } = {},
): Promise<void> {
  const submit = dependencies.submit ?? submitNativeObservation;
  const sleep = dependencies.sleep ?? delay;
  for (let attempt = 0; attempt <= SUBMISSION_DELAYS_MS.length; attempt += 1) {
    if (submit(token, receipt) === "committed") return;
    const wait = SUBMISSION_DELAYS_MS[attempt];
    if (wait !== undefined) await sleep(wait);
  }
  throw new WorkerRuntimeError("CODEX_OBSERVATION_SUBMISSION_UNAVAILABLE");
}

export async function runCodexAppServerObserverLane(options: {
  readonly sourceUid: string;
  readonly token: Uint8Array;
  readonly executablePath: string;
  readonly providerHome: string;
  readonly temporaryDirectory: string;
  readonly sealedIdentity: InstalledCodexSealedIdentity;
  readonly signal?: AbortSignal;
  readonly prepareSocket?: (temporaryDirectory: string) => Promise<string>;
  readonly spawn?: (options: {
    executablePath: string; identity: InstalledCodexSealedIdentity; providerHome: string;
    executionProfile: "provider_governed"; socketPath: string;
  }) => CodexObserverLaneChild;
  readonly createObserver?: (options: CodexObserverLaneObserverOptions) => CodexObserverLaneObserver;
  readonly submit?: (token: Uint8Array, receipt: ObservationSubmissionReceipt) => ObservationSubmissionOutcome;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}): Promise<void> {
  validateInputs(options);
  const socketPath = await (options.prepareSocket ?? prepareOwnedSocket)(options.temporaryDirectory);
  const child = (options.spawn ?? spawnVerifiedInstalledCodexObserver)({
    executablePath: options.executablePath, identity: options.sealedIdentity,
    providerHome: options.providerHome, executionProfile: "provider_governed", socketPath,
  });
  const signal = options.signal;
  const sleep = options.sleep ?? delay;
  let observer: CodexObserverLaneObserver | undefined;
  let fatal: WorkerRuntimeError | undefined;
  const childExit = child.exited.then(code => {
    throw new WorkerRuntimeError(code === 0 ? "HARNESS_UNEXPECTED_EXIT" : "HARNESS_UNEXPECTED_EXIT");
  });
  const childOutput = Promise.all([
    drainChildOutput(child.stdout), drainChildOutput(child.stderr),
  ]).then(() => new Promise<never>(() => {}));
  try {
    if (options.prepareSocket === undefined) await waitForSocket(socketPath, signal, sleep);
    for (let reconnect = 0; !signal?.aborted; reconnect += 1) {
      const queue: ObservationSubmissionReceipt[] = [];
      let pumping: Promise<void> | undefined;
      let disconnect!: (error?: WorkerRuntimeError) => void;
      const disconnected = new Promise<WorkerRuntimeError | undefined>(resolve => { disconnect = resolve; });
      const pump = () => pumping ??= (async () => {
        while (queue.length > 0) {
          await deliverCodexObservationReceipt(options.token, queue[0]!, {
            ...(options.submit === undefined ? {} : { submit: options.submit }), sleep,
          });
          queue.shift();
        }
      })().catch(error => {
        fatal = typed(error, "CODEX_OBSERVATION_SUBMISSION_UNAVAILABLE");
        disconnect(fatal);
      }).finally(() => { pumping = undefined; if (queue.length > 0 && !fatal) pump(); });
      observer = (options.createObserver ?? (value => new CodexAppServerObserver(value)))({
        endpoint: `unix://${socketPath}`, sourceUid: options.sourceUid,
        connectionEpoch: `${Date.now()}-${reconnect}-${randomBytes(8).toString("hex")}`,
        onReceipt: receipt => {
          if (queue.length >= MAXIMUM_PENDING_RECEIPTS) {
            fatal = new WorkerRuntimeError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
            disconnect(fatal);
            return;
          }
          queue.push(receipt); pump();
        },
        onState: (state, error) => { if (state === "disconnected" || state === "unavailable") disconnect(error); },
        onDrop: error => { fatal = error; disconnect(error); },
      });
      try {
        await observer.start();
        const outcome = await Promise.race([
          disconnected,
          childExit,
          childOutput,
          abortResult(signal),
        ]);
        if (pumping !== undefined) await pumping;
        if (fatal) throw fatal;
        if (signal?.aborted) break;
        if (outcome !== undefined && outcome.code !== "HARNESS_UNEXPECTED_EXIT") throw outcome;
      } finally {
        observer.stop(); observer = undefined;
      }
      await sleep(RECONNECT_DELAYS_MS[Math.min(reconnect, RECONNECT_DELAYS_MS.length - 1)]!);
    }
  } finally {
    observer?.stop();
    try { child.terminate(); } catch { /* dispose remains authoritative */ }
    await child.dispose();
    options.token.fill(0);
    if (options.prepareSocket === undefined) await rm(dirname(socketPath), { recursive: true, force: true });
  }
}

export async function codexAppServerObserverMain(): Promise<void> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  try {
    await runCodexAppServerObserverLane({
      sourceUid: required("SPACES_OBSERVATION_SOURCE_UID"),
      token: decodeToken(required("SPACES_OBSERVATION_SOURCE_TOKEN_HEX")),
      executablePath: INSTALLED_CODEX_EXECUTABLE_PATH,
      providerHome: required("SPACES_CODEX_PROVIDER_HOME"),
      temporaryDirectory: required("SPACES_CODEX_PROVIDER_TMPDIR"),
      sealedIdentity: readInstalledCodexSealFromEnvironment(), signal: controller.signal,
    });
  } finally { process.off("SIGTERM", stop); }
}

async function prepareOwnedSocket(temporaryDirectory: string): Promise<string> {
  if (!isAbsolute(temporaryDirectory) || temporaryDirectory.includes("\0")) throw new WorkerRuntimeError("CODEX_OBSERVATION_SOCKET_UNSAFE");
  const directory = join(temporaryDirectory, `codex-observer-${process.pid}`);
  await mkdir(directory, { recursive: false, mode: 0o700 });
  await chmod(directory, 0o700);
  const canonical = await realpath(directory);
  const status = await lstat(canonical);
  if (canonical !== directory || !status.isDirectory() || status.uid !== process.geteuid?.() || (status.mode & 0o777) !== 0o700) {
    throw new WorkerRuntimeError("CODEX_OBSERVATION_SOCKET_UNSAFE");
  }
  return join(directory, "app-server.sock");
}

async function waitForSocket(path: string, signal: AbortSignal | undefined, sleep: (milliseconds: number) => Promise<void>): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (signal?.aborted) return;
    try { if ((await lstat(path)).isSocket()) return; } catch { /* child may still be binding */ }
    await sleep(100);
  }
  throw new WorkerRuntimeError("CODEX_OBSERVATION_SOCKET_UNAVAILABLE");
}

function abortResult(signal?: AbortSignal): Promise<undefined> {
  if (signal?.aborted) return Promise.resolve(undefined);
  return new Promise(resolve => signal?.addEventListener("abort", () => resolve(undefined), { once: true }));
}

function validateInputs(options: { sourceUid: string; token: Uint8Array; executablePath: string; providerHome: string; temporaryDirectory: string }): void {
  if (!/^obr_[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/.test(options.sourceUid) ||
      options.token.byteLength !== 32 || !isAbsolute(options.executablePath) || !isAbsolute(options.providerHome)) {
    throw new WorkerRuntimeError("CODEX_OBSERVATION_INVALID_OPTIONS");
  }
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new WorkerRuntimeError("WORKER_CONFIGURATION_INVALID");
  return value;
}

function decodeToken(value: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(value)) throw new WorkerRuntimeError("WORKER_CONFIGURATION_INVALID");
  return Uint8Array.from(Buffer.from(value, "hex"));
}

function delay(milliseconds: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, milliseconds)); }
function typed(error: unknown, fallback: string): WorkerRuntimeError { return error instanceof WorkerRuntimeError ? error : new WorkerRuntimeError(fallback); }

async function drainChildOutput(stream: ReadableStream<Uint8Array> | undefined): Promise<void> {
  if (stream === undefined) return;
  const reader = stream.getReader();
  try { while (!(await reader.read()).done) { /* bounded by the verified spawn adapter */ } }
  finally { reader.releaseLock(); }
}
