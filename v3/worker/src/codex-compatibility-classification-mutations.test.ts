import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  classifyCompatibilityPair,
  type CompatibilityClassificationRecord,
} from "./codex-compatibility-classification.ts";

const encoder = new TextEncoder();

function classificationRecord(): CompatibilityClassificationRecord {
  const value = JSON.parse(readFileSync(new URL(
    "../fixtures/codex-compatibility-classification-v1.json",
    import.meta.url,
  ), "utf8")) as Record<string, any>;
  value.pair_outcome = "positive";
  for (const observation of value.observations) {
    observation.outcome = "positive";
    observation.observed_definitions_sha256 =
      "7adc7d29821e81b2094025f607362c2aeac1cb731b673be4cab01b898736ab9e";
    observation.delta = { added: [], removed: [], changed: [] };
  }
  return value as unknown as CompatibilityClassificationRecord;
}

function mutated(
  operation: (value: Record<string, any>) => void,
): CompatibilityClassificationRecord {
  const value = structuredClone(classificationRecord()) as unknown as Record<string, any>;
  operation(value);
  return value as unknown as CompatibilityClassificationRecord;
}

describe("compatibility classification mutation rejection", () => {
  test("rejects mixed outcomes and unequal negative deltas", () => {
    expect(() => classifyCompatibilityPair(mutated((value) => {
      value.observations[1].outcome = "negative";
      value.observations[1].delta.added = ["v2.Added"];
    }))).toThrow("PAIR_OUTCOME_MISMATCH");
    expect(() => classifyCompatibilityPair(mutated((value) => {
      value.pair_outcome = "negative";
      value.observations[0].outcome = "negative";
      value.observations[1].outcome = "negative";
      value.observations[0].delta.added = ["v2.A"];
      value.observations[1].delta.added = ["v2.B"];
    }))).toThrow("PAIR_DELTA_MISMATCH");
  });

  test("rejects reordered observation refs and candidate tuple drift", () => {
    expect(() => classifyCompatibilityPair(mutated((value) => {
      value.observations.reverse();
    }))).toThrow("OBSERVATION_REF_INVALID");
    expect(() => classifyCompatibilityPair(mutated((value) => {
      value.observations[1].candidate_version = "codex-cli 0.150.0";
    }))).toThrow("CANDIDATE_VERSION_INVALID");
  });

  test("rejects floats, invalid digests, and unknown enums", () => {
    expect(() => classifyCompatibilityPair(mutated((value) => {
      value.baseline.root_count = 15.5;
    }))).toThrow("CLASSIFICATION_NUMBER_INVALID");
    for (const digest of ["A".repeat(64), "a".repeat(63), "g".repeat(64)]) {
      expect(() => classifyCompatibilityPair(mutated((value) => {
        value.artifact_sha256 = digest;
      }))).toThrow("CLASSIFICATION_DIGEST_INVALID");
    }
    expect(() => classifyCompatibilityPair(mutated((value) => {
      value.pair_outcome = "timeout";
    }))).toThrow("PAIR_OUTCOME_INVALID");
  });

  test("rejects duplicate, unsorted, or outcome-inconsistent delta keys", () => {
    expect(() => classifyCompatibilityPair(mutated((value) => {
      value.observations[0].delta.added = ["z", "a"];
    }))).toThrow("OBSERVATION_DELTA_INVALID");
    expect(() => classifyCompatibilityPair(mutated((value) => {
      value.observations[0].delta.added = ["a", "a"];
    }))).toThrow("OBSERVATION_DELTA_INVALID");
    expect(() => classifyCompatibilityPair(mutated((value) => {
      value.observations[0].delta.added = ["a"];
      value.observations[1].delta.added = ["a"];
    }))).toThrow("POSITIVE_DELTA_INVALID");
  });

  test("rejects a forged second positive observed-definitions digest", () => {
    expect(() => classifyCompatibilityPair(mutated((value) => {
      value.observations[1].observed_definitions_sha256 = "5".repeat(64);
    }))).toThrow("POSITIVE_DEFINITIONS_DIGEST_INVALID");
  });

  test("rejects extra and missing keys at every fixed shape", () => {
    for (const operation of [
      (value: Record<string, any>) => { value.extra = true; },
      (value: Record<string, any>) => { delete value.artifact_sha256; },
      (value: Record<string, any>) => { value.algorithm.extra = true; },
      (value: Record<string, any>) => { delete value.baseline.pin; },
      (value: Record<string, any>) => { value.evaluator.extra = true; },
      (value: Record<string, any>) => { delete value.observations[0].candidate_version; },
      (value: Record<string, any>) => { value.observations[0].delta.extra = []; },
    ]) expect(() => classifyCompatibilityPair(mutated(operation))).toThrow();
  });

  test("rejects exact evaluator, algorithm, baseline, declaration, and receipt binding drift", () => {
    for (const operation of [
      (value: Record<string, any>) => { value.algorithm.ref += ".changed"; },
      (value: Record<string, any>) => { value.algorithm.declaration_sha256 = "4".repeat(64); },
      (value: Record<string, any>) => { value.evaluator.source_sha256 = "4".repeat(64); },
      (value: Record<string, any>) => { value.baseline.source_sha256 = "4".repeat(64); },
      (value: Record<string, any>) => { value.diagnostic_receipt_sha256 = "x".repeat(64); },
      (value: Record<string, any>) => { value.preparation_receipt_sha256 = "x".repeat(64); },
      (value: Record<string, any>) => { value.release_bindings_sha256 = "x".repeat(64); },
    ]) expect(() => classifyCompatibilityPair(mutated(operation))).toThrow();
  });

  test("rejects current source commit fields", () => {
    for (const operation of [
      (value: Record<string, any>) => { value.algorithm.source_commit = "a".repeat(40); },
      (value: Record<string, any>) => { value.evaluator.source_commit = "a".repeat(40); },
    ]) expect(() => classifyCompatibilityPair(mutated(operation))).toThrow();
  });

  test("rejects duplicate keys, invalid UTF-8, noncanonical bytes, and oversize input", () => {
    expect(() => classifyCompatibilityPair(encoder.encode(
      '{"artifact_sha256":"a","artifact_sha256":"b"}',
    ))).toThrow();
    expect(() => classifyCompatibilityPair(new Uint8Array([0xff]))).toThrow();
    expect(() => classifyCompatibilityPair(encoder.encode("{ }"))).toThrow();
    expect(() => classifyCompatibilityPair(new Uint8Array(1024 * 1024 + 1)))
      .toThrow("CLASSIFICATION_LIMIT_EXCEEDED");
  });
});
