import {
  AgentTurnProviderSessionDisposition,
  AgentTurnProviderTerminalOutcome,
  AgentTurnProviderTerminalSource,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  CODEX_PROVIDER_TERMINAL_EVIDENCE_SCHEMA_SHA256,
  CODEX_PROVIDER_TERMINAL_EVIDENCE_VALIDATOR_REF,
  decodeCodexProviderTerminalEvidence,
} from "../../shared/ts/codex-provider-terminal-evidence.ts";
import type {
  ProviderTerminalEvidenceValidationInput,
  ProviderTerminalEvidenceValidator,
} from "./provider-terminal-evidence.ts";
import {
  ProviderTerminalEvidenceValidatorRegistry,
} from "./provider-terminal-evidence.ts";

export const codexProviderTerminalEvidenceValidator:
  ProviderTerminalEvidenceValidator = Object.freeze({
    validatorRef: CODEX_PROVIDER_TERMINAL_EVIDENCE_VALIDATOR_REF,
    evidenceSchemaSha256: CODEX_PROVIDER_TERMINAL_EVIDENCE_SCHEMA_SHA256,
    validate(input: ProviderTerminalEvidenceValidationInput) {
      const evidence = decodeCodexProviderTerminalEvidence(input.evidence);
      if (
        evidence.providerSessionRef !== input.binding.providerSessionRef ||
        evidence.providerTurnRef !== input.binding.providerTurnRef ||
        input.observedAt.seconds < BigInt(evidence.completedAt) ||
        input.observedAt.seconds < 0n ||
        input.observedAt.nanos < 0 ||
        input.observedAt.nanos >= 1_000_000_000
      ) {
        throw new Error("Codex provider terminal evidence correlation is invalid");
      }
      const outcome = evidence.turnStatus === "completed"
        ? AgentTurnProviderTerminalOutcome.COMPLETED
        : evidence.turnStatus === "interrupted"
        ? AgentTurnProviderTerminalOutcome.CANCELLED
        : AgentTurnProviderTerminalOutcome.FAILED;
      return {
        terminalSource: AgentTurnProviderTerminalSource.TERMINAL_OBSERVATION,
        outcome,
        // thread/read establishes exact Turn terminality, not readiness for a later Turn.
        sessionDisposition: AgentTurnProviderSessionDisposition.NOT_PROVEN_REUSABLE,
      };
    },
  });

export function createProductionProviderTerminalEvidenceValidatorRegistry():
  ProviderTerminalEvidenceValidatorRegistry {
  return new ProviderTerminalEvidenceValidatorRegistry([
    codexProviderTerminalEvidenceValidator,
  ]);
}
