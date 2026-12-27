import type {
  AgentSession,
  ExecutionLease,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AgentProviderSessionPersistence,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
  AgentTurnProviderBinding,
  RecordAgentTurnProviderTerminalRequest,
  RecordAgentTurnProviderTerminalResponse,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  ProviderTerminalEvidenceValidatorRegistry,
  type VerifiedProviderTerminalEvidence,
  verifyProviderTerminalEvidence,
} from "./provider-terminal-evidence.ts";
import type { InstalledProviderRef } from "../../shared/ts/installed-provider-seal.ts";

export interface ProviderTurnCleanupLedger {
  findExecutionLease(executionLeaseUid: string): {
    readonly lease: ExecutionLease;
    readonly state: ExecutionLeaseState;
  } | undefined;
  findAgentTurnProviderBinding(turnUid: string): AgentTurnProviderBinding | undefined;
  findAgentSession(agentSessionUid: string): AgentSession | undefined;
  findExecutionLeaseWorkerGenerationSeal?(executionLeaseUid: string): {
    readonly workerGeneration: bigint;
    readonly provider?: InstalledProviderRef;
    readonly seal?: Uint8Array;
    readonly sealSha256?: Uint8Array;
  } | undefined;
  findAgentTurnProviderTerminalResponse?(
    turnUid: string,
    predecessorExecutionLeaseUid: string,
    idempotencyKey: string,
  ): RecordAgentTurnProviderTerminalResponse | undefined;
  recordAgentTurnProviderTerminal(
    evidence: VerifiedProviderTerminalEvidence,
  ): RecordAgentTurnProviderTerminalResponse;
}

/**
 * Transport-neutral authenticated cleanup service handler. Its caller owns component
 * authentication; this handler derives every provider binding from durable predecessor truth.
 */
export class HostProviderTurnCleanupService {
  readonly #ledger: ProviderTurnCleanupLedger;
  readonly #validators: ProviderTerminalEvidenceValidatorRegistry;

  constructor(
    ledger: ProviderTurnCleanupLedger,
    validators: ProviderTerminalEvidenceValidatorRegistry,
  ) {
    this.#ledger = ledger;
    this.#validators = validators;
  }

  recordAgentTurnProviderTerminal(
    request: RecordAgentTurnProviderTerminalRequest,
  ): RecordAgentTurnProviderTerminalResponse {
    const predecessor = this.#ledger.findExecutionLease(
      request.predecessorExecutionLeaseUid,
    );
    const turnUid = predecessor?.lease.turnUid;
    if (turnUid === undefined || turnUid.length === 0) {
      throw new Error("provider cleanup predecessor is unavailable");
    }
    const binding = this.#ledger.findAgentTurnProviderBinding(turnUid);
    if (
      binding === undefined ||
      binding.establishingExecutionLeaseUid !== request.predecessorExecutionLeaseUid
    ) {
      throw new Error("provider cleanup binding is unavailable");
    }
    const session = this.#ledger.findAgentSession(binding.agentSessionUid);
    if (
      session === undefined ||
      session.providerSessionRef !== binding.providerSessionRef ||
      session.providerSessionPersistence !== AgentProviderSessionPersistence.PERSISTENT ||
      binding.providerSessionPersistence !== AgentProviderSessionPersistence.PERSISTENT ||
      session.providerStateRef === undefined ||
      session.providerStateRef.length === 0 ||
      binding.providerStateRef !== session.providerStateRef ||
      session.harnessRef.length === 0 ||
      session.providerRef.length === 0
    ) {
      throw new Error("provider cleanup session is unavailable");
    }
    return this.#ledger.recordAgentTurnProviderTerminal(
      verifyProviderTerminalEvidence(
        request,
        binding,
        session.harnessRef,
        session.providerRef,
        this.#validators,
      ),
    );
  }
}
