import type { MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";
import type {
  AgentTurnProviderBinding,
  RecordAgentTurnProviderTerminalRequest,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  AgentTurnProviderSessionDisposition,
  AgentTurnProviderTerminalOutcome,
  AgentTurnProviderTerminalSource,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";

const MAXIMUM_PROVIDER_TERMINAL_EVIDENCE_BYTES = 64 * 1024;
const verifiedEvidence = Symbol("verifiedProviderTerminalEvidence");

export interface ProviderTerminalEvidenceValidationInput {
  readonly binding: AgentTurnProviderBinding;
  readonly evidence: Uint8Array;
  readonly observedAt: MessageShape<typeof TimestampSchema>;
}

export interface ProviderTerminalEvidenceFacts {
  readonly terminalSource: AgentTurnProviderTerminalSource;
  readonly outcome: AgentTurnProviderTerminalOutcome;
  readonly sessionDisposition: AgentTurnProviderSessionDisposition;
}

export interface ProviderTerminalEvidenceValidator {
  readonly validatorRef: string;
  readonly evidenceSchemaSha256: Uint8Array;
  validate(input: ProviderTerminalEvidenceValidationInput): ProviderTerminalEvidenceFacts;
}

export class ProviderTerminalEvidenceValidatorRegistry {
  readonly #validators = new Map<string, ProviderTerminalEvidenceValidator>();

  constructor(validators: readonly ProviderTerminalEvidenceValidator[] = []) {
    for (const validator of validators) {
      if (
        validator.validatorRef.length === 0 ||
        validator.evidenceSchemaSha256.byteLength !== 32 ||
        this.#validators.has(validator.validatorRef)
      ) {
        throw new Error("invalid provider terminal evidence validator registration");
      }
      this.#validators.set(validator.validatorRef, validator);
    }
  }

  require(validatorRef: string): ProviderTerminalEvidenceValidator {
    const validator = this.#validators.get(validatorRef);
    if (validator === undefined) {
      throw new Error(`provider terminal evidence validator is unavailable: ${validatorRef}`);
    }
    return validator;
  }
}

export interface VerifiedProviderTerminalEvidence {
  readonly [verifiedEvidence]: true;
  readonly request: RecordAgentTurnProviderTerminalRequest;
  readonly binding: AgentTurnProviderBinding;
  readonly harnessRef: string;
  readonly providerRef: string;
}

export function verifyProviderTerminalEvidence(
  request: RecordAgentTurnProviderTerminalRequest,
  binding: AgentTurnProviderBinding,
  harnessRef: string,
  providerRef: string,
  registry: ProviderTerminalEvidenceValidatorRegistry,
): VerifiedProviderTerminalEvidence {
  if (
    request.predecessorExecutionLeaseUid.length === 0 ||
    request.providerTurnBindingSha256.byteLength !== 32 ||
    request.evidenceSchemaSha256.byteLength !== 32 ||
    request.evidenceSha256.byteLength !== 32 ||
    request.evidence.byteLength === 0 ||
    request.evidence.byteLength > MAXIMUM_PROVIDER_TERMINAL_EVIDENCE_BYTES ||
    request.observedAt === undefined ||
    request.idempotencyKey.length === 0 ||
    harnessRef.length === 0 ||
    providerRef.length === 0
  ) {
    throw new Error("provider terminal evidence envelope is invalid");
  }
  if (
    request.terminalSource === AgentTurnProviderTerminalSource.UNSPECIFIED ||
    request.outcome === AgentTurnProviderTerminalOutcome.UNSPECIFIED ||
    request.sessionDisposition === AgentTurnProviderSessionDisposition.UNSPECIFIED
  ) {
    throw new Error("provider terminal evidence facts are incomplete");
  }
  const validator = registry.require(request.validatorRef);
  if (!bytesEqual(validator.evidenceSchemaSha256, request.evidenceSchemaSha256)) {
    throw new Error("provider terminal evidence schema is unsupported");
  }
  const evidenceSha256 = createHash("sha256").update(request.evidence).digest();
  if (!bytesEqual(evidenceSha256, request.evidenceSha256)) {
    throw new Error("provider terminal evidence digest is invalid");
  }
  const facts = validator.validate({
    binding,
    evidence: Uint8Array.from(request.evidence),
    observedAt: request.observedAt,
  });
  if (
    facts.terminalSource !== request.terminalSource ||
    facts.outcome !== request.outcome ||
    facts.sessionDisposition !== request.sessionDisposition
  ) {
    throw new Error("provider terminal evidence interpretation conflicts");
  }
  return {
    [verifiedEvidence]: true,
    request,
    binding,
    harnessRef,
    providerRef,
  };
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength &&
    left.every((value, index) => value === right[index]);
}
