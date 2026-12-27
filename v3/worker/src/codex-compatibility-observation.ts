import {
  analyzeSchemaBodies,
  type AnalyzedSchemaBody,
} from "./codex-schema-canonicalization.ts";

const DEFAULT_MAXIMUM_SCHEMA_BYTES = 16 * 1024 * 1024;
const VERSION_STDOUT_LIMIT = 512;
const MAXIMUM_VERSION_BYTES = 256;
const STDERR_LIMIT = 64 * 1024;

export class CodexCompatibilityObservationError extends Error {
  constructor(readonly code: string, options?: ErrorOptions) {
    super(code, options);
    this.name = "CodexCompatibilityObservationError";
  }
}

export interface CodexCompatibilityTransportResult {
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly exitCode: number;
  readonly schema?: Uint8Array;
  readonly v2Schema?: Uint8Array;
  readonly clientRequests?: Uint8Array;
  readonly clientNotifications?: Uint8Array;
}

export interface CodexCompatibilityTransport {
  readonly runVersion: () => Promise<CodexCompatibilityTransportResult>;
  readonly generateSchemas: () => Promise<CodexCompatibilityTransportResult>;
}

export interface CodexCompatibilityObservation {
  readonly version: string;
  readonly bodies: readonly [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  readonly digests: readonly [string, string, string, string];
}

export type AnalyzedCodexCompatibilityObservation = CodexCompatibilityObservation & {
  readonly analyzed: readonly [AnalyzedSchemaBody, AnalyzedSchemaBody, AnalyzedSchemaBody, AnalyzedSchemaBody];
};
const analyzedObservations = new WeakMap<object, AnalyzedCodexCompatibilityObservation>();

/** Internal production handoff; not exported by the adapter barrel. */
export function analyzedObservationForProduction(
  observation: CodexCompatibilityObservation,
): AnalyzedCodexCompatibilityObservation {
  const analyzed = analyzedObservations.get(observation);
  if (analyzed === undefined) throw new Error("missing analyzed observation");
  return analyzed;
}

export interface CodexCompatibilityObservationOptions {
  readonly transport: CodexCompatibilityTransport;
  readonly maximumSchemaBytes?: number;
}

/** Observes the closed transport without comparing against the production pin. */
export async function observeCodexAppServerThroughTransport(
  options: CodexCompatibilityObservationOptions,
): Promise<CodexCompatibilityObservation> {
  const maximumSchemaBytes = options.maximumSchemaBytes ?? DEFAULT_MAXIMUM_SCHEMA_BYTES;
  if (!Number.isSafeInteger(maximumSchemaBytes) || maximumSchemaBytes < 1) {
    throw new CodexCompatibilityObservationError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
  }
  const versionResult = await options.transport.runVersion();
  requireResult(versionResult, ["stdout", "stderr", "exitCode"]);
  if (versionResult.exitCode !== 0) {
    throw new CodexCompatibilityObservationError("HARNESS_NOT_INSTALLED");
  }
  if (versionResult.stdout.byteLength > VERSION_STDOUT_LIMIT) {
    throw new CodexCompatibilityObservationError("HARNESS_VERSION_UNSUPPORTED");
  }
  let version: string;
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(versionResult.stdout);
    if (!decoded.endsWith("\n")) {
      throw new CodexCompatibilityObservationError("HARNESS_VERSION_UNSUPPORTED");
    }
    const withoutTerminalNewline = decoded.slice(0, -1);
    if (withoutTerminalNewline.includes("\n")) {
      throw new CodexCompatibilityObservationError("HARNESS_VERSION_UNSUPPORTED");
    }
    version = withoutTerminalNewline;
  } catch (error) {
    throw new CodexCompatibilityObservationError("HARNESS_VERSION_UNSUPPORTED", { cause: error });
  }
  if (
    version.length === 0 || version.length > MAXIMUM_VERSION_BYTES ||
    [...version].some((character) => {
      const code = character.charCodeAt(0);
      return code < 0x20 || code > 0x7e;
    })
  ) {
    throw new CodexCompatibilityObservationError("HARNESS_VERSION_UNSUPPORTED");
  }

  const schemaResult = await options.transport.generateSchemas();
  requireResult(schemaResult, [
    "stdout", "stderr", "exitCode", "schema", "v2Schema", "clientRequests",
    "clientNotifications",
  ]);
  if (schemaResult.exitCode !== 0) {
    throw new CodexCompatibilityObservationError("HARNESS_VERSION_UNSUPPORTED");
  }
  requireSchemaBody(schemaResult.schema, maximumSchemaBytes);
  requireSchemaBody(schemaResult.v2Schema, maximumSchemaBytes);
  requireSchemaBody(schemaResult.clientRequests, maximumSchemaBytes);
  requireSchemaBody(schemaResult.clientNotifications, maximumSchemaBytes);
  const bodies = [
    schemaResult.schema, schemaResult.v2Schema,
    schemaResult.clientRequests, schemaResult.clientNotifications,
  ] as const;
  const analyzed = translateCanonicalization(() => analyzeSchemaBodies(bodies));
  const copiedBodies: readonly [Uint8Array, Uint8Array, Uint8Array, Uint8Array] = [
    Uint8Array.from(analyzed[0].body), Uint8Array.from(analyzed[1].body),
    Uint8Array.from(analyzed[2].body), Uint8Array.from(analyzed[3].body),
  ];
  const digests: readonly [string, string, string, string] = [
    analyzed[0].digest, analyzed[1].digest, analyzed[2].digest, analyzed[3].digest,
  ];
  const result = Object.freeze({
    version,
    bodies: Object.freeze(copiedBodies),
    digests: Object.freeze(digests),
  });
  analyzedObservations.set(result, Object.freeze({ ...result, analyzed }));
  return result;
}

function translateCanonicalization<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof Error && "code" in error && typeof error.code === "string") {
      throw new CodexCompatibilityObservationError(error.code, { cause: error });
    }
    throw error;
  }
}

function requireSchemaBody(
  value: Uint8Array | undefined,
  maximumSchemaBytes: number,
): asserts value is Uint8Array {
  if (!(value instanceof Uint8Array) || value.byteLength === 0 || value.byteLength > maximumSchemaBytes) {
    throw new CodexCompatibilityObservationError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
  }
}

function requireResult(
  value: unknown,
  keys: readonly string[],
): asserts value is CodexCompatibilityTransportResult {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalidTransport();
  const record = value as Record<string, unknown>;
  const actual = Object.keys(record).sort();
  if (JSON.stringify(actual) !== JSON.stringify([...keys].sort())) invalidTransport();
  if (!(record.stdout instanceof Uint8Array) || !(record.stderr instanceof Uint8Array)) {
    invalidTransport();
  }
  if (!Number.isSafeInteger(record.exitCode) || (record.exitCode as number) < 0 || (record.exitCode as number) > 255) {
    invalidTransport();
  }
  if (record.stderr.byteLength > STDERR_LIMIT) {
    throw new CodexCompatibilityObservationError("HARNESS_OUTPUT_LIMIT_EXCEEDED");
  }
}

function invalidTransport(): never {
  throw new CodexCompatibilityObservationError("HARNESS_TRANSPORT_RESULT_INVALID");
}
