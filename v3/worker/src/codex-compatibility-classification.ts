import { createHash } from "node:crypto";
import {
  canonicalJson,
  parseStrictJsonBytes,
  validateJsonComplexity,
} from "./codex-schema-canonicalization.ts";
import {
  RELEASE_COMPATIBILITY_BINDINGS,
  validateEvaluatorDeclaration,
} from "./codex-compatibility-release-evaluator.ts";
import declarationText from "../fixtures/codex-compatibility-evaluator-declaration-v1.json" with { type: "text" };
// @ts-expect-error Bun's raw-text query is a runtime loader contract, not a TS module kind.
import evaluatorSourceText from "./codex-compatibility-release-evaluator.ts?raw" with { type: "text" };

const encoder = new TextEncoder();
const MAXIMUM_CLASSIFICATION_BYTES = 1024 * 1024;
const HASH = /^[0-9a-f]{64}$/;

export function deriveCompatibilityEvaluatorBindings(
  declarationBytes: Uint8Array,
  evaluatorSourceBytes: Uint8Array,
): { readonly declarationSha256: string; readonly evaluatorSourceSha256: string } {
  const declarationSha256 = sha256(declarationBytes);
  const declaration = validateEvaluatorDeclaration(declarationBytes, declarationSha256);
  const evaluatorSourceSha256 = sha256(evaluatorSourceBytes);
  if (evaluatorSourceSha256 !== declaration.evaluator_source_sha256) {
    throw new Error("CLASSIFICATION_EVALUATOR_SOURCE_DIGEST_MISMATCH");
  }
  return Object.freeze({ declarationSha256, evaluatorSourceSha256 });
}

const fixedEvaluatorBindings = deriveCompatibilityEvaluatorBindings(
  encoder.encode(declarationText as unknown as string),
  encoder.encode(evaluatorSourceText),
);
export const COMPATIBILITY_DECLARATION_SHA256 = fixedEvaluatorBindings.declarationSha256;
export const COMPATIBILITY_EVALUATOR_SHA256 = fixedEvaluatorBindings.evaluatorSourceSha256;
export const COMPATIBILITY_CANDIDATE_VERSION = "codex-cli 0.149.0";

export interface CompatibilityClassificationAlgorithm {
  readonly ref: string;
  readonly version: number;
  readonly source_path: string;
  readonly source_sha256: string;
  readonly declaration_sha256: string;
}

export interface CompatibilityClassificationBaseline {
  readonly pin: string;
  readonly release: string;
  readonly source_path: string;
  readonly source_commit: string;
  readonly source_sha256: string;
  readonly aggregate_schema_sha256: string;
  readonly v2_schema_sha256: string;
  readonly root_count: number;
  readonly definition_count: number;
  readonly definitions_sha256: string;
}

export interface CompatibilityClassificationEvaluator {
  readonly source_path: string;
  readonly version: string;
  readonly source_sha256: string;
}

export interface CompatibilityClassificationDelta {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
}

export interface CompatibilityClassificationObservation {
  readonly observation_ref: string;
  readonly candidate_version: string;
  readonly candidate_seal_sha256: string;
  readonly observed_definitions_sha256: string;
  readonly outcome: "positive" | "negative";
  readonly delta: CompatibilityClassificationDelta;
}

export interface CompatibilityClassificationRecord {
  readonly algorithm: CompatibilityClassificationAlgorithm;
  readonly artifact_sha256: string;
  readonly baseline: CompatibilityClassificationBaseline;
  readonly diagnostic_receipt_sha256: string;
  readonly evaluator: CompatibilityClassificationEvaluator;
  readonly format_ref: "spaces.codex-compatibility-classification.v1";
  readonly observations: readonly [
    CompatibilityClassificationObservation,
    CompatibilityClassificationObservation,
  ];
  readonly pair_outcome: "positive" | "negative";
  readonly preparation_receipt_sha256: string;
  readonly release_bindings_sha256: string;
}

/** Object input writes canonical bytes; byte input strictly validates already-canonical bytes. */
export type CompatibilityClassificationInput = CompatibilityClassificationRecord | Uint8Array;

export class CompatibilityClassificationError extends Error {
  constructor(readonly code: string, options?: ErrorOptions) {
    super(code, options);
    this.name = "CompatibilityClassificationError";
  }
}

export function classifyCompatibilityPair(
  input: Readonly<CompatibilityClassificationInput>,
): Uint8Array {
  let value: unknown = input;
  let originalBytes: Uint8Array | undefined;
  if (input instanceof Uint8Array) {
    if (input.byteLength < 1 || input.byteLength > MAXIMUM_CLASSIFICATION_BYTES) {
      fail("CLASSIFICATION_LIMIT_EXCEEDED");
    }
    originalBytes = input;
    try {
      value = parseStrictJsonBytes(input);
    } catch (error) {
      fail("CLASSIFICATION_JSON_INVALID", error);
    }
  }
  try {
    validateJsonComplexity(value);
  } catch (error) {
    fail("CLASSIFICATION_COMPLEXITY_INVALID", error);
  }
  requireSafeIntegers(value);
  validateClassification(value);
  const bytes = encoder.encode(canonicalJson(value));
  if (bytes.byteLength > MAXIMUM_CLASSIFICATION_BYTES) fail("CLASSIFICATION_LIMIT_EXCEEDED");
  if (originalBytes !== undefined && !bytesEqual(bytes, originalBytes)) {
    fail("CLASSIFICATION_NOT_CANONICAL");
  }
  return Uint8Array.from(bytes);
}

function validateClassification(value: unknown): asserts value is CompatibilityClassificationRecord {
  requireExactKeys(value, [
    "algorithm", "artifact_sha256", "baseline", "diagnostic_receipt_sha256",
    "evaluator", "format_ref", "observations", "pair_outcome",
    "preparation_receipt_sha256", "release_bindings_sha256",
  ], "CLASSIFICATION_KEYS_INVALID");
  const record = value as Record<string, unknown>;
  validateAlgorithm(record.algorithm);
  validateBaseline(record.baseline);
  validateEvaluator(record.evaluator, record.algorithm);
  requireHash(record.artifact_sha256);
  requireHash(record.diagnostic_receipt_sha256);
  requireHash(record.preparation_receipt_sha256);
  requireHash(record.release_bindings_sha256);
  if (record.format_ref !== RELEASE_COMPATIBILITY_BINDINGS.classificationFormatRef) {
    fail("CLASSIFICATION_FORMAT_INVALID");
  }
  if (record.pair_outcome !== "positive" && record.pair_outcome !== "negative") {
    fail("PAIR_OUTCOME_INVALID");
  }
  if (!Array.isArray(record.observations) || record.observations.length !== 2) {
    fail("OBSERVATION_COUNT_INVALID");
  }
  const observations = record.observations as unknown[];
  const first = validateObservation(observations[0], 1);
  const second = validateObservation(observations[1], 2);
  const nonce = first.observation_ref.slice(0, 64);
  if (second.observation_ref !== `${nonce}:2`) fail("OBSERVATION_REF_INVALID");
  if (first.candidate_version !== second.candidate_version ||
      first.candidate_seal_sha256 !== second.candidate_seal_sha256) {
    fail("CANDIDATE_TUPLE_MISMATCH");
  }
  if (first.outcome !== second.outcome || first.outcome !== record.pair_outcome) {
    fail("PAIR_OUTCOME_MISMATCH");
  }
  if (canonicalJson(first.delta) !== canonicalJson(second.delta)) fail("PAIR_DELTA_MISMATCH");
  const deltaEmpty = first.delta.added.length === 0 && first.delta.removed.length === 0 &&
    first.delta.changed.length === 0;
  if (record.pair_outcome === "positive") {
    if (!deltaEmpty) fail("POSITIVE_DELTA_INVALID");
    if (first.observed_definitions_sha256 !==
        RELEASE_COMPATIBILITY_BINDINGS.baselineDefinitionsSha256 ||
        second.observed_definitions_sha256 !==
        RELEASE_COMPATIBILITY_BINDINGS.baselineDefinitionsSha256) {
      fail("POSITIVE_DEFINITIONS_DIGEST_INVALID");
    }
  } else if (deltaEmpty) {
    fail("NEGATIVE_DELTA_INVALID");
  }
}

function validateAlgorithm(value: unknown): CompatibilityClassificationAlgorithm {
  requireExactKeys(value, [
    "ref", "version", "source_path", "source_sha256",
    "declaration_sha256",
  ], "ALGORITHM_KEYS_INVALID");
  const algorithm = value as unknown as CompatibilityClassificationAlgorithm;
  if (algorithm.ref !== RELEASE_COMPATIBILITY_BINDINGS.algorithmRef ||
      algorithm.version !== RELEASE_COMPATIBILITY_BINDINGS.algorithmVersion ||
      algorithm.source_path !== RELEASE_COMPATIBILITY_BINDINGS.evaluatorSourcePath ||
      algorithm.source_sha256 !== COMPATIBILITY_EVALUATOR_SHA256 ||
      algorithm.declaration_sha256 !== COMPATIBILITY_DECLARATION_SHA256) {
    fail("ALGORITHM_BINDING_INVALID");
  }
  return algorithm;
}

function validateBaseline(value: unknown): void {
  requireExactKeys(value, [
    "pin", "release", "source_path", "source_commit", "source_sha256",
    "aggregate_schema_sha256", "v2_schema_sha256", "root_count",
    "definition_count", "definitions_sha256",
  ], "BASELINE_KEYS_INVALID");
  const baseline = value as unknown as CompatibilityClassificationBaseline;
  const fixed = RELEASE_COMPATIBILITY_BINDINGS;
  if (baseline.pin !== "codex-cli 0.148.0-alpha.15" ||
      baseline.release !== fixed.baselineRelease ||
      baseline.source_path !== fixed.baselineSourcePath ||
      baseline.source_commit !== fixed.baselineSourceCommit ||
      baseline.source_sha256 !== fixed.baselineSourceSha256 ||
      baseline.aggregate_schema_sha256 !== fixed.baselineAggregateSha256 ||
      baseline.v2_schema_sha256 !== fixed.baselineV2Sha256 ||
      baseline.root_count !== fixed.baselineRootCount ||
      baseline.definition_count !== fixed.baselineDefinitionCount ||
      baseline.definitions_sha256 !== fixed.baselineDefinitionsSha256) {
    fail("BASELINE_BINDING_INVALID");
  }
}

function validateEvaluator(
  value: unknown,
  algorithmValue: unknown,
): void {
  requireExactKeys(value, ["source_path", "version", "source_sha256"],
    "EVALUATOR_KEYS_INVALID");
  const evaluator = value as unknown as CompatibilityClassificationEvaluator;
  const algorithm = algorithmValue as CompatibilityClassificationAlgorithm;
  if (evaluator.source_path !== RELEASE_COMPATIBILITY_BINDINGS.evaluatorSourcePath ||
      evaluator.version !== RELEASE_COMPATIBILITY_BINDINGS.evaluatorVersion ||
      evaluator.source_sha256 !== COMPATIBILITY_EVALUATOR_SHA256 ||
      evaluator.source_path !== algorithm.source_path ||
      evaluator.source_sha256 !== algorithm.source_sha256) fail("EVALUATOR_BINDING_INVALID");
}

function validateObservation(
  value: unknown,
  index: 1 | 2,
): CompatibilityClassificationObservation {
  requireExactKeys(value, [
    "observation_ref", "candidate_version", "candidate_seal_sha256",
    "observed_definitions_sha256", "outcome", "delta",
  ], "OBSERVATION_KEYS_INVALID");
  const observation = value as unknown as CompatibilityClassificationObservation;
  if (typeof observation.observation_ref !== "string" ||
      !new RegExp(`^[0-9a-f]{64}:${index}$`).test(observation.observation_ref)) {
    fail("OBSERVATION_REF_INVALID");
  }
  if (observation.candidate_version !== COMPATIBILITY_CANDIDATE_VERSION) {
    fail("CANDIDATE_VERSION_INVALID");
  }
  requireHash(observation.candidate_seal_sha256);
  requireHash(observation.observed_definitions_sha256);
  if (observation.outcome !== "positive" && observation.outcome !== "negative") {
    fail("OBSERVATION_OUTCOME_INVALID");
  }
  requireExactKeys(observation.delta, ["added", "removed", "changed"],
    "OBSERVATION_DELTA_KEYS_INVALID");
  for (const values of [
    observation.delta.added, observation.delta.removed, observation.delta.changed,
  ]) if (!sortedUniqueStrings(values)) fail("OBSERVATION_DELTA_INVALID");
  return observation;
}

function requireSafeIntegers(value: unknown): void {
  const stack = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "number" && !Number.isSafeInteger(current)) {
      fail("CLASSIFICATION_NUMBER_INVALID");
    }
    if (Array.isArray(current)) stack.push(...current);
    else if (isRecord(current)) stack.push(...Object.values(current));
  }
}

function sortedUniqueStrings(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((entry, index) => typeof entry === "string" &&
    (index === 0 || (value[index - 1] as string) < entry));
}
function requireHash(value: unknown): asserts value is string {
  if (typeof value !== "string" || !HASH.test(value)) fail("CLASSIFICATION_DIGEST_INVALID");
}
function requireExactKeys(value: unknown, keys: readonly string[], code: string): void {
  if (!isRecord(value)) fail(code);
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    fail(code);
  }
}
function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}
function sha256(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array)) throw new Error("CLASSIFICATION_BINDING_INPUT_INVALID");
  return createHash("sha256").update(bytes).digest("hex");
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function fail(code: string, cause?: unknown): never {
  throw new CompatibilityClassificationError(code, cause instanceof Error ? { cause } : undefined);
}
