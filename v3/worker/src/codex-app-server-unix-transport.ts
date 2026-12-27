import { realpath, lstat, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { DEFAULT_MAXIMUM_LINE_BYTES, DEFAULT_MAXIMUM_STDOUT_BYTES } from "./codex-app-server-adapter.ts";
import { CodexAppServerProtocolError, jsonRpcLine, parseAppServerMessage, type JsonRpcId, type JsonRpcNotification } from "./codex-app-server-protocol.ts";
import { WorkerRuntimeError } from "./production-runtime.ts";

/** Private, single-connection observer transport. Never launches or owns a provider. */
export class CodexAppServerUnixTransport {
  private socket: Bun.Socket | undefined;
  private closed = false;
  private started = false;
  private incoming = Buffer.alloc(0);
  private outgoing = Buffer.alloc(0);
  private receivedBytes = 0;
  private nextRequest = 0;
  private connectReject: ((error: WorkerRuntimeError) => void) | undefined;
  private readonly pending = new Map<JsonRpcId, {
    resolve: (value: unknown) => void;
    reject: (error: WorkerRuntimeError) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly maximumLineBytes: number;
  private readonly maximumStdoutBytes: number;
  private readonly requestTimeoutMs: number;

  constructor(private readonly options: {
    endpoint: string;
    onNotification?: (message: JsonRpcNotification) => void;
    onClose?: (error?: WorkerRuntimeError) => void;
    requestTimeoutMs?: number;
    maximumLineBytes?: number;
    maximumStdoutBytes?: number;
  }) {
    this.maximumLineBytes = bound(options.maximumLineBytes, DEFAULT_MAXIMUM_LINE_BYTES);
    this.maximumStdoutBytes = bound(options.maximumStdoutBytes, DEFAULT_MAXIMUM_STDOUT_BYTES);
    this.requestTimeoutMs = bound(options.requestTimeoutMs, 10000);
  }

  async connect(): Promise<void> {
    if (this.started || this.closed) throw new WorkerRuntimeError("CODEX_OBSERVATION_TRANSPORT_CLOSED");
    this.started = true;
    const timer = setTimeout(() => this.fail(new WorkerRuntimeError("HARNESS_HANDSHAKE_TIMEOUT")), 5000);
    try {
      const path = await this.guardedPath();
      if (this.closed) throw new WorkerRuntimeError("CODEX_OBSERVATION_TRANSPORT_CLOSED");
      await new Promise<void>((resolve, reject) => {
        this.connectReject = reject;
        void Bun.connect({
          unix: path,
          socket: {
            open: socket => {
              if (this.closed) { socket.terminate(); return; }
              this.socket = socket;
              this.connectReject = undefined;
              resolve();
            },
            data: (_socket, bytes) => {
              if (this.closed) return;
              try { this.receive(bytes); } catch (error) { this.fail(typed(error)); }
            },
            drain: () => { try { this.flush(); } catch (error) { this.fail(typed(error)); } },
            close: () => { if (!this.closed) this.fail(new WorkerRuntimeError("HARNESS_UNEXPECTED_EXIT")); },
            error: () => this.fail(new WorkerRuntimeError("CODEX_OBSERVATION_SOCKET_ERROR")),
            connectError: () => this.fail(new WorkerRuntimeError("CODEX_OBSERVATION_SOCKET_UNAVAILABLE")),
          },
        }).catch(() => this.fail(new WorkerRuntimeError("CODEX_OBSERVATION_SOCKET_UNAVAILABLE")));
      });
    } catch (error) {
      const failure = typed(error);
      this.fail(failure);
      throw failure;
    } finally { clearTimeout(timer); }
  }

  request(method: string, params: unknown, timeoutMs = this.requestTimeoutMs): Promise<unknown> {
    if (this.closed || !this.socket) return Promise.reject(new WorkerRuntimeError("CODEX_OBSERVATION_TRANSPORT_CLOSED"));
    if (this.pending.size >= 64) {
      const error = new WorkerRuntimeError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
      this.fail(error);
      return Promise.reject(error);
    }
    const id = ++this.nextRequest;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new WorkerRuntimeError(
        method === "initialize" ? "HARNESS_HANDSHAKE_TIMEOUT" : "HARNESS_REQUEST_TIMEOUT",
      )), bound(timeoutMs, this.requestTimeoutMs));
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); } catch (error) { this.fail(typed(error)); }
    });
  }

  notify(method: string): void { this.send({ method }); }

  close(error?: WorkerRuntimeError): void {
    if (this.closed) return;
    this.closed = true;
    const reason = error ?? new WorkerRuntimeError("CODEX_OBSERVATION_TRANSPORT_CLOSED");
    this.connectReject?.(reason);
    this.connectReject = undefined;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(reason); }
    this.pending.clear();
    this.incoming = Buffer.alloc(0);
    this.outgoing = Buffer.alloc(0);
    this.socket?.terminate();
    this.socket = undefined;
    this.options.onClose?.(error);
  }

  private fail(error: WorkerRuntimeError): void { this.close(error); }

  private async guardedPath(): Promise<string> {
    try {
      if (!this.options.endpoint.startsWith("unix://")) throw new Error();
      const path = this.options.endpoint.slice(7);
      if (!isAbsolute(path) || path.includes("\0")) throw new Error();
      // Bun 1.3.14 macOS realpath(socket) returns EOPNOTSUPP. Canonicalize
      // its parent and require a non-symlink leaf: the identical realpath guard.
      if (join(await realpath(dirname(path)), basename(path)) !== path) throw new Error();
      const [socket, parent] = await Promise.all([lstat(path), stat(dirname(path))]);
      if (!socket.isSocket() || socket.uid !== process.geteuid?.() || !parent.isDirectory() || (parent.mode & 0o022) !== 0) throw new Error();
      return path;
    } catch { throw new WorkerRuntimeError("CODEX_OBSERVATION_SOCKET_UNSAFE"); }
  }

  private send(value: unknown): void {
    if (this.closed || !this.socket) throw new WorkerRuntimeError("CODEX_OBSERVATION_TRANSPORT_CLOSED");
    const bytes = Buffer.from(jsonRpcLine(value));
    if (this.outgoing.length + bytes.length > this.maximumStdoutBytes) throw new WorkerRuntimeError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
    this.outgoing = Buffer.concat([this.outgoing, bytes]);
    this.flush();
  }

  private flush(): void {
    if (this.closed || !this.socket || this.outgoing.length === 0) return;
    const written = this.socket.write(this.outgoing);
    if (written < 0) throw new WorkerRuntimeError("CODEX_OBSERVATION_SOCKET_ERROR");
    this.outgoing = Buffer.from(this.outgoing.subarray(written));
  }

  private receive(bytes: Buffer): void {
    this.receivedBytes += bytes.length;
    if (this.receivedBytes > this.maximumStdoutBytes) throw new WorkerRuntimeError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
    this.incoming = Buffer.concat([this.incoming, bytes]);
    while (!this.closed) {
      const end = this.incoming.indexOf(10);
      if ((end < 0 ? this.incoming.length : end) > this.maximumLineBytes) throw new WorkerRuntimeError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
      if (end < 0) return;
      const line = new TextDecoder("utf-8", { fatal: true }).decode(this.incoming.subarray(0, end));
      this.incoming = Buffer.from(this.incoming.subarray(end + 1));
      const message = parseAppServerMessage(line, this.maximumLineBytes);
      if (message.kind === "server-request") {
        this.send({ id: message.id, error: { code: -32601, message: "Observation-only client declines server requests" } });
      } else if (message.kind === "notification") {
        this.options.onNotification?.(message);
      } else {
        const pending = this.pending.get(message.id);
        if (!pending) throw new WorkerRuntimeError("HARNESS_PROTOCOL_MALFORMED");
        if (Object.hasOwn(message, "error")) throw new WorkerRuntimeError("HARNESS_REQUEST_FAILED");
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        pending.resolve(message.result);
      }
    }
  }
}

function bound(value: number | undefined, maximum: number): number {
  if (value === undefined) return maximum;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw new WorkerRuntimeError("CODEX_OBSERVATION_INVALID_BOUND");
  return value;
}

function typed(error: unknown): WorkerRuntimeError {
  if (error instanceof WorkerRuntimeError) return error;
  return new WorkerRuntimeError(error instanceof CodexAppServerProtocolError ? error.code : "HARNESS_PROTOCOL_MALFORMED");
}
