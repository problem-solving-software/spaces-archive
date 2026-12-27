import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import {
  AgentTurnProviderBindingSchema,
  AgentTurnProviderSessionDisposition,
  AgentTurnProviderTerminalOutcome,
  AgentTurnProviderTerminalSource,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  CODEX_PROVIDER_TERMINAL_EVIDENCE_SCHEMA_SHA256,
  CODEX_PROVIDER_TERMINAL_EVIDENCE_VALIDATOR_REF,
  decodeCodexProviderTerminalEvidence,
  encodeCodexProviderTerminalEvidence,
} from "../../shared/ts/codex-provider-terminal-evidence.ts";
import { codexProviderTerminalEvidenceValidator } from "./codex-provider-terminal-evidence.ts";

const binding = create(AgentTurnProviderBindingSchema, {
  turnUid: "trn_codex",
  agentSessionUid: "ags_codex",
  providerSessionRef: "codex-thread",
  providerTurnRef: "codex-turn",
  establishingExecutionLeaseUid: "exl_predecessor",
});
const observedAt = timestampFromDate(new Date("2024-07-03T09:47:00.500Z"));

describe("pinned Codex provider terminal evidence", () => {
  test("pins one canonical minimal record and schema digest", () => {
    const evidence = encodeCodexProviderTerminalEvidence({
      providerSessionRef: binding.providerSessionRef,
      providerTurnRef: binding.providerTurnRef,
      turnStatus: "interrupted",
      completedAt: 1_720_000_000,
    });
    expect(new TextDecoder().decode(evidence)).toBe(
      '{"schema":"spaces.openai.codex-app-server/provider-terminal-evidence/v1",' +
        '"providerSessionRef":"codex-thread","providerTurnRef":"codex-turn",' +
        '"turnStatus":"interrupted","completedAt":1720000000}',
    );
    expect(Buffer.from(CODEX_PROVIDER_TERMINAL_EVIDENCE_SCHEMA_SHA256).toString("hex")).toBe(
      "7950ea8a7a43ee7faf3b97e94b8ef55d0f814c69bdc274b998fb1ec3229663b7",
    );
    expect(decodeCodexProviderTerminalEvidence(evidence)).toEqual({
      schema: "spaces.openai.codex-app-server/provider-terminal-evidence/v1",
      providerSessionRef: "codex-thread",
      providerTurnRef: "codex-turn",
      turnStatus: "interrupted",
      completedAt: 1_720_000_000,
    });
  });

  test.each([
    ["completed", AgentTurnProviderTerminalOutcome.COMPLETED],
    ["interrupted", AgentTurnProviderTerminalOutcome.CANCELLED],
    ["failed", AgentTurnProviderTerminalOutcome.FAILED],
  ] as const)("maps only the official terminal status %s", (turnStatus, outcome) => {
    const facts = codexProviderTerminalEvidenceValidator.validate({
      binding,
      observedAt,
      evidence: encodeCodexProviderTerminalEvidence({
        providerSessionRef: binding.providerSessionRef,
        providerTurnRef: binding.providerTurnRef,
        turnStatus,
        completedAt: 1_720_000_000,
      }),
    });
    expect(facts).toEqual({
      terminalSource: AgentTurnProviderTerminalSource.TERMINAL_OBSERVATION,
      outcome,
      sessionDisposition: AgentTurnProviderSessionDisposition.NOT_PROVEN_REUSABLE,
    });
  });

  test("does not infer reusable session state from exact Turn terminality", () => {
    expect(codexProviderTerminalEvidenceValidator).toMatchObject({
      validatorRef: CODEX_PROVIDER_TERMINAL_EVIDENCE_VALIDATOR_REF,
      evidenceSchemaSha256: CODEX_PROVIDER_TERMINAL_EVIDENCE_SCHEMA_SHA256,
    });
    const facts = codexProviderTerminalEvidenceValidator.validate({
      binding,
      observedAt,
      evidence: encodeCodexProviderTerminalEvidence({
        providerSessionRef: binding.providerSessionRef,
        providerTurnRef: binding.providerTurnRef,
        turnStatus: "completed",
        completedAt: 1_720_000_000,
      }),
    });
    expect(facts.sessionDisposition).toBe(
      AgentTurnProviderSessionDisposition.NOT_PROVEN_REUSABLE,
    );
  });

  test("rejects changed correlation, future completion, active status, and noncanonical JSON", () => {
    const exact = {
      providerSessionRef: binding.providerSessionRef,
      providerTurnRef: binding.providerTurnRef,
      turnStatus: "failed" as const,
      completedAt: 1_720_000_000,
    };
    expect(() => codexProviderTerminalEvidenceValidator.validate({
      binding,
      observedAt,
      evidence: encodeCodexProviderTerminalEvidence({
        ...exact,
        providerTurnRef: "codex-other-turn",
      }),
    })).toThrow("correlation");
    expect(() => codexProviderTerminalEvidenceValidator.validate({
      binding,
      observedAt: timestampFromDate(new Date("2024-07-03T09:46:39.000Z")),
      evidence: encodeCodexProviderTerminalEvidence(exact),
    })).toThrow("correlation");
    expect(() => encodeCodexProviderTerminalEvidence({
      ...exact,
      turnStatus: "inProgress" as never,
    })).toThrow("invalid");
    expect(() => decodeCodexProviderTerminalEvidence(new TextEncoder().encode(
      '{"schema":"spaces.openai.codex-app-server/provider-terminal-evidence/v1",' +
        '"providerSessionRef":"codex-thread","providerTurnRef":"codex-turn",' +
        '"turnStatus":"failed","completedAt":1720000000,' +
        '"transcript":"forbidden"}',
    ))).toThrow("noncanonical");
    expect(() => decodeCodexProviderTerminalEvidence(new TextEncoder().encode(
      '{"schema":"spaces.openai.codex-app-server/provider-terminal-evidence/v1",' +
        '"providerSessionRef":"codex-thread","providerTurnRef":"codex-turn",' +
        '"turnStatus":"failed","turnStatus":"completed","completedAt":1720000000,' +
        '"extra":false}',
    ))).toThrow("noncanonical");
  });
});
