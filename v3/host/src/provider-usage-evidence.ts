import { equals, type MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash } from "node:crypto";
import {
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  AgentTurnProviderBinding,
  RecordAgentTurnProviderUsageRequest,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";

const MAXIMUM_PROVIDER_USAGE_EVIDENCE_BYTES = 64 * 1024;
const verifiedEvidence = Symbol("verifiedProviderUsageEvidence");

export interface ProviderUsageEvidenceValidationInput {
  readonly binding: AgentTurnProviderBinding;
  readonly evidence: Uint8Array;
  readonly observedAt: MessageShape<typeof TimestampSchema>;
}

export interface ProviderUsageEvidenceFacts {
  readonly correctedCumulativeUsage: MessageShape<typeof TurnUsageSchema>;
  readonly providerOccurredAt: MessageShape<typeof TimestampSchema>;
}

export interface ProviderUsageEvidenceValidator {
  readonly validatorRef: string;
  readonly evidenceSchemaSha256: Uint8Array;
  validate(input: ProviderUsageEvidenceValidationInput): ProviderUsageEvidenceFacts;
}

export class ProviderUsageEvidenceValidatorRegistry {
  readonly #validators = new Map<string, ProviderUsageEvidenceValidator>();

  constructor(validators: readonly ProviderUsageEvidenceValidator[] = []) {
    for (const validator of validators) {
      if (
        validator.validatorRef.length === 0 ||
        validator.evidenceSchemaSha256.byteLength !== 32 ||
        this.#validators.has(validator.validatorRef)
      ) {
        throw new Error("invalid provider usage evidence validator registration");
      }
      this.#validators.set(validator.validatorRef, validator);
    }
  }

  require(validatorRef: string): ProviderUsageEvidenceValidator {
    const validator = this.#validators.get(validatorRef);
    if (validator === undefined) {
      throw new Error(
        `provider usage evidence validator is unavailable: ${validatorRef}`,
      );
    }
    return validator;
  }
}

export interface VerifiedProviderUsageEvidence {
  readonly [verifiedEvidence]: true;
  readonly request: RecordAgentTurnProviderUsageRequest;
  readonly binding: AgentTurnProviderBinding;
  readonly harnessRef: string;
  readonly providerRef: string;
}

export function verifyProviderUsageEvidence(
  request: RecordAgentTurnProviderUsageRequest,
  binding: AgentTurnProviderBinding,
  harnessRef: string,
  providerRef: string,
  registry: ProviderUsageEvidenceValidatorRegistry,
): VerifiedProviderUsageEvidence {
  if (
    request.turnUid.length === 0 ||
    request.providerTurnBindingSha256.byteLength !== 32 ||
    request.baseUsageRevisionCount === 0 ||
    request.correctedCumulativeUsage === undefined ||
    request.providerOccurredAt === undefined ||
    request.validatorRef.length === 0 ||
    request.evidenceSchemaSha256.byteLength !== 32 ||
    request.evidenceSha256.byteLength !== 32 ||
    request.evidence.byteLength === 0 ||
    request.evidence.byteLength > MAXIMUM_PROVIDER_USAGE_EVIDENCE_BYTES ||
    request.idempotencyKey.length === 0 ||
    harnessRef.length === 0 ||
    providerRef.length === 0
  ) {
    throw new Error("provider usage evidence envelope is invalid");
  }
  const validator = registry.require(request.validatorRef);
  if (!bytesEqual(validator.evidenceSchemaSha256, request.evidenceSchemaSha256)) {
    throw new Error("provider usage evidence schema is unsupported");
  }
  if (
    !bytesEqual(
      createHash("sha256").update(request.evidence).digest(),
      request.evidenceSha256,
    )
  ) {
    throw new Error("provider usage evidence digest is invalid");
  }
  const facts = validator.validate({
    binding,
    evidence: Uint8Array.from(request.evidence),
    observedAt: request.providerOccurredAt,
  });
  if (
    !equals(
      TurnUsageSchema,
      facts.correctedCumulativeUsage,
      request.correctedCumulativeUsage,
    ) ||
    !equals(
      TimestampSchema,
      facts.providerOccurredAt,
      request.providerOccurredAt,
    )
  ) {
    throw new Error("provider usage evidence interpretation conflicts");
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
