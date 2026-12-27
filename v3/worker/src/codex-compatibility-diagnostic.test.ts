import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import {
  validateClassificationNonce,
  validateClassificationEnvironment,
} from "./codex-compatibility-diagnostic.ts";

describe("Codex compatibility diagnostic orchestration", () => {
  test("binds classifier observations to the exact Swift-owned transaction nonce", () => {
    const nonce = "a".repeat(64);
    expect(() => validateClassificationNonce({
      observations: [
        { observation_ref: `${nonce}:1` },
        { observation_ref: `${nonce}:2` },
      ],
    }, nonce)).not.toThrow();
    expect(() => validateClassificationNonce({
      observations: [
        { observation_ref: `${nonce}:1` },
        { observation_ref: `${"b".repeat(64)}:2` },
      ],
    }, nonce)).toThrow("CLASSIFICATION_NONCE_MISMATCH");
  });

  test("rejects provider, command, profile, and path authority in classifier environment", () => {
    expect(() => validateClassificationEnvironment({
      SPACES_CODEX_ARTIFACT_FD: "5",
      SPACES_CODEX_RECEIPT_FD: "6",
      SPACES_CODEX_RELEASE_CONTEXT_FD: "7",
      SPACES_WORKER_DIAGNOSTIC_FD: "8",
      SPACES_CODEX_TRANSACTION_NONCE_HEX: "a".repeat(64),
    })).not.toThrow();
    for (const key of [
      "SPACES_CODEX_CLASSIFICATION_INPUT_FD",
      "SPACES_WORKER_GENERATION", "SPACES_WORKER_INPUT_FD",
      "SPACES_WORKER_CONTROL_INPUT_FD", "SPACES_CODEX_PROVIDER_STATE_REF",
      "SPACES_CODEX_PROVIDER_HOME", "SPACES_CODEX_PROVIDER_TMPDIR",
      "SPACES_CODEX_EXECUTABLE",
    ]) expect(() => validateClassificationEnvironment({
      SPACES_CODEX_ARTIFACT_FD: "5",
      SPACES_CODEX_RECEIPT_FD: "6",
      SPACES_CODEX_RELEASE_CONTEXT_FD: "7",
      SPACES_WORKER_DIAGNOSTIC_FD: "8",
      SPACES_CODEX_TRANSACTION_NONCE_HEX: "a".repeat(64),
      [key]: "caller-selected",
    })).toThrow("CLASSIFICATION_ENVIRONMENT_FORBIDDEN");
  });

  test("contains only the dispatched single-observation and classifier entrypoints", () => {
    const source = readFileSync(new URL("./codex-compatibility-diagnostic.ts", import.meta.url), "utf8");
    for (const obsolete of [
      "runCodexCompatibilityDiagnostic", "codexCompatibilityDiagnosticMain",
      "setCodexCompatibilityDiagnosticFactoryForTests", "mainFactory",
    ]) expect(source).not.toContain(obsolete);
    expect(source).toContain("codexCompatibilityObservationMain");
    expect(source).toContain("codexCompatibilityClassificationMain");
  });
});
