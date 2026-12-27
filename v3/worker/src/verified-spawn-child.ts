import { closeSync, createReadStream, createWriteStream } from "node:fs";
import { dirname, join } from "node:path";

export interface VerifiedSpawnResult {
  readonly handle: object;
  readonly stdin: number;
  readonly stdout: number;
  readonly stderr: number;
}

export interface VerifiedSpawnWaitStatus {
  readonly exited: boolean;
  readonly code: number;
  readonly signal: number;
}

export interface VerifiedSpawnLifecycleAddon {
  interrupt(handle: object): number;
  terminate(handle: object): number;
  wait(handle: object): Promise<VerifiedSpawnWaitStatus | number> | VerifiedSpawnWaitStatus | number;
}

export interface VerifiedSpawnChild {
  readonly stdin: { write(chunk: string | Uint8Array): void; flush(): void; end(): void };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  interrupt(): void;
  terminate(): void;
  dispose(): Promise<void>;
}

export type VerifiedSpawnErrorFactory = (code: string, cause?: unknown) => Error;

export function loadVerifiedSpawnAddon<T>(
  filename: string,
  makeError: VerifiedSpawnErrorFactory,
  load?: (path: string) => unknown,
): T {
  const path = join(dirname(process.execPath), filename);
  try {
    if (load !== undefined) return load(path) as T;
    const addonModule: { exports: unknown } = { exports: {} };
    process.dlopen(addonModule, path);
    return addonModule.exports as T;
  } catch (error) {
    throw makeError("VERIFIED_SPAWN_ADDON_UNAVAILABLE", error);
  }
}

export function requireSpawnResult(
  raw: unknown,
  addon: VerifiedSpawnLifecycleAddon,
  makeError: VerifiedSpawnErrorFactory,
): VerifiedSpawnResult {
  if (raw === null || typeof raw !== "object") throw makeError("VERIFIED_SPAWN_RESULT_INVALID");
  const record = raw as Record<string, unknown>;
  // The handle is read exactly once. An accessor-backed result could otherwise hand validation
  // one object and cleanup or the caller another, leaving the real child unmanaged.
  const handle: unknown = record.handle;
  if (handle === null || typeof handle !== "object") {
    throw makeError("VERIFIED_SPAWN_RESULT_INVALID");
  }
  try {
    const stdin = descriptorField(record, "stdin", makeError);
    const stdout = descriptorField(record, "stdout", makeError);
    const stderr = descriptorField(record, "stderr", makeError);
    if (new Set([stdin, stdout, stderr]).size !== 3) throw makeError("VERIFIED_SPAWN_RESULT_INVALID");
    return { handle, stdin, stdout, stderr };
  } catch (error) {
    throw discardUnusableChild(addon, handle, error, makeError);
  }
}

export function discardUnusableChild(
  addon: VerifiedSpawnLifecycleAddon,
  handle: object,
  cause: unknown,
  makeError: VerifiedSpawnErrorFactory,
): Error {
  try { addon.terminate(handle); } catch { /* exact wait remains authoritative */ }
  try {
    const waited = addon.wait(handle);
    if (waited instanceof Promise) {
      waited.catch(() => undefined);
      return makeError("VERIFIED_SPAWN_RESULT_INVALID_CLEANUP_UNCERTAIN", cause);
    }
  } catch (error) {
    return makeError("VERIFIED_SPAWN_RESULT_INVALID_CLEANUP_UNCERTAIN", error);
  }
  return makeError("VERIFIED_SPAWN_RESULT_INVALID", cause);
}

export function createVerifiedSpawnChild(options: {
  readonly result: VerifiedSpawnResult;
  readonly addon: VerifiedSpawnLifecycleAddon;
  readonly maximumStdoutBytes: number;
  readonly maximumStderrBytes: number;
  readonly makeError: VerifiedSpawnErrorFactory;
  readonly closeDescriptor?: (descriptor: number) => void;
  readonly adaptStreams?: (result: VerifiedSpawnResult) => {
    readonly stdin: VerifiedSpawnChild["stdin"];
    readonly stdout: ReadableStream<Uint8Array>;
    readonly stderr: ReadableStream<Uint8Array>;
  };
}): VerifiedSpawnChild {
  const { result, addon, makeError } = options;
  const descriptors = new Set([result.stdin, result.stdout, result.stderr]);
  const closeDescriptor = options.closeDescriptor ?? closeSync;
  let closed = false;
  const closeAll = () => {
    if (closed) return;
    closed = true;
    for (const descriptor of descriptors) {
      try { closeDescriptor(descriptor); } catch { /* reap is authoritative */ }
    }
  };
  const adapted = options.adaptStreams?.(result);
  let stdinFinished = Promise.resolve();
  let stdin = adapted?.stdin;
  if (stdin === undefined) {
    const stream = createWriteStream("", { fd: result.stdin, autoClose: true });
    descriptors.delete(result.stdin);
    let ended = false;
    stdinFinished = new Promise<void>((resolve) => {
      stream.on("close", () => resolve());
      stream.on("error", () => resolve());
    });
    stream.on("error", () => undefined);
    stdin = {
      write(chunk) {
        if (!ended) stream.write(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
      },
      flush() {},
      end() { if (!ended) { ended = true; stream.end(); } },
    };
  }
  let waitPromise: Promise<number> | undefined;
  const reap = () => waitPromise ??= (async () => {
    try { return normalizeWaitStatus(await addon.wait(result.handle), makeError); }
    catch (error) {
      if (error instanceof Error && error.message.startsWith("VERIFIED_SPAWN_")) throw error;
      throw makeError("VERIFIED_SPAWN_WAIT_FAILED", error);
    }
  })();
  let interrupted = false;
  let terminated = false;
  return {
    stdin,
    stdout: adapted?.stdout ?? boundedDescriptorStream(
      result.stdout, options.maximumStdoutBytes, "STDOUT", makeError,
    ),
    stderr: adapted?.stderr ?? boundedDescriptorStream(
      result.stderr, options.maximumStderrBytes, "STDERR", makeError,
    ),
    get exited() { return reap(); },
    interrupt() {
      if (!interrupted) { interrupted = true; requireNativeSuccess(() => addon.interrupt(result.handle), "VERIFIED_SPAWN_INTERRUPT_FAILED", makeError); }
    },
    terminate() {
      if (!terminated) { terminated = true; requireNativeSuccess(() => addon.terminate(result.handle), "VERIFIED_SPAWN_TERMINATE_FAILED", makeError); }
    },
    async dispose() {
      stdin.end();
      await stdinFinished;
      closeAll();
      await reap();
    },
  };
}

export function positiveSpawnBound(
  value: number | undefined,
  fallback: number,
  makeError: VerifiedSpawnErrorFactory,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) throw makeError("VERIFIED_SPAWN_BOUND_INVALID");
  return value;
}

function descriptorField(
  record: Record<string, unknown>, name: string, makeError: VerifiedSpawnErrorFactory,
): number {
  const value = record[name];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw makeError("VERIFIED_SPAWN_RESULT_INVALID");
  }
  return value;
}

function requireNativeSuccess(
  operation: () => unknown, code: string, makeError: VerifiedSpawnErrorFactory,
): void {
  let status: unknown;
  try { status = operation(); } catch (error) { throw makeError(code, error); }
  if (status !== 0) throw makeError(code);
}

function boundedDescriptorStream(
  descriptor: number, maximumBytes: number, label: string, makeError: VerifiedSpawnErrorFactory,
): ReadableStream<Uint8Array> {
  let total = 0;
  const source = createReadStream("", { fd: descriptor, autoClose: false });
  return new ReadableStream<Uint8Array>({
    start(controller) {
      source.on("data", (chunk) => {
        const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk)
          : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        total += bytes.byteLength;
        if (total > maximumBytes) {
          source.destroy();
          controller.error(makeError(`VERIFIED_SPAWN_${label}_LIMIT_EXCEEDED`));
        } else controller.enqueue(bytes);
      });
      source.on("end", () => { try { controller.close(); } catch { /* already errored */ } });
      source.on("error", (error) => controller.error(makeError(`VERIFIED_SPAWN_${label}_FAILED`, error)));
    },
    cancel() { source.destroy(); },
  });
}

function normalizeWaitStatus(status: unknown, makeError: VerifiedSpawnErrorFactory): number {
  if (typeof status === "number") {
    if (!Number.isSafeInteger(status)) throw makeError("VERIFIED_SPAWN_WAIT_INVALID");
    return status;
  }
  if (status === null || typeof status !== "object") throw makeError("VERIFIED_SPAWN_WAIT_INVALID");
  const value = status as Record<string, unknown>;
  if (typeof value.exited !== "boolean" || typeof value.code !== "number" ||
      !Number.isSafeInteger(value.code) || typeof value.signal !== "number" ||
      !Number.isSafeInteger(value.signal)) throw makeError("VERIFIED_SPAWN_WAIT_INVALID");
  return value.exited ? value.code : 128 + value.signal;
}
