import { createHash } from "node:crypto";

export const CODEX_PROVIDER_TERMINAL_EVIDENCE_VALIDATOR_REF =
  "spaces.openai.codex-app-server.provider-terminal.v1";

const CODEX_PROVIDER_TERMINAL_EVIDENCE_SCHEMA = JSON.stringify({
  $id: "spaces.openai.codex-app-server/provider-terminal-evidence/v1",
  type: "object",
  additionalProperties: false,
  required: [
    "schema",
    "providerSessionRef",
    "providerTurnRef",
    "turnStatus",
    "completedAt",
  ],
  properties: {
    schema: {
      const: "spaces.openai.codex-app-server/provider-terminal-evidence/v1",
    },
    providerSessionRef: { type: "string", minLength: 1, maxLength: 1024 },
    providerTurnRef: { type: "string", minLength: 1, maxLength: 1024 },
    turnStatus: { enum: ["completed", "interrupted", "failed"] },
    completedAt: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  },
});

export const CODEX_PROVIDER_TERMINAL_EVIDENCE_SCHEMA_SHA256 = Uint8Array.from(
  createHash("sha256").update(CODEX_PROVIDER_TERMINAL_EVIDENCE_SCHEMA).digest(),
);

export type CodexProviderTerminalTurnStatus = "completed" | "interrupted" | "failed";

export interface CodexProviderTerminalEvidence {
  readonly schema: "spaces.openai.codex-app-server/provider-terminal-evidence/v1";
  readonly providerSessionRef: string;
  readonly providerTurnRef: string;
  readonly turnStatus: CodexProviderTerminalTurnStatus;
  readonly completedAt: number;
}

export function encodeCodexProviderTerminalEvidence(
  fields: Omit<CodexProviderTerminalEvidence, "schema">,
): Uint8Array {
  requireReference(fields.providerSessionRef);
  requireReference(fields.providerTurnRef);
  if (
    !["completed", "interrupted", "failed"].includes(fields.turnStatus) ||
    !Number.isSafeInteger(fields.completedAt) ||
    fields.completedAt < 0
  ) {
    throw new Error("Codex provider terminal evidence is invalid");
  }
  return new TextEncoder().encode(JSON.stringify({
    schema: "spaces.openai.codex-app-server/provider-terminal-evidence/v1",
    providerSessionRef: fields.providerSessionRef,
    providerTurnRef: fields.providerTurnRef,
    turnStatus: fields.turnStatus,
    completedAt: fields.completedAt,
  } satisfies CodexProviderTerminalEvidence));
}

export function decodeCodexProviderTerminalEvidence(
  evidence: Uint8Array,
): CodexProviderTerminalEvidence {
  let text: string;
  let value: unknown;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(evidence);
    value = JSON.parse(text);
  } catch (error) {
    throw new Error("Codex provider terminal evidence is malformed", { cause: error });
  }
  if (!isRecord(value)) {
    throw new Error("Codex provider terminal evidence is malformed");
  }
  const candidate = value as Partial<CodexProviderTerminalEvidence>;
  const canonical = encodeCodexProviderTerminalEvidence({
    providerSessionRef: candidate.providerSessionRef as string,
    providerTurnRef: candidate.providerTurnRef as string,
    turnStatus: candidate.turnStatus as CodexProviderTerminalTurnStatus,
    completedAt: candidate.completedAt as number,
  });
  if (
    candidate.schema !== "spaces.openai.codex-app-server/provider-terminal-evidence/v1" ||
    Object.keys(value).length !== 5 ||
    !bytesEqual(canonical, evidence)
  ) {
    throw new Error("Codex provider terminal evidence is noncanonical");
  }
  return candidate as CodexProviderTerminalEvidence;
}

function requireReference(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 1024 ||
    value.includes("\0") ||
    new TextEncoder().encode(value).byteLength > 1024
  ) {
    throw new Error("Codex provider terminal evidence is invalid");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength &&
    left.every((value, index) => value === right[index]);
}
