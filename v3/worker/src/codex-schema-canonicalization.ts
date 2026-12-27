import { createHash } from "node:crypto";
import { parseAppServerMessage } from "./codex-app-server-protocol.ts";

const MAXIMUM_SCHEMA_DEPTH = 128;
const MAXIMUM_SCHEMA_NODES = 1_000_000;

export class CanonicalizationError extends Error {
  constructor(readonly code: string, options?: ErrorOptions) {
    super(code, options);
    this.name = "CanonicalizationError";
  }
}

export interface AnalyzedSchemaBody {
  readonly body: Uint8Array;
  readonly value: unknown;
  readonly digest: string;
}

let analysisCount = 0;

/** Test-only counter; it is not re-exported by the adapter barrel. */
export function resetAnalysisCountForTests(): void { analysisCount = 0; }
export function analysisCountForTests(): number { return analysisCount; }

export function parseStrictJson(text: string): unknown {
  try {
    const wrapped = `{"id":1,"result":${text}}`;
    const parsed = parseAppServerMessage(wrapped, new TextEncoder().encode(wrapped).byteLength + 1);
    if (parsed.kind !== "response") throw new Error("not a response");
    return parsed.result;
  } catch (error) {
    throw new CanonicalizationError("HARNESS_VERSION_UNSUPPORTED", { cause: error });
  }
}

export function parseStrictJsonBytes(bytes: Uint8Array): unknown {
  try {
    return parseStrictJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    if (error instanceof CanonicalizationError) throw error;
    throw new CanonicalizationError("HARNESS_VERSION_UNSUPPORTED", { cause: error });
  }
}

export function canonicalForeignSchemaSha256(bytes: Uint8Array): string {
  return analyzeSchemaBody(bytes).digest;
}

/** Parses, validates, canonicalizes, and digests one body exactly once. */
export function analyzeSchemaBody(bytes: Uint8Array): AnalyzedSchemaBody {
  analysisCount += 1;
  const value = parseStrictJsonBytes(bytes);
  validateJsonComplexity(value);
  return {
    body: Uint8Array.from(bytes),
    value,
    digest: createHash("sha256").update(new TextEncoder().encode(canonicalJson(value))).digest("hex"),
  };
}

export function analyzeSchemaBodies(
  bodies: readonly [Uint8Array, Uint8Array, Uint8Array, Uint8Array],
): readonly [AnalyzedSchemaBody, AnalyzedSchemaBody, AnalyzedSchemaBody, AnalyzedSchemaBody] {
  return [analyzeSchemaBody(bodies[0]), analyzeSchemaBody(bodies[1]),
    analyzeSchemaBody(bodies[2]), analyzeSchemaBody(bodies[3])];
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  throw new CanonicalizationError("HARNESS_VERSION_UNSUPPORTED");
}

export function validateJsonComplexity(root: unknown): void {
  const stack: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  let nodes = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (++nodes > MAXIMUM_SCHEMA_NODES || current.depth > MAXIMUM_SCHEMA_DEPTH) {
      throw new CanonicalizationError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
    }
    if (typeof current.value === "string") requireValidUnicode(current.value);
    if (Array.isArray(current.value)) {
      for (const value of current.value) stack.push({ value, depth: current.depth + 1 });
    } else if (isRecord(current.value)) {
      for (const [key, value] of Object.entries(current.value)) {
        requireValidUnicode(key); stack.push({ value, depth: current.depth + 1 });
      }
    } else if (current.value !== null && typeof current.value !== "boolean" &&
      typeof current.value !== "string" && !(typeof current.value === "number" && Number.isFinite(current.value))) {
      throw new CanonicalizationError("HARNESS_VERSION_UNSUPPORTED");
    }
  }
}

export function requireValidUnicode(value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) throw new CanonicalizationError("HARNESS_VERSION_UNSUPPORTED");
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new CanonicalizationError("HARNESS_VERSION_UNSUPPORTED");
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
