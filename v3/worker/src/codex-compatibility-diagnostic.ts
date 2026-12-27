import { createHash } from "node:crypto";
import { readSync, writeSync } from "node:fs";
import {
  DIAGNOSTIC_CONTAINER_MAX_BYTES,
  decodeCompatibilityArtifact,
  decodeCompatibilityReceipt,
  encodeCompatibilityObservationRecord,
  type DiagnosticBodies,
  type DiagnosticObservation,
} from "./codex-compatibility-artifact.ts";
import { canonicalJson } from "./codex-schema-canonicalization.ts";
import { readInstalledCodexSealFromEnvironment } from "./installed-codex-seal.ts";
import { runDiagnosticNativeCollection } from "./codex-compatibility-diagnostic-native.ts";
import {
  COMPATIBILITY_DECLARATION_SHA256,
  COMPATIBILITY_CANDIDATE_VERSION,
  COMPATIBILITY_EVALUATOR_SHA256,
  classifyCompatibilityPair,
  type CompatibilityClassificationRecord,
} from "./codex-compatibility-classification.ts";
import {
  RELEASE_COMPATIBILITY_BINDINGS,
  evaluateReleaseCompatibilityWithDigest,
  type CompatibilityEvaluationDetails,
  type ReleaseEvaluationInput,
} from "./codex-compatibility-release-evaluator.ts";
import baselineSourceText from "../fixtures/codex-schema-closure-alpha15.json" with { type: "text" };
import declarationText from "../fixtures/codex-compatibility-evaluator-declaration-v1.json" with { type: "text" };
// @ts-expect-error Bun's raw-text query is a runtime loader contract, not a TS module kind.
import evaluatorSourceText from "./codex-compatibility-release-evaluator.ts?raw" with { type: "text" };
// @ts-expect-error Bun's raw-text query is a runtime loader contract, not a TS module kind.
import serializerSourceText from "./codex-schema-canonicalization.ts?raw" with { type: "text" };

const encoder = new TextEncoder();
const HASH = /^[0-9a-f]{64}$/;

interface DiagnosticCollection {
  readonly reportA: unknown;
  readonly reportB: unknown;
  readonly observation: DiagnosticObservation;
  readonly settled: boolean;
}

/** One fresh report/child-settlement observation for the native broker's two-iteration frame. */
export async function codexCompatibilityObservationMain(): Promise<void> {
  const collection = await collectRuntimeDiagnosticObservation();
  validateCollection(collection);
  const bytes = encodeCompatibilityObservationRecord(collection.observation);
  await writeDiagnosticBytes(bytes);
}

export interface CompatibilityClassificationRuntimeInput {
  readonly artifactBytes: Uint8Array;
  readonly receiptBytes: Uint8Array;
  readonly releaseContextBytes: Uint8Array;
  readonly transactionNonceHex: string;
}

type RuntimeEvaluator = (
  input: Readonly<ReleaseEvaluationInput>,
) => CompatibilityEvaluationDetails;

/** Applies the bound evaluator independently to both retained observations. */
export function evaluateCompatibilityObservationPair(
  bodies: readonly [DiagnosticBodies, DiagnosticBodies],
  evaluate: RuntimeEvaluator = evaluateReleaseCompatibilityWithDigest,
): readonly [CompatibilityEvaluationDetails, CompatibilityEvaluationDetails] {
  const fixedInput = {
    baselineSourceBytes: encoder.encode(baselineSourceText as unknown as string),
    declarationBytes: encoder.encode(declarationText as unknown as string),
    declarationSha256: COMPATIBILITY_DECLARATION_SHA256,
    evaluatorSourceBytes: encoder.encode(evaluatorSourceText),
    serializerSourceBytes: encoder.encode(serializerSourceText),
  } as const;
  return [
    evaluate({ ...fixedInput, observedBodies: bodies[0] }),
    evaluate({ ...fixedInput, observedBodies: bodies[1] }),
  ];
}

/** Constructs classification only from the retained artifact, receipt, context, and nonce. */
export function buildCompatibilityClassification(
  input: Readonly<CompatibilityClassificationRuntimeInput>,
): Uint8Array {
  requireExactRuntimeKeys(input, [
    "artifactBytes", "receiptBytes", "releaseContextBytes", "transactionNonceHex",
  ]);
  if (!HASH.test(input.transactionNonceHex)) throw new Error("CLASSIFICATION_NONCE_INVALID");
  const context = decodeReleaseContext(input.releaseContextBytes);
  const artifact = decodeCompatibilityArtifact(input.artifactBytes);
  const receipt = decodeCompatibilityReceipt(input.receiptBytes);
  const artifactSha256 = sha256(input.artifactBytes);
  const first = artifact.observations[0];
  const second = artifact.observations[1];
  if (receipt.artifact_name !== "observations.spcd" ||
      receipt.artifact_sha256 !== artifactSha256 ||
      receipt.artifact_size_bytes !== input.artifactBytes.byteLength ||
      receipt.transaction_nonce_hex !== input.transactionNonceHex ||
      receipt.version !== COMPATIBILITY_CANDIDATE_VERSION ||
      first.manifest.version !== COMPATIBILITY_CANDIDATE_VERSION ||
      second.manifest.version !== COMPATIBILITY_CANDIDATE_VERSION ||
      receipt.candidate_seal_sha256 !== first.manifest.candidate_seal_sha256 ||
      receipt.candidate_seal_sha256 !== second.manifest.candidate_seal_sha256 ||
      receipt.observation_count !== 2 ||
      canonicalJson(receipt.bodies) !== canonicalJson(first.manifest.bodies.map((body, index) => ({
        name: body.name,
        canonical_sha256s: [
          body.canonical_sha256,
          second.manifest.bodies[index]!.canonical_sha256,
        ],
      })))) {
    throw new Error("CLASSIFICATION_ARTIFACT_RECEIPT_MISMATCH");
  }
  const evaluations = evaluateCompatibilityObservationPair([
    artifact.observations[0].bodies,
    artifact.observations[1].bodies,
  ]);
  const observations = evaluations.map((evaluation, index) => ({
    observation_ref: `${input.transactionNonceHex}:${index + 1}`,
    candidate_version: COMPATIBILITY_CANDIDATE_VERSION,
    candidate_seal_sha256: first.manifest.candidate_seal_sha256,
    observed_definitions_sha256: evaluation.observedDefinitionsSha256,
    outcome: evaluation.delta.outcome,
    delta: {
      added: evaluation.delta.added,
      removed: evaluation.delta.removed,
      changed: evaluation.delta.changed,
    },
  })) as unknown as CompatibilityClassificationRecord["observations"];
  const record: CompatibilityClassificationRecord = {
    algorithm: {
      ref: RELEASE_COMPATIBILITY_BINDINGS.algorithmRef,
      version: RELEASE_COMPATIBILITY_BINDINGS.algorithmVersion,
      source_path: RELEASE_COMPATIBILITY_BINDINGS.evaluatorSourcePath,
      source_sha256: COMPATIBILITY_EVALUATOR_SHA256,
      declaration_sha256: COMPATIBILITY_DECLARATION_SHA256,
    },
    artifact_sha256: artifactSha256,
    baseline: {
      pin: "codex-cli 0.148.0-alpha.15",
      release: RELEASE_COMPATIBILITY_BINDINGS.baselineRelease,
      source_path: RELEASE_COMPATIBILITY_BINDINGS.baselineSourcePath,
      source_commit: RELEASE_COMPATIBILITY_BINDINGS.baselineSourceCommit,
      source_sha256: RELEASE_COMPATIBILITY_BINDINGS.baselineSourceSha256,
      aggregate_schema_sha256: RELEASE_COMPATIBILITY_BINDINGS.baselineAggregateSha256,
      v2_schema_sha256: RELEASE_COMPATIBILITY_BINDINGS.baselineV2Sha256,
      root_count: RELEASE_COMPATIBILITY_BINDINGS.baselineRootCount,
      definition_count: RELEASE_COMPATIBILITY_BINDINGS.baselineDefinitionCount,
      definitions_sha256: RELEASE_COMPATIBILITY_BINDINGS.baselineDefinitionsSha256,
    },
    diagnostic_receipt_sha256: sha256(input.receiptBytes),
    evaluator: {
      source_path: RELEASE_COMPATIBILITY_BINDINGS.evaluatorSourcePath,
      version: RELEASE_COMPATIBILITY_BINDINGS.evaluatorVersion,
      source_sha256: COMPATIBILITY_EVALUATOR_SHA256,
    },
    format_ref: RELEASE_COMPATIBILITY_BINDINGS.classificationFormatRef,
    observations,
    pair_outcome: observations[0].outcome,
    preparation_receipt_sha256: context.preparationReceiptSha256,
    release_bindings_sha256: context.releaseBindingsSha256,
  };
  return classifyCompatibilityPair(record);
}

/** Fixed non-provider phase: consumes custody descriptors and writes classification.json. */
export async function codexCompatibilityClassificationMain(): Promise<void> {
  validateClassificationEnvironment(process.env);
  const nonce = process.env.SPACES_CODEX_TRANSACTION_NONCE_HEX;
  if (nonce === undefined || !/^[0-9a-f]{64}$/.test(nonce)) {
    throw new Error("CLASSIFICATION_NONCE_INVALID");
  }
  const artifactBytes = readBoundedDescriptor(
    requiredDescriptor("SPACES_CODEX_ARTIFACT_FD"),
    DIAGNOSTIC_CONTAINER_MAX_BYTES,
  );
  const receiptBytes = readBoundedDescriptor(
    requiredDescriptor("SPACES_CODEX_RECEIPT_FD"),
    1024 * 1024,
  );
  const releaseContextBytes = readBoundedDescriptor(
    requiredDescriptor("SPACES_CODEX_RELEASE_CONTEXT_FD"),
    70,
  );
  const classification = buildCompatibilityClassification({
    artifactBytes, receiptBytes, releaseContextBytes, transactionNonceHex: nonce,
  });
  await writeDiagnosticBytes(classification);
}

export function validateClassificationEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): void {
  const allowed = new Set([
    "SPACES_CODEX_ARTIFACT_FD",
    "SPACES_CODEX_RECEIPT_FD",
    "SPACES_CODEX_RELEASE_CONTEXT_FD",
    "SPACES_WORKER_DIAGNOSTIC_FD",
    "SPACES_CODEX_TRANSACTION_NONCE_HEX",
  ]);
  if (Object.entries(environment).some(([key, value]) =>
    value !== undefined && key.startsWith("SPACES_") && !allowed.has(key))) {
    throw new Error("CLASSIFICATION_ENVIRONMENT_FORBIDDEN");
  }
}

function decodeReleaseContext(bytes: Uint8Array): {
  readonly preparationReceiptSha256: string;
  readonly releaseBindingsSha256: string;
} {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 70 ||
      bytes[0] !== 0x53 || bytes[1] !== 0x43 || bytes[2] !== 0x52 || bytes[3] !== 0x43 ||
      bytes[4] !== 0 || bytes[5] !== 1) {
    throw new Error("CLASSIFICATION_RELEASE_CONTEXT_INVALID");
  }
  return {
    preparationReceiptSha256: Buffer.from(bytes.slice(6, 38)).toString("hex"),
    releaseBindingsSha256: Buffer.from(bytes.slice(38, 70)).toString("hex"),
  };
}

function requireExactRuntimeKeys(value: unknown, expected: readonly string[]): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("CLASSIFICATION_RUNTIME_INPUT_INVALID");
  }
  const actual = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  if (actual.length !== sortedExpected.length ||
      actual.some((key, index) => key !== sortedExpected[index])) {
    throw new Error("CLASSIFICATION_RUNTIME_INPUT_INVALID");
  }
}

function sha256(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array)) throw new Error("CLASSIFICATION_RUNTIME_INPUT_INVALID");
  return createHash("sha256").update(bytes).digest("hex");
}

export function validateClassificationNonce(value: unknown, nonce: string): void {
  if (!/^[0-9a-f]{64}$/.test(nonce) || value === null || typeof value !== "object" ||
      !Array.isArray((value as { observations?: unknown }).observations)) {
    throw new Error("CLASSIFICATION_NONCE_MISMATCH");
  }
  const observations = (value as { observations: unknown[] }).observations;
  if (observations.length !== 2 || observations.some((entry, index) =>
    entry === null || typeof entry !== "object" ||
    (entry as { observation_ref?: unknown }).observation_ref !== `${nonce}:${index + 1}`)) {
    throw new Error("CLASSIFICATION_NONCE_MISMATCH");
  }
}

async function writeDiagnosticBytes(bytes: Uint8Array): Promise<void> {
  const rawFd = process.env.SPACES_WORKER_DIAGNOSTIC_FD;
  if (rawFd === undefined || !/^\d+$/.test(rawFd)) throw new Error("DIAGNOSTIC_DESCRIPTOR_INVALID");
  const fd = Number(rawFd);
  if (!Number.isSafeInteger(fd) || fd < 0) throw new Error("DIAGNOSTIC_DESCRIPTOR_INVALID");
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = writeSync(fd, bytes, offset, bytes.byteLength - offset);
    if (written <= 0) throw new Error("DIAGNOSTIC_SHORT_WRITE");
    offset += written;
  }
}

function requiredDescriptor(name: string): number {
  const value = process.env[name];
  if (value === undefined || !/^(?:0|[1-9][0-9]*)$/.test(value)) {
    throw new Error("DIAGNOSTIC_DESCRIPTOR_INVALID");
  }
  const fd = Number(value);
  if (!Number.isSafeInteger(fd)) throw new Error("DIAGNOSTIC_DESCRIPTOR_INVALID");
  return fd;
}

function readBoundedDescriptor(fd: number, maximumBytes: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const chunk = new Uint8Array(Math.min(64 * 1024, maximumBytes + 1 - total));
    const count = readSync(fd, chunk, 0, chunk.byteLength, null);
    if (count === 0) break;
    total += count;
    if (total > maximumBytes) throw new Error("CLASSIFICATION_LIMIT_EXCEEDED");
    chunks.push(chunk.slice(0, count));
  }
  if (total === 0) throw new Error("CLASSIFICATION_LIMIT_EXCEEDED");
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
  return output;
}

async function collectRuntimeDiagnosticObservation(): Promise<DiagnosticCollection> {
  const reportA = readInstalledCodexSealFromEnvironment();
  const run = await runDiagnosticNativeCollection(reportA);
  const reportB = readInstalledCodexSealFromEnvironment();
  if (!reportsEqual(reportA, reportB)) throw new Error("DIAGNOSTIC_REPORT_MISMATCH");
  return {
    reportA, reportB, settled: true,
    observation: { version: run.version, candidateSeal: run.candidateSeal, bodies: run.bodies },
  };
}

function validateCollection(collection: DiagnosticCollection): void {
  if (collection === null || typeof collection !== "object" || collection.settled !== true ||
      collection.observation === undefined || !reportsEqual(collection.reportA, collection.reportB)) {
    throw new Error("DIAGNOSTIC_SETTLEMENT_INVALID");
  }
}

function reportsEqual(left: unknown, right: unknown): boolean {
  if (left instanceof Uint8Array && right instanceof Uint8Array) {
    return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
  }
  try { return canonicalJson(left) === canonicalJson(right); } catch { return false; }
}
