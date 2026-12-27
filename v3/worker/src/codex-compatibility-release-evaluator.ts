import { createHash } from "node:crypto";
import type { DiagnosticBodies } from "./codex-compatibility-artifact.ts";
import {
  canonicalJson,
  parseStrictJsonBytes,
  validateJsonComplexity,
} from "./codex-schema-canonicalization.ts";
import {
  extractCodexSchemaClosure,
  type CodexSchemaClosure,
  type CodexSchemaSources,
} from "./codex-schema-closure.ts";

const encoder = new TextEncoder();
const BODY_MAX_BYTES = 16 * 1024 * 1024;
const BODY_AGGREGATE_MAX_BYTES = 96 * 1024 * 1024;
const DECLARATION_MAX_BYTES = 16 * 1024;
const BASELINE_MAX_BYTES = 1024 * 1024;
const HASH = /^[0-9a-f]{64}$/;

export const RELEASE_COMPATIBILITY_BINDINGS = Object.freeze({
  algorithmRef: "spaces.codex-consumed-closure-byte-equality/v1",
  algorithmVersion: 1,
  baselineSourceCommit: "e174a86b09e255a225d788acf3f8599bb4ca7ac8",
  baselineSourcePath: "worker/fixtures/codex-schema-closure-alpha15.json",
  baselineSourceSha256: "8d699f7b50ae422f6b6b30e06fbf7d56221e72b1ade1ad08b54c3f03dee5b4da",
  baselineRelease: "alpha.15",
  baselineAggregateSha256: "e78623d9bfb581ac453c8e3d531bcd9fad9437acc8e4abba48cf9efb06d2494a",
  baselineV2Sha256: "ad229a099acee95735460ba474ca672aa1025135604fa6f7c80a69ba3e30e9ba",
  baselineRootCount: 15,
  baselineDefinitionCount: 140,
  baselineDefinitionsSha256: "7adc7d29821e81b2094025f607362c2aeac1cb731b673be4cab01b898736ab9e",
  classificationFormatRef: "spaces.codex-compatibility-classification.v1",
  declarationFormatRef: "spaces.codex-compatibility-evaluator-declaration.v1",
  evaluatorSourcePath: "worker/src/codex-compatibility-release-evaluator.ts",
  evaluatorVersion: "1.0.0",
  serializerRef: "spaces.codex-canonical-json/v1",
  serializerSourcePath: "worker/src/codex-schema-canonicalization.ts",
} as const);

export type CompatibilityOutcome = "positive" | "negative";

export interface CompatibilityDelta {
  readonly outcome: CompatibilityOutcome;
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
}

export interface CompatibilityEvaluationDetails {
  readonly delta: CompatibilityDelta;
  readonly observedDefinitionsSha256: string;
}

export interface ReleaseEvaluationInput {
  readonly baselineSourceBytes: Uint8Array;
  readonly declarationBytes: Uint8Array;
  readonly declarationSha256: string;
  readonly evaluatorSourceBytes: Uint8Array;
  readonly observedBodies: DiagnosticBodies;
  readonly serializerSourceBytes: Uint8Array;
}

export interface CompatibilityEvaluatorDeclaration {
  readonly algorithm_ref: typeof RELEASE_COMPATIBILITY_BINDINGS.algorithmRef;
  readonly algorithm_version: 1;
  readonly baseline_source_commit: typeof RELEASE_COMPATIBILITY_BINDINGS.baselineSourceCommit;
  readonly baseline_source_path: typeof RELEASE_COMPATIBILITY_BINDINGS.baselineSourcePath;
  readonly baseline_source_sha256: string;
  readonly classification_format_ref: typeof RELEASE_COMPATIBILITY_BINDINGS.classificationFormatRef;
  readonly evaluator_source_path: typeof RELEASE_COMPATIBILITY_BINDINGS.evaluatorSourcePath;
  readonly evaluator_source_sha256: string;
  readonly evaluator_version: typeof RELEASE_COMPATIBILITY_BINDINGS.evaluatorVersion;
  readonly format_ref: typeof RELEASE_COMPATIBILITY_BINDINGS.declarationFormatRef;
  readonly serializer_ref: typeof RELEASE_COMPATIBILITY_BINDINGS.serializerRef;
  readonly serializer_source_path: typeof RELEASE_COMPATIBILITY_BINDINGS.serializerSourcePath;
  readonly serializer_source_sha256: string;
}

export class ReleaseCompatibilityEvaluationError extends Error {
  constructor(readonly code: string, options?: ErrorOptions) {
    super(code, options);
    this.name = "ReleaseCompatibilityEvaluationError";
  }
}

/** Effect-free comparison of one canonical observation against the reviewed baseline. */
export function evaluateReleaseCompatibility(
  input: Readonly<ReleaseEvaluationInput>,
): CompatibilityDelta {
  return evaluateReleaseCompatibilityWithDigest(input).delta;
}

/** The same closed evaluation with the observed digest needed by classification output. */
export function evaluateReleaseCompatibilityWithDigest(
  input: Readonly<ReleaseEvaluationInput>,
): CompatibilityEvaluationDetails {
  requireExactRecord(input, [
    "baselineSourceBytes", "declarationBytes", "declarationSha256",
    "evaluatorSourceBytes", "observedBodies", "serializerSourceBytes",
  ], "EVALUATION_INPUT_KEYS_INVALID");
  const declaration = validateEvaluatorDeclaration(
    input.declarationBytes,
    input.declarationSha256,
  );
  requireDigest(input.evaluatorSourceBytes, declaration.evaluator_source_sha256,
    "EVALUATOR_SOURCE_DIGEST_MISMATCH");
  requireDigest(input.serializerSourceBytes, declaration.serializer_source_sha256,
    "SERIALIZER_SOURCE_DIGEST_MISMATCH");
  requireDigest(input.baselineSourceBytes, declaration.baseline_source_sha256,
    "BASELINE_SOURCE_DIGEST_MISMATCH");

  const baseline = parseBaseline(input.baselineSourceBytes);
  const observed = extractObservedClosure(input.observedBodies, baseline.release);
  if (canonicalJson(observed.roots) !== canonicalJson(baseline.roots)) {
    fail("OBSERVED_ROOTS_MISMATCH");
  }

  const baselineKeys = new Set(Object.keys(baseline.definitions));
  const observedKeys = new Set(Object.keys(observed.definitions));
  const added = [...observedKeys].filter((key) => !baselineKeys.has(key)).sort();
  const removed = [...baselineKeys].filter((key) => !observedKeys.has(key)).sort();
  const changed = [...baselineKeys]
    .filter((key) => observedKeys.has(key) &&
      canonicalJson(baseline.definitions[key]) !== canonicalJson(observed.definitions[key]))
    .sort();
  const observedDefinitionsSha256 = sha256(encoder.encode(canonicalJson(observed.definitions)));
  const definitionsEqual = observedDefinitionsSha256 ===
    RELEASE_COMPATIBILITY_BINDINGS.baselineDefinitionsSha256;
  const positive = added.length === 0 && removed.length === 0 && changed.length === 0 &&
    definitionsEqual;
  if (!positive && added.length === 0 && removed.length === 0 && changed.length === 0) {
    fail("OBSERVED_DEFINITIONS_DIGEST_MISMATCH");
  }
  const delta = Object.freeze({
    outcome: positive ? "positive" : "negative",
    added: Object.freeze(added),
    removed: Object.freeze(removed),
    changed: Object.freeze(changed),
  });
  return Object.freeze({ delta, observedDefinitionsSha256 });
}

export function validateEvaluatorDeclaration(
  bytes: Uint8Array,
  expectedSha256?: string,
): CompatibilityEvaluatorDeclaration {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1 ||
      bytes.byteLength > DECLARATION_MAX_BYTES) fail("DECLARATION_LIMIT_EXCEEDED");
  if (expectedSha256 !== undefined) {
    requireHash(expectedSha256, "DECLARATION_DIGEST_INVALID");
    requireDigest(bytes, expectedSha256, "DECLARATION_DIGEST_MISMATCH");
  }
  const value = parseCanonicalObject(bytes, "DECLARATION");
  if (Object.hasOwn(value, "evaluator_source_commit") ||
      Object.hasOwn(value, "serializer_source_commit")) {
    fail("DECLARATION_FORBIDDEN_COMMIT_KEY");
  }
  requireExactRecord(value, [
    "algorithm_ref", "algorithm_version", "baseline_source_commit",
    "baseline_source_path", "baseline_source_sha256", "classification_format_ref",
    "evaluator_source_path", "evaluator_source_sha256", "evaluator_version",
    "format_ref", "serializer_ref", "serializer_source_path",
    "serializer_source_sha256",
  ], "DECLARATION_KEYS_INVALID");
  const fixed = RELEASE_COMPATIBILITY_BINDINGS;
  if (value.algorithm_ref !== fixed.algorithmRef || value.algorithm_version !== 1 ||
      value.baseline_source_commit !== fixed.baselineSourceCommit ||
      value.baseline_source_path !== fixed.baselineSourcePath ||
      value.baseline_source_sha256 !== fixed.baselineSourceSha256 ||
      value.classification_format_ref !== fixed.classificationFormatRef ||
      value.evaluator_source_path !== fixed.evaluatorSourcePath ||
      value.evaluator_version !== fixed.evaluatorVersion ||
      value.format_ref !== fixed.declarationFormatRef ||
      value.serializer_ref !== fixed.serializerRef ||
      value.serializer_source_path !== fixed.serializerSourcePath ||
      !isHash(value.evaluator_source_sha256) || !isHash(value.serializer_source_sha256)) {
    fail("DECLARATION_BINDING_INVALID");
  }
  return value as unknown as CompatibilityEvaluatorDeclaration;
}

function parseBaseline(bytes: Uint8Array): CodexSchemaClosure {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > BASELINE_MAX_BYTES) {
    fail("BASELINE_SOURCE_LIMIT_EXCEEDED");
  }
  if (sha256(bytes) !== RELEASE_COMPATIBILITY_BINDINGS.baselineSourceSha256) {
    fail("BASELINE_SOURCE_DIGEST_MISMATCH");
  }
  let value: unknown;
  try {
    value = parseStrictJsonBytes(bytes);
    validateJsonComplexity(value);
    requireSafeIntegers(value);
  } catch (error) {
    fail("BASELINE_SOURCE_INVALID", error);
  }
  if (!isRecord(value)) fail("BASELINE_SOURCE_INVALID");
  requireExactRecord(value, ["definitions", "release", "roots", "source"],
    "BASELINE_SOURCE_KEYS_INVALID");
  if (value.release !== RELEASE_COMPATIBILITY_BINDINGS.baselineRelease ||
      !Array.isArray(value.roots) || !value.roots.every((root) => typeof root === "string") ||
      !isRecord(value.definitions) || !isRecord(value.source)) fail("BASELINE_SOURCE_INVALID");
  requireExactRecord(value.source, ["aggregateSha256", "v2Sha256"],
    "BASELINE_SOURCE_KEYS_INVALID");
  if (value.source.aggregateSha256 !== RELEASE_COMPATIBILITY_BINDINGS.baselineAggregateSha256 ||
      value.source.v2Sha256 !== RELEASE_COMPATIBILITY_BINDINGS.baselineV2Sha256 ||
      value.roots.length !== RELEASE_COMPATIBILITY_BINDINGS.baselineRootCount ||
      Object.keys(value.definitions).length !== RELEASE_COMPATIBILITY_BINDINGS.baselineDefinitionCount ||
      !sortedUniqueStrings(value.roots) ||
      sha256(encoder.encode(canonicalJson(value.definitions))) !==
        RELEASE_COMPATIBILITY_BINDINGS.baselineDefinitionsSha256) {
    fail("BASELINE_SOURCE_BINDING_INVALID");
  }
  return value as unknown as CodexSchemaClosure;
}

function extractObservedClosure(
  bodies: DiagnosticBodies,
  release: string,
): CodexSchemaClosure {
  if (!Array.isArray(bodies) || bodies.length !== 6) fail("OBSERVATION_BODY_COUNT_INVALID");
  let aggregateBytes = 0;
  const values = bodies.map((body) => {
    if (!(body instanceof Uint8Array) || body.byteLength < 1 || body.byteLength > BODY_MAX_BYTES) {
      fail("OBSERVATION_BODY_LIMIT_EXCEEDED");
    }
    aggregateBytes += body.byteLength;
    if (!Number.isSafeInteger(aggregateBytes) || aggregateBytes > BODY_AGGREGATE_MAX_BYTES) {
      fail("OBSERVATION_AGGREGATE_LIMIT_EXCEEDED");
    }
    let value: unknown;
    try {
      value = parseStrictJsonBytes(body);
      validateJsonComplexity(value);
      requireSafeIntegers(value);
    } catch (error) {
      if (error instanceof ReleaseCompatibilityEvaluationError) throw error;
      if (error instanceof Error && "code" in error &&
          error.code === "HARNESS_OUTPUT_LIMIT_EXCEEDED") {
        fail("OBSERVATION_COMPLEXITY_INVALID", error);
      }
      fail("OBSERVATION_BODY_JSON_INVALID", error);
    }
    const canonical = encoder.encode(canonicalJson(value));
    if (!bytesEqual(canonical, body)) fail("OBSERVATION_BODY_NOT_CANONICAL");
    return value;
  });
  const sources: CodexSchemaSources = {
    v2: values[1], clientRequest: values[2], clientNotification: values[3],
    serverNotification: values[4], v1InitializeResponse: values[5],
  };
  try {
    return extractCodexSchemaClosure(release, sources, {
      aggregateSha256: sha256(bodies[0]),
      v2Sha256: sha256(bodies[1]),
    });
  } catch (error) {
    fail("OBSERVATION_CLOSURE_INVALID", error);
  }
}

function parseCanonicalObject(bytes: Uint8Array, prefix: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = parseStrictJsonBytes(bytes);
    validateJsonComplexity(value);
    requireSafeIntegers(value);
  } catch (error) {
    fail(`${prefix}_JSON_INVALID`, error);
  }
  if (!isRecord(value)) fail(`${prefix}_JSON_INVALID`);
  if (!bytesEqual(encoder.encode(canonicalJson(value)), bytes)) fail(`${prefix}_NOT_CANONICAL`);
  return value;
}

function requireSafeIntegers(value: unknown): void {
  const stack = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "number" && !Number.isSafeInteger(current)) fail("JSON_NUMBER_INVALID");
    if (Array.isArray(current)) stack.push(...current);
    else if (isRecord(current)) stack.push(...Object.values(current));
  }
}

function requireExactRecord(value: unknown, keys: readonly string[], code: string): void {
  if (!isRecord(value)) fail(code);
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    fail(code);
  }
}

function sortedUniqueStrings(value: readonly unknown[]): boolean {
  return value.every((entry, index) => typeof entry === "string" &&
    (index === 0 || (value[index - 1] as string) < entry));
}

function requireDigest(bytes: Uint8Array, expected: string, code: string): void {
  if (!(bytes instanceof Uint8Array) || sha256(bytes) !== expected) fail(code);
}
function requireHash(value: unknown, code: string): asserts value is string {
  if (!isHash(value)) fail(code);
}
function isHash(value: unknown): value is string {
  return typeof value === "string" && HASH.test(value);
}
function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function fail(code: string, cause?: unknown): never {
  throw new ReleaseCompatibilityEvaluationError(
    code,
    cause instanceof Error ? { cause } : undefined,
  );
}
