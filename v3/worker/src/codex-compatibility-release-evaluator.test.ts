import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { canonicalJson } from "./codex-schema-canonicalization.ts";
import {
  evaluateReleaseCompatibility,
  type ReleaseEvaluationInput,
} from "./codex-compatibility-release-evaluator.ts";

const encoder = new TextEncoder();
const baselineBytes = Uint8Array.from(readFileSync(new URL(
  "../fixtures/codex-schema-closure-alpha15.json",
  import.meta.url,
)));
const evaluatorSourceBytes = encoder.encode("fixture evaluator source");
const serializerSourceBytes = Uint8Array.from(readFileSync(new URL(
  "./codex-schema-canonicalization.ts",
  import.meta.url,
)));

const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

function reconstructedBodies(): ReleaseEvaluationInput["observedBodies"] {
  const baseline = JSON.parse(new TextDecoder().decode(baselineBytes)) as {
    definitions: Record<string, unknown>;
  };
  const documents: Record<string, { definitions: Record<string, unknown>; oneOf?: unknown[] }> = {
    v2: { definitions: {} },
    clientRequest: { definitions: {}, oneOf: [] },
    clientNotification: { definitions: {}, oneOf: [] },
    serverNotification: { definitions: {}, oneOf: [] },
    v1InitializeResponse: { definitions: {} },
  };
  let initializeResponse: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(baseline.definitions)) {
    if (key === "v1InitializeResponse") {
      initializeResponse = structuredClone(value) as Record<string, unknown>;
      continue;
    }
    const binding = key.match(/^(clientRequest|clientNotification|serverNotification)#/);
    if (binding !== null) {
      documents[binding[1]!]!.oneOf!.push(structuredClone(value));
      continue;
    }
    const separator = key.indexOf(".");
    const document = key.slice(0, separator);
    const definition = key.slice(separator + 1);
    documents[document]!.definitions[definition] = structuredClone(value);
  }
  if (initializeResponse === undefined) throw new Error("missing fixture root");
  initializeResponse.definitions = documents.v1InitializeResponse!.definitions;
  return [
    encoder.encode("{}"),
    encoder.encode(canonicalJson(documents.v2)),
    encoder.encode(canonicalJson(documents.clientRequest)),
    encoder.encode(canonicalJson(documents.clientNotification)),
    encoder.encode(canonicalJson(documents.serverNotification)),
    encoder.encode(canonicalJson(initializeResponse)),
  ];
}

function declaration(
  evaluator = evaluatorSourceBytes,
  serializer = serializerSourceBytes,
): Uint8Array {
  return encoder.encode(canonicalJson({
    algorithm_ref: "spaces.codex-consumed-closure-byte-equality/v1",
    algorithm_version: 1,
    baseline_source_commit: "e174a86b09e255a225d788acf3f8599bb4ca7ac8",
    baseline_source_path: "worker/fixtures/codex-schema-closure-alpha15.json",
    baseline_source_sha256: sha256(baselineBytes),
    classification_format_ref: "spaces.codex-compatibility-classification.v1",
    evaluator_source_path: "worker/src/codex-compatibility-release-evaluator.ts",
    evaluator_source_sha256: sha256(evaluator),
    evaluator_version: "1.0.0",
    format_ref: "spaces.codex-compatibility-evaluator-declaration.v1",
    serializer_ref: "spaces.codex-canonical-json/v1",
    serializer_source_path: "worker/src/codex-schema-canonicalization.ts",
    serializer_source_sha256: sha256(serializer),
  }));
}

function input(overrides: Partial<ReleaseEvaluationInput> = {}): ReleaseEvaluationInput {
  const declarationBytes = declaration();
  return {
    baselineSourceBytes: baselineBytes,
    declarationBytes,
    declarationSha256: sha256(declarationBytes),
    evaluatorSourceBytes,
    observedBodies: reconstructedBodies(),
    serializerSourceBytes,
    ...overrides,
  };
}

function changedObservedBodies(
  mutate: (v2: Record<string, unknown>) => void,
): ReleaseEvaluationInput["observedBodies"] {
  const bodies = reconstructedBodies().map((body) => Uint8Array.from(body)) as unknown as
    [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  const v2 = JSON.parse(new TextDecoder().decode(bodies[1])) as Record<string, unknown>;
  mutate(v2);
  bodies[1] = encoder.encode(canonicalJson(v2));
  return bodies;
}

describe("release compatibility evaluator", () => {
  test("keeps the evaluator declaration as exact canonical UTF-8 without BOM, CR, or LF", () => {
    const bytes = Uint8Array.from(readFileSync(new URL(
      "../fixtures/codex-compatibility-evaluator-declaration-v1.json",
      import.meta.url,
    )));
    expect(Array.from(bytes.slice(0, 3))).not.toEqual([0xef, 0xbb, 0xbf]);
    expect(bytes.includes(0x0d)).toBe(false);
    expect(bytes.includes(0x0a)).toBe(false);
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    expect(encoder.encode(canonicalJson(JSON.parse(decoded)))).toEqual(bytes);
    const actualEvaluatorSource = Uint8Array.from(readFileSync(new URL(
      "./codex-compatibility-release-evaluator.ts",
      import.meta.url,
    )));
    expect(evaluateReleaseCompatibility({
      baselineSourceBytes: baselineBytes,
      declarationBytes: bytes,
      declarationSha256: sha256(bytes),
      evaluatorSourceBytes: actualEvaluatorSource,
      observedBodies: reconstructedBodies(),
      serializerSourceBytes,
    }).outcome).toBe("positive");
  });

  test("classifies exact consumed-closure equality as positive", () => {
    expect(evaluateReleaseCompatibility(input())).toEqual({
      outcome: "positive", added: [], removed: [], changed: [],
    });
  });

  test("emits sorted unique added, removed, and changed closure deltas", () => {
    const observedBodies = changedObservedBodies((v2) => {
      const definitions = v2.definitions as Record<string, unknown>;
      for (const root of [
        "ThreadStartResponse", "ThreadResumeResponse", "ThreadReadResponse",
        "TurnStartResponse", "TurnInterruptResponse", "TurnCompletedNotification",
        "ItemCompletedNotification", "ThreadTokenUsageUpdatedNotification",
      ]) definitions[root] = { type: "integer" };
      definitions.AddedZ = { type: "string" };
      definitions.AddedA = { type: "boolean" };
      definitions.TurnStartResponse = {
        allOf: [
          { $ref: "#/definitions/AddedZ" },
          { $ref: "#/definitions/AddedA" },
        ],
      };
    });
    const result = evaluateReleaseCompatibility(input({ observedBodies }));
    expect(result.outcome).toBe("negative");
    expect(result.added).toEqual(["v2.AddedA", "v2.AddedZ"]);
    expect(result.removed.length).toBeGreaterThan(0);
    expect(result.changed).toContain("v2.ThreadStartResponse");
    expect(result.changed).toContain("v2.TurnStartResponse");
    for (const values of [result.added, result.removed, result.changed]) {
      expect(values).toEqual([...new Set(values)].sort());
    }
  });

  test("follows consumed transitive closure changes and ignores unreachable definitions", () => {
    const observedBodies = changedObservedBodies((v2) => {
      const definitions = v2.definitions as Record<string, unknown>;
      definitions.Unreachable = { const: "ignored" };
      const root = definitions.ThreadReadResponse as Record<string, unknown>;
      root.allOf = [{ $ref: "#/definitions/ReachedNew" }];
      definitions.ReachedNew = { const: "visible" };
    });
    const result = evaluateReleaseCompatibility(input({ observedBodies }));
    expect(result.added).toEqual(["v2.ReachedNew"]);
    expect(result.added).not.toContain("v2.Unreachable");
  });

  test("sorts delta keys by UTF-16 code units", () => {
    const observedBodies = changedObservedBodies((v2) => {
      const definitions = v2.definitions as Record<string, unknown>;
      const root = definitions.ThreadReadResponse as Record<string, unknown>;
      root.allOf = [
        { $ref: "#/definitions/\u{10000}" },
        { $ref: "#/definitions/\ue000" },
      ];
      definitions["\u{10000}"] = { type: "string" };
      definitions["\ue000"] = { type: "string" };
    });
    expect(evaluateReleaseCompatibility(input({ observedBodies })).added).toEqual([
      "v2.\u{10000}", "v2.\ue000",
    ]);
  });

  test("rejects duplicate definitions, unknown declaration keys, and noncanonical JSON", () => {
    const duplicate = reconstructedBodies().map((body) => Uint8Array.from(body)) as unknown as
      [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
    duplicate[1] = encoder.encode('{"definitions":{"x":1,"x":2}}');
    expect(() => evaluateReleaseCompatibility(input({ observedBodies: duplicate }))).toThrow();

    const declarationValue = JSON.parse(new TextDecoder().decode(declaration())) as Record<string, unknown>;
    declarationValue.unknown = true;
    const declarationBytes = encoder.encode(canonicalJson(declarationValue));
    expect(() => evaluateReleaseCompatibility(input({
      declarationBytes, declarationSha256: sha256(declarationBytes),
    }))).toThrow("DECLARATION_KEYS_INVALID");

    const noncanonical = reconstructedBodies().map((body) => Uint8Array.from(body)) as unknown as
      [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
    noncanonical[0] = encoder.encode("{ }");
    expect(() => evaluateReleaseCompatibility(input({ observedBodies: noncanonical })))
      .toThrow("OBSERVATION_BODY_NOT_CANONICAL");
  });

  test("rejects malformed UTF-8, unsafe numbers, depth, and byte bounds", () => {
    const malformed = reconstructedBodies().map((body) => Uint8Array.from(body)) as unknown as
      [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
    malformed[0] = new Uint8Array([0xff]);
    expect(() => evaluateReleaseCompatibility(input({ observedBodies: malformed }))).toThrow();

    const unsafe = reconstructedBodies().map((body) => Uint8Array.from(body)) as unknown as
      [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
    unsafe[0] = encoder.encode('{"n":1.5}');
    expect(() => evaluateReleaseCompatibility(input({ observedBodies: unsafe }))).toThrow();

    let deep = "0";
    for (let index = 0; index < 130; index += 1) deep = `[${deep}]`;
    const deepBodies = reconstructedBodies().map((body) => Uint8Array.from(body)) as unknown as
      [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
    deepBodies[0] = encoder.encode(deep);
    expect(() => evaluateReleaseCompatibility(input({ observedBodies: deepBodies })))
      .toThrow("OBSERVATION_COMPLEXITY_INVALID");

    const oversized = reconstructedBodies().map((body) => Uint8Array.from(body)) as unknown as
      [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
    oversized[0] = new Uint8Array(16 * 1024 * 1024 + 1);
    expect(() => evaluateReleaseCompatibility(input({ observedBodies: oversized })))
      .toThrow("OBSERVATION_BODY_LIMIT_EXCEEDED");
  });

  test("rejects evaluator, serializer, baseline, and declaration digest drift", () => {
    expect(() => evaluateReleaseCompatibility(input({
      evaluatorSourceBytes: encoder.encode("drift"),
    }))).toThrow("EVALUATOR_SOURCE_DIGEST_MISMATCH");
    expect(() => evaluateReleaseCompatibility(input({
      serializerSourceBytes: encoder.encode("drift"),
    }))).toThrow("SERIALIZER_SOURCE_DIGEST_MISMATCH");
    expect(() => evaluateReleaseCompatibility(input({
      baselineSourceBytes: encoder.encode("{}"),
    }))).toThrow("BASELINE_SOURCE_DIGEST_MISMATCH");
    expect(() => evaluateReleaseCompatibility(input({
      declarationSha256: "f".repeat(64),
    }))).toThrow("DECLARATION_DIGEST_MISMATCH");
  });

  test("rejects forbidden source-commit fields in the declaration", () => {
    for (const forbidden of ["evaluator_source_commit", "serializer_source_commit"]) {
      const value = JSON.parse(new TextDecoder().decode(declaration())) as Record<string, unknown>;
      value[forbidden] = "a".repeat(40);
      const declarationBytes = encoder.encode(canonicalJson(value));
      expect(() => evaluateReleaseCompatibility(input({
        declarationBytes, declarationSha256: sha256(declarationBytes),
      }))).toThrow("DECLARATION_FORBIDDEN_COMMIT_KEY");
    }
  });
});
