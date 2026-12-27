import type { EnrollmentTransport } from "./codex-enrollment-session.ts";
import type { VerifiedCodexChild } from "./verified-codex-spawn.ts";

export class CodexEnrollmentTransportError extends Error {
  constructor(readonly code: string) { super(code); this.name = "CodexEnrollmentTransportError"; }
}

type Listener = (event: { readonly method: string; readonly params: unknown }) => void;

/** Closed newline-delimited JSON-RPC adapter over the six-export verified child. */
export function createCodexEnrollmentTransport(
  child: VerifiedCodexChild,
  maximumLineBytes = 1024 * 1024,
): EnrollmentTransport {
  let nextRequest = 1;
  let stopped = false;
  const listeners = new Set<Listener>();
  const eofListeners = new Set<() => void>();
  const pending = new Map<number, {
    resolve(value: unknown): void;
    reject(error: unknown): void;
  }>();

  void readOutput(child.stdout, maximumLineBytes, (value) => {
    const message = record(value);
    if (message.jsonrpc !== "2.0") malformed();
    if (typeof message.method === "string" && !("id" in message)) {
      if (!("params" in message)) malformed();
      for (const listener of listeners) listener({ method: message.method, params: message.params });
      return;
    }
    if (!Number.isSafeInteger(message.id) || typeof message.id !== "number") malformed();
    const waiter = pending.get(message.id);
    if (waiter === undefined) malformed();
    pending.delete(message.id);
    if ("error" in message) {
      waiter.reject(new CodexEnrollmentTransportError("ENROLLMENT_PROVIDER_ERROR"));
    } else if ("result" in message) {
      waiter.resolve(message.result);
    } else malformed();
  }).then(() => finishEof(), () => finishProtocolFailure());

  function finishEof(): void {
    if (stopped) return;
    stopped = true;
    const error = new CodexEnrollmentTransportError("ENROLLMENT_EOF");
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
    for (const listener of eofListeners) listener();
  }

  function finishProtocolFailure(): void {
    if (stopped) return;
    stopped = true;
    const error = new CodexEnrollmentTransportError("ENROLLMENT_PROTOCOL_MALFORMED");
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
    for (const listener of listeners) {
      listener({ method: "spaces/internal/protocol-failure", params: null });
    }
  }

  return {
    request(method, params) {
      if (stopped || typeof method !== "string" || method.length === 0) {
        return Promise.reject(new CodexEnrollmentTransportError("ENROLLMENT_TRANSPORT_CLOSED"));
      }
      const id = nextRequest++;
      const result = new Promise<unknown>((resolve, reject) => pending.set(id, { resolve, reject }));
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      child.stdin.flush();
      return result;
    },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    onEof(listener) { eofListeners.add(listener); return () => eofListeners.delete(listener); },
    async shutdown(deadlineMs) {
      if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1) return { reaped: false };
      stopped = true;
      child.terminate();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const reaped = await Promise.race([
          child.dispose().then(() => true),
          new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), deadlineMs); }),
        ]);
        return { reaped };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}

async function readOutput(
  stream: ReadableStream<Uint8Array>, maximumLineBytes: number,
  receive: (value: unknown) => void,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffered = "";
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      buffered += decoder.decode(next.value, { stream: true });
      if (new TextEncoder().encode(buffered).byteLength > maximumLineBytes) malformed();
      let newline: number;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (line.length === 0) malformed();
        receive(JSON.parse(line));
      }
    }
    buffered += decoder.decode();
    if (buffered.length !== 0) malformed();
  } finally { reader.releaseLock(); }
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) malformed();
  return value as Record<string, unknown>;
}

function malformed(): never {
  throw new CodexEnrollmentTransportError("ENROLLMENT_PROTOCOL_MALFORMED");
}
