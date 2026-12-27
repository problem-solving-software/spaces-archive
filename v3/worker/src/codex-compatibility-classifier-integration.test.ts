import { createHash } from "node:crypto";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  decodeCompatibilityArtifact,
  encodeCompatibilityArtifact,
  encodeCompatibilityReceipt,
  type DiagnosticBodies,
} from "./codex-compatibility-artifact.ts";
import * as classifierRuntime from "./codex-compatibility-diagnostic.ts";
import { canonicalJson } from "./codex-schema-canonicalization.ts";
import type { ReleaseEvaluationInput } from "./codex-compatibility-release-evaluator.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const nonce = "a".repeat(64);
const preparationReceiptSha256 = "b".repeat(64);
const releaseBindingsSha256 = "c".repeat(64);
const baseline = JSON.parse(readFileSync(new URL(
  "../fixtures/codex-schema-closure-alpha15.json",
  import.meta.url,
), "utf8")) as { definitions: Record<string, unknown> };

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function reconstructedBodies(mutate?: (v2: Record<string, unknown>) => void): DiagnosticBodies {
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
    documents[key.slice(0, separator)]!.definitions[key.slice(separator + 1)] =
      structuredClone(value);
  }
  if (initializeResponse === undefined) throw new Error("missing baseline root");
  initializeResponse.definitions = documents.v1InitializeResponse!.definitions;
  mutate?.(documents.v2!.definitions);
  return [
    encoder.encode("{}"),
    encoder.encode(canonicalJson(documents.v2)),
    encoder.encode(canonicalJson(documents.clientRequest)),
    encoder.encode(canonicalJson(documents.clientNotification)),
    encoder.encode(canonicalJson(documents.serverNotification)),
    encoder.encode(canonicalJson(initializeResponse)),
  ];
}

function mutateOutcome(
  outcome: "positive" | "negative",
  noise: boolean,
): (definitions: Record<string, unknown>) => void {
  return (definitions) => {
    if (outcome === "negative") {
      const root = definitions.ThreadReadResponse as Record<string, unknown>;
      root.allOf = [{ $ref: "#/definitions/RuntimeAdded" }];
      definitions.RuntimeAdded = { type: "string" };
    }
    if (noise) definitions.UnreachableNoise = { type: "boolean" };
  };
}

function runtimeInput(
  outcome: "positive" | "negative" = "positive",
  options: { readonly differentRaw?: boolean; readonly version?: string } = {},
) {
  const firstBodies = reconstructedBodies(mutateOutcome(outcome, false));
  const secondBodies = options.differentRaw
    ? reconstructedBodies(mutateOutcome(outcome, true)) : firstBodies;
  const version = options.version ?? "codex-cli 0.149.0";
  const firstObservation = {
    version,
    candidateSeal: new Uint8Array(60).fill(0x5a),
    bodies: firstBodies,
  } as const;
  const secondObservation = { ...firstObservation, bodies: secondBodies } as const;
  const artifactBytes = encodeCompatibilityArtifact([firstObservation, secondObservation]);
  const artifact = decodeCompatibilityArtifact(artifactBytes);
  const firstManifest = artifact.observations[0].manifest;
  const secondManifest = artifact.observations[1].manifest;
  const receiptBytes = encodeCompatibilityReceipt({
    artifact_name: "observations.spcd",
    artifact_sha256: sha256(artifactBytes),
    artifact_size_bytes: artifactBytes.byteLength,
    bodies: firstManifest.bodies.map(({ name, canonical_sha256 }, index) => ({
      name,
      canonical_sha256s: [canonical_sha256, secondManifest.bodies[index]!.canonical_sha256],
    })),
    candidate_seal_sha256: firstManifest.candidate_seal_sha256,
    format_ref: "spaces.codex-compatibility-diagnostic-receipt.v1",
    observation_count: 2,
    transaction_nonce_hex: nonce,
    version: firstManifest.version,
  });
  const releaseContextBytes = new Uint8Array(70);
  releaseContextBytes.set(encoder.encode("SCRC"), 0);
  releaseContextBytes[5] = 1;
  releaseContextBytes.set(Buffer.from(preparationReceiptSha256, "hex"), 6);
  releaseContextBytes.set(Buffer.from(releaseBindingsSha256, "hex"), 38);
  return { artifactBytes, receiptBytes, releaseContextBytes, transactionNonceHex: nonce };
}

function build(input: ReturnType<typeof runtimeInput>): Uint8Array {
  const candidate = classifierRuntime as unknown as {
    buildCompatibilityClassification: (value: typeof input) => Uint8Array;
  };
  return candidate.buildCompatibilityClassification(input);
}

describe("fixed classifier runtime dataflow", () => {
  test("constructs exact positive and negative pair records from custody inputs", () => {
    for (const outcome of ["positive", "negative"] as const) {
      const value = JSON.parse(decoder.decode(build(runtimeInput(outcome))));
      expect(value.pair_outcome).toBe(outcome);
      expect(value.observations.map((entry: { outcome: string }) => entry.outcome))
        .toEqual([outcome, outcome]);
      expect(value.preparation_receipt_sha256).toBe(preparationReceiptSha256);
      expect(value.release_bindings_sha256).toBe(releaseBindingsSha256);
    }
  });

  test("accepts semantic pairs whose canonical observation bytes differ", () => {
    for (const outcome of ["positive", "negative"] as const) {
      const value = JSON.parse(decoder.decode(build(runtimeInput(outcome, { differentRaw: true }))));
      expect(value.pair_outcome).toBe(outcome);
      expect(value.observations[0].delta).toEqual(value.observations[1].delta);
    }
  });

  test("rejects a self-consistent pair with the wrong candidate version", () => {
    expect(() => build(runtimeInput("positive", { version: "codex-cli 0.149.1" })))
      .toThrow("CLASSIFICATION_ARTIFACT_RECEIPT_MISMATCH");
  });

  test("rejects fabricated prebuilt classification input", () => {
    expect(() => build({ pair_outcome: "positive" } as never)).toThrow();
  });

  test("rejects artifact, receipt, and SCRC mutations", () => {
    const artifactMutation = runtimeInput();
    artifactMutation.artifactBytes[0] = artifactMutation.artifactBytes[0]! ^ 0xff;
    expect(() => build(artifactMutation)).toThrow();

    const receiptMutation = runtimeInput();
    const receipt = JSON.parse(decoder.decode(receiptMutation.receiptBytes));
    receipt.artifact_sha256 = "d".repeat(64);
    receiptMutation.receiptBytes = encoder.encode(canonicalJson(receipt));
    expect(() => build(receiptMutation)).toThrow("CLASSIFICATION_ARTIFACT_RECEIPT_MISMATCH");

    const contextMutation = runtimeInput();
    contextMutation.releaseContextBytes[5] = 2;
    expect(() => build(contextMutation)).toThrow("CLASSIFICATION_RELEASE_CONTEXT_INVALID");
  });

  test("evaluates both observations independently", () => {
    const candidate = classifierRuntime as unknown as {
      evaluateCompatibilityObservationPair: (
        bodies: readonly [DiagnosticBodies, DiagnosticBodies],
        evaluate: (input: ReleaseEvaluationInput) => unknown,
      ) => readonly unknown[];
    };
    let evaluations = 0;
    const bodies = reconstructedBodies();
    candidate.evaluateCompatibilityObservationPair([bodies, bodies], () => {
      evaluations += 1;
      return {
        delta: { outcome: "positive", added: [], removed: [], changed: [] },
        observedDefinitionsSha256:
          "7adc7d29821e81b2094025f607362c2aeac1cb731b673be4cab01b898736ab9e",
      };
    });
    expect(evaluations).toBe(2);
  });

  test.serial("main consumes each fixed descriptor to EOF and writes derived bytes", async () => {
    const directory = mkdtempSync(join(tmpdir(), "spaces-classifier-"));
    const input = runtimeInput();
    const paths = {
      artifact: join(directory, "artifact"),
      receipt: join(directory, "receipt"),
      context: join(directory, "context"),
      output: join(directory, "output"),
    };
    writeFileSync(paths.artifact, input.artifactBytes);
    writeFileSync(paths.receipt, input.receiptBytes);
    writeFileSync(paths.context, input.releaseContextBytes);
    writeFileSync(paths.output, "");
    const descriptors = [
      openSync(paths.artifact, "r"), openSync(paths.receipt, "r"),
      openSync(paths.context, "r"), openSync(paths.output, "w"),
    ];
    const keys = [
      "SPACES_CODEX_ARTIFACT_FD", "SPACES_CODEX_RECEIPT_FD",
      "SPACES_CODEX_RELEASE_CONTEXT_FD", "SPACES_WORKER_DIAGNOSTIC_FD",
      "SPACES_CODEX_TRANSACTION_NONCE_HEX",
    ] as const;
    const previous = keys.map((key) => process.env[key]);
    try {
      process.env.SPACES_CODEX_ARTIFACT_FD = String(descriptors[0]);
      process.env.SPACES_CODEX_RECEIPT_FD = String(descriptors[1]);
      process.env.SPACES_CODEX_RELEASE_CONTEXT_FD = String(descriptors[2]);
      process.env.SPACES_WORKER_DIAGNOSTIC_FD = String(descriptors[3]);
      process.env.SPACES_CODEX_TRANSACTION_NONCE_HEX = nonce;
      await classifierRuntime.codexCompatibilityClassificationMain();
      for (const descriptor of descriptors.slice(0, 3)) {
        expect(readSync(descriptor, new Uint8Array(1), 0, 1, null)).toBe(0);
      }
      expect(JSON.parse(readFileSync(paths.output, "utf8")).pair_outcome).toBe("positive");
    } finally {
      keys.forEach((key, index) => {
        const value = previous[index];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      });
      descriptors.forEach((descriptor) => closeSync(descriptor));
      rmSync(directory, { recursive: true });
    }
  });
});
