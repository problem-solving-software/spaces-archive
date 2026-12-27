const textEncoder = new TextEncoder();

export type JsonRpcId = string | number;

export interface JsonRpcResponse {
  readonly kind: "response";
  readonly id: JsonRpcId;
  readonly result?: unknown;
  readonly error?: unknown;
}

export interface JsonRpcNotification {
  readonly kind: "notification";
  readonly method: string;
  readonly params?: unknown;
  readonly emittedAtMs?: number;
}

export interface JsonRpcServerRequest {
  readonly kind: "server-request";
  readonly id: JsonRpcId;
  readonly method: string;
  readonly params?: unknown;
}

export type AppServerMessage =
  | JsonRpcResponse
  | JsonRpcNotification
  | JsonRpcServerRequest;

export class CodexAppServerProtocolError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "CodexAppServerProtocolError";
  }
}

export function parseAppServerMessage(line: string, maximumLineBytes: number): AppServerMessage {
  if (
    !Number.isSafeInteger(maximumLineBytes) ||
    maximumLineBytes < 1 ||
    textEncoder.encode(line).byteLength > maximumLineBytes
  ) {
    throw new CodexAppServerProtocolError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
  }
  let value: unknown;
  try {
    value = JSON.parse(line);
    rejectDuplicateObjectKeys(line);
  } catch (error) {
    if (error instanceof CodexAppServerProtocolError) throw error;
    throw new CodexAppServerProtocolError("HARNESS_PROTOCOL_MALFORMED");
  }
  if (!isRecord(value) || Array.isArray(value)) {
    throw new CodexAppServerProtocolError("HARNESS_PROTOCOL_MALFORMED");
  }
  const id = value.id;
  const method = value.method;
  const hasId = Object.hasOwn(value, "id");
  const hasResult = Object.hasOwn(value, "result");
  const hasError = Object.hasOwn(value, "error");
  const hasEmittedAtMs = Object.hasOwn(value, "emittedAtMs");
  if (hasId && !validId(id)) {
    throw new CodexAppServerProtocolError("HARNESS_PROTOCOL_MALFORMED");
  }
  const messageId = hasId ? id as JsonRpcId : undefined;
  if (typeof method === "string") {
    if (method.length === 0 || hasResult || hasError) {
      throw new CodexAppServerProtocolError("HARNESS_PROTOCOL_MALFORMED");
    }
    if (
      hasEmittedAtMs &&
      (hasId || !Number.isSafeInteger(value.emittedAtMs))
    ) {
      throw new CodexAppServerProtocolError("HARNESS_PROTOCOL_MALFORMED");
    }
    requireOnlyKeys(
      value,
      hasId ? ["id", "method", "params"] : ["method", "params", "emittedAtMs"],
    );
    return hasId
      ? {
        kind: "server-request",
        id: messageId!,
        method,
        ...(Object.hasOwn(value, "params") ? { params: value.params } : {}),
      }
      : {
        kind: "notification",
        method,
        ...(Object.hasOwn(value, "params") ? { params: value.params } : {}),
        ...(hasEmittedAtMs ? { emittedAtMs: value.emittedAtMs as number } : {}),
      };
  }
  if (!hasId || hasResult === hasError || Object.hasOwn(value, "params")) {
    throw new CodexAppServerProtocolError("HARNESS_PROTOCOL_MALFORMED");
  }
  requireOnlyKeys(value, hasResult ? ["id", "result"] : ["id", "error"]);
  return {
    kind: "response",
    id: messageId!,
    ...(hasResult ? { result: value.result } : { error: value.error }),
  };
}

export function jsonRpcLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function validId(value: unknown): value is JsonRpcId {
  return (typeof value === "string" && value.length > 0) ||
    (typeof value === "number" && Number.isSafeInteger(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function requireOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedKeys = new Set(allowed);
  if (Object.keys(value).some((key) => !allowedKeys.has(key))) {
    throw new CodexAppServerProtocolError("HARNESS_PROTOCOL_MALFORMED");
  }
}

// JSON.parse keeps the last duplicate object key. App-server input is hostile, so
// scan the already-valid JSON source and reject duplicates at every object depth.
function rejectDuplicateObjectKeys(json: string): void {
  const stack: Array<Set<string> | undefined> = [];
  let expectKey = false;
  let index = 0;
  while (index < json.length) {
    const character = json[index];
    if (character === "{") {
      stack.push(new Set());
      expectKey = true;
      index += 1;
    } else if (character === "[") {
      stack.push(undefined);
      expectKey = false;
      index += 1;
    } else if (character === "}" || character === "]") {
      stack.pop();
      expectKey = false;
      index += 1;
    } else if (character === ",") {
      expectKey = stack.at(-1) !== undefined;
      index += 1;
    } else if (character === ":") {
      expectKey = false;
      index += 1;
    } else if (character === '"') {
      const open = index;
      index += 1;
      let escaped = false;
      while (index < json.length) {
        if (json[index] === "\\") {
          escaped = true;
          index += 2;
        } else if (json[index] === '"') {
          break;
        } else {
          index += 1;
        }
      }
      const close = index;
      index += 1;
      const keys = stack.at(-1);
      if (expectKey && keys !== undefined) {
        const name = escaped
          ? JSON.parse(json.slice(open, close + 1)) as string
          : json.slice(open + 1, close);
        if (keys.has(name)) {
          throw new CodexAppServerProtocolError("HARNESS_PROTOCOL_DUPLICATE_KEY");
        }
        keys.add(name);
      }
      expectKey = false;
    } else {
      index += 1;
    }
  }
}
