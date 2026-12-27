import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import * as classificationModule from "./codex-compatibility-classification.ts";
import {
  classifyCompatibilityPair,
  type CompatibilityClassificationRecord,
} from "./codex-compatibility-classification.ts";
import { canonicalJson } from "./codex-schema-canonicalization.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const nonce = "d".repeat(64);

export function classificationRecord(
  outcome: "positive" | "negative" = "positive",
): CompatibilityClassificationRecord {
  const delta = outcome === "positive"
    ? { added: [], removed: [], changed: [] }
    : { added: ["v2.\u{10000}", "v2.\ue000"], removed: [], changed: ["v2.Thread"] };
  const observation = (index: 1 | 2) => ({
    observation_ref: `${nonce}:${index}`,
    candidate_version: "codex-cli 0.149.0",
    candidate_seal_sha256: "e".repeat(64),
    observed_definitions_sha256: outcome === "positive"
      ? "7adc7d29821e81b2094025f607362c2aeac1cb731b673be4cab01b898736ab9e"
      : "f".repeat(64),
    outcome,
    delta: structuredClone(delta),
  }) as const;
  return {
    algorithm: {
      ref: "spaces.codex-consumed-closure-byte-equality/v1",
      version: 1,
      source_path: "worker/src/codex-compatibility-release-evaluator.ts",
      source_sha256: "b0d73821ab5bf6a5ca69d3cdec3f37a74c06015e80c070d5553b9f477d0d63ff",
      declaration_sha256: "956ca14419257be039d8480d8dd49bfa6855b52b4b3904aa7e039808c8494cbc",
    },
    artifact_sha256: "1".repeat(64),
    baseline: {
      pin: "codex-cli 0.148.0-alpha.15",
      release: "alpha.15",
      source_path: "worker/fixtures/codex-schema-closure-alpha15.json",
      source_commit: "e174a86b09e255a225d788acf3f8599bb4ca7ac8",
      source_sha256: "8d699f7b50ae422f6b6b30e06fbf7d56221e72b1ade1ad08b54c3f03dee5b4da",
      aggregate_schema_sha256: "e78623d9bfb581ac453c8e3d531bcd9fad9437acc8e4abba48cf9efb06d2494a",
      v2_schema_sha256: "ad229a099acee95735460ba474ca672aa1025135604fa6f7c80a69ba3e30e9ba",
      root_count: 15,
      definition_count: 140,
      definitions_sha256: "7adc7d29821e81b2094025f607362c2aeac1cb731b673be4cab01b898736ab9e",
    },
    diagnostic_receipt_sha256: "2".repeat(64),
    evaluator: {
      source_path: "worker/src/codex-compatibility-release-evaluator.ts",
      version: "1.0.0",
      source_sha256: "b0d73821ab5bf6a5ca69d3cdec3f37a74c06015e80c070d5553b9f477d0d63ff",
    },
    format_ref: "spaces.codex-compatibility-classification.v1",
    observations: [observation(1), observation(2)],
    pair_outcome: outcome,
    preparation_receipt_sha256: "3".repeat(64),
    release_bindings_sha256: "4".repeat(64),
  };
}

describe("canonical compatibility classification", () => {
  test("emits canonical UTF-8 bytes without a trailing newline", () => {
    const bytes = classifyCompatibilityPair(classificationRecord());
    expect(bytes.at(-1)).not.toBe(0x0a);
    const text = decoder.decode(bytes);
    expect(text.startsWith('{"algorithm":')).toBe(true);
    const parsed = JSON.parse(text);
    expect(parsed).toEqual(classificationRecord());
    expect(Object.hasOwn(parsed.algorithm, "source_commit")).toBe(false);
    expect(Object.hasOwn(parsed.evaluator, "source_commit")).toBe(false);
  });

  test("accepts two byte-identical matching negative deltas", () => {
    const decoded = JSON.parse(decoder.decode(
      classifyCompatibilityPair(classificationRecord("negative")),
    ));
    expect(decoded.pair_outcome).toBe("negative");
    expect(decoded.observations.map((value: { observation_ref: string }) => value.observation_ref))
      .toEqual([`${nonce}:1`, `${nonce}:2`]);
  });

  test("accepts matching negative deltas with distinct observed definition hashes", () => {
    const record = classificationRecord("negative");
    const observations = structuredClone(record.observations) as [
      CompatibilityClassificationRecord["observations"][0],
      CompatibilityClassificationRecord["observations"][1],
    ];
    observations[1] = { ...observations[1], observed_definitions_sha256: "a".repeat(64) };
    expect(() => classifyCompatibilityPair({ ...record, observations })).not.toThrow();
  });

  test("derives evaluator binding from synchronized declaration and source bytes", () => {
    const evaluatorSourceBytes = encoder.encode(
      `${readFileSync(new URL("./codex-compatibility-release-evaluator.ts", import.meta.url), "utf8")}\n// synchronized drift`,
    );
    const evaluatorSourceSha256 = createHash("sha256").update(evaluatorSourceBytes).digest("hex");
    const declaration = JSON.parse(readFileSync(new URL(
      "../fixtures/codex-compatibility-evaluator-declaration-v1.json",
      import.meta.url,
    ), "utf8"));
    declaration.evaluator_source_sha256 = evaluatorSourceSha256;
    const declarationBytes = encoder.encode(canonicalJson(declaration));
    const candidate = classificationModule as unknown as {
      deriveCompatibilityEvaluatorBindings: (
        declaration: Uint8Array,
        evaluator: Uint8Array,
      ) => { evaluatorSourceSha256: string };
    };
    expect(candidate.deriveCompatibilityEvaluatorBindings(
      declarationBytes,
      evaluatorSourceBytes,
    ).evaluatorSourceSha256).toBe(evaluatorSourceSha256);
    expect(evaluatorSourceSha256).not.toBe(classificationRecord().evaluator.source_sha256);
  });

  test("regenerates the cross-language UTF-16 ordering golden fixture byte-for-byte", () => {
    const actual = classifyCompatibilityPair(classificationRecord("negative"));
    const expected = Uint8Array.from(readFileSync(new URL(
      "../fixtures/codex-compatibility-classification-v1.json",
      import.meta.url,
    )));
    expect(actual).toEqual(expected);
    expect(decoder.decode(actual)).toContain('"added":["v2.\u{10000}","v2.\ue000"]');
  });
});
