import { createHash } from "node:crypto";
import {
  AgentProviderSessionPersistence,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  AgentSession,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentTurnProviderBindingSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import type {
  AgentTurnProviderBinding,
  RecordAgentTurnProviderUsageRequest,
  RecordAgentTurnProviderUsageResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  ProviderUsageEvidenceValidatorRegistry,
  type VerifiedProviderUsageEvidence,
  verifyProviderUsageEvidence,
} from "./provider-usage-evidence.ts";

export interface ProviderUsageReconciliationLedger {
  findAgentTurnProviderBinding(turnUid: string): AgentTurnProviderBinding | undefined;
  findAgentSession(agentSessionUid: string): AgentSession | undefined;
  recordAgentTurnProviderUsage(
    evidence: VerifiedProviderUsageEvidence,
  ): RecordAgentTurnProviderUsageResponse;
}

/**
 * Transport-neutral authenticated provider-usage handler. The component transport owns
 * authentication; this handler derives provider ownership from durable Turn/session truth.
 */
export class HostProviderUsageReconciliationService {
  readonly #ledger: ProviderUsageReconciliationLedger;
  readonly #validators: ProviderUsageEvidenceValidatorRegistry;

  constructor(
    ledger: ProviderUsageReconciliationLedger,
    validators: ProviderUsageEvidenceValidatorRegistry,
  ) {
    this.#ledger = ledger;
    this.#validators = validators;
  }

  recordAgentTurnProviderUsage(
    request: RecordAgentTurnProviderUsageRequest,
  ): RecordAgentTurnProviderUsageResponse {
    const binding = this.#ledger.findAgentTurnProviderBinding(request.turnUid);
    if (
      binding === undefined ||
      binding.turnUid !== request.turnUid ||
      !bytesEqual(
        createHash("sha256")
          .update(canonicalProtoBytes(AgentTurnProviderBindingSchema, binding))
          .digest(),
        request.providerTurnBindingSha256,
      )
    ) {
      throw new Error("provider usage binding is unavailable");
    }
    const session = this.#ledger.findAgentSession(binding.agentSessionUid);
    if (
      session === undefined ||
      session.providerSessionRef !== binding.providerSessionRef ||
      session.providerSessionPersistence !==
        AgentProviderSessionPersistence.PERSISTENT ||
      binding.providerSessionPersistence !==
        AgentProviderSessionPersistence.PERSISTENT ||
      session.providerStateRef === undefined ||
      session.providerStateRef.length === 0 ||
      binding.providerStateRef !== session.providerStateRef ||
      session.harnessRef.length === 0 ||
      session.providerRef.length === 0
    ) {
      throw new Error("provider usage session is unavailable");
    }
    return this.#ledger.recordAgentTurnProviderUsage(
      verifyProviderUsageEvidence(
        request,
        binding,
        session.harnessRef,
        session.providerRef,
        this.#validators,
      ),
    );
  }
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength &&
    left.every((value, index) => value === right[index]);
}
