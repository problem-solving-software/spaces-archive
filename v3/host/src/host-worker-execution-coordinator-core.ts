import {
type MessageShape
} from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import type {
AnswerAskRequest,
AnswerAskResponse,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import type {
RevokeAutonomySessionRequest,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
import type { ExecutionLease } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
ExecutionLeaseState
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
RevokeGrantRequest,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import {
type RevokeExecutionLeaseRequest
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
type AutonomyGenerationTeardownReceipt,
type BudgetConsumedLeaseSupersessionControl,
type BudgetPreconsumeGenerationTeardownReceipt,
type DurableAgentTurnAskAnswerActor,
type DurableAutonomySessionEndResult,
type DurableGrantExpiryResult,
type DurableGrantRevocationResult,
type DurableSpaceLedgerRepository,
type DurableWorkActor,
type ExecutionLeaseInterruptionResult,
type GrantExpiryGenerationTeardownReceipt,
type GrantGenerationTeardownReceipt,
type RecoverySuccessorPendingGenerationTeardown
} from "./durable-space-ledger.ts";


import * as authority from "./host-worker-authority-cutoffs.ts";
import * as expiry from "./host-worker-authority-expiry.ts";
import * as generation from "./host-worker-authority-generation-teardown.ts";
import * as budget from "./host-worker-budget-cutoffs.ts";
import * as asks from "./host-worker-execution-asks.ts";
import * as cancellation from "./host-worker-execution-cancellation.ts";
import {
HostWorkerExecutionError,
isHostWorkerAgentTurnAskRuntime,
type HostWorkerCancellationOptions,
type HostWorkerExecutionCoordinatorOptions,
type HostWorkerExecutionResult,
type HostWorkerInterruptedResult,
type WorkerRelay,
} from "./host-worker-execution-contracts.ts";
import * as exchange from "./host-worker-execution-exchange.ts";
import * as recovery from "./host-worker-execution-recovery.ts";
import { coordinatorState,initializeCoordinatorState } from "./host-worker-execution-state.ts";
import * as utilities from "./host-worker-execution-utilities.ts";
import * as cleanup from "./host-worker-force-cleanup.ts";
import * as successor from "./host-worker-successor-teardown.ts";

export class HostWorkerExecutionCoordinator {
  #intelligenceCancellationDelivery:
    | ((turnUid: string, reasonRef: "accounting_cap_exceeded" | "budget_replanned") => void)
    | undefined;
  constructor(
    ledger: DurableSpaceLedgerRepository,
    relay: WorkerRelay,
    options: HostWorkerExecutionCoordinatorOptions = {},
  ) {
    const maximumFrameBytes = utilities.positiveBound(options.maximumFrameBytes);
    const scheduler = options.scheduler ?? utilities.defaultDeadlineScheduler(
      () => ledger.trustedNow(),
    );
    const interruptionGraceMs = utilities.interruptionGrace(options.interruptionGraceMs);
    const forceRetryMs = utilities.forceRetry(options.forceRetryMs);
    if (
      options.agentTurnAskRuntime !== undefined &&
      !isHostWorkerAgentTurnAskRuntime(options.agentTurnAskRuntime)
    ) {
      throw new HostWorkerExecutionError("INVALID_AGENT_TURN_ASK_RUNTIME");
    }
    initializeCoordinatorState(this, {
      ledger,
      relay,
      maximumFrameBytes,
      scheduler,
      interruptionGraceMs,
      forceRetryMs,
      agentTurnAskRuntime: options.agentTurnAskRuntime,
      activeExecutions: new Map(),
      activeAgentTurnAsks: new Map(),
      accountingPreconsumeTeardowns: new Map(),
      autonomyGenerationTeardowns: new Map(),
      grantGenerationTeardowns: new Map(),
      grantExpiryGenerationTeardowns: new Map(),
      recoverySuccessorGenerationTeardowns: new Map(),
      authorityExpiryLoop: undefined,
      pendingInterruptionRecovery: undefined,
    });
  }

  supportsAgentTurnAsks(): boolean {
    return coordinatorState(this).agentTurnAskRuntime !== undefined;
  }

  coordinatesRepository(repository: DurableSpaceLedgerRepository): boolean {
    return coordinatorState(this).ledger === repository;
  }

  setIntelligenceCancellationDelivery(
    delivery: (turnUid: string, reasonRef: "accounting_cap_exceeded" | "budget_replanned") => void,
  ): void {
    this.#intelligenceCancellationDelivery = delivery;
  }

  /**
   * Reports whether this coordinator currently holds the live execution slot
   * for an Ask. Only the holding coordinator can finalize that Ask, so a
   * multiplexer routes a public answer by this predicate.
   */
  ownsAgentTurnAsk(askUid: string): boolean {
    return coordinatorState(this).activeAgentTurnAsks.has(askUid);
  }

startAuthorityExpiryOwnership(): void {
    return expiry.startAuthorityExpiryOwnership(this);
  }

rearmAuthorityExpiryDeadline(): void {
    return expiry.rearmAuthorityExpiryDeadline(this);
  }

authorityExpiryOwnershipFailure(): Promise<void> | undefined {
    return expiry.authorityExpiryOwnershipFailure(this);
  }

async stopAuthorityExpiryOwnership(): Promise<void> {
    return expiry.stopAuthorityExpiryOwnership(this);
  }

async recoverLostAgentTurnAsksBeforePresence(): Promise<number> {
    return asks.recoverLostAgentTurnAsksBeforePresence(this);
  }

recoverPendingInterruptions(): number {
    return recovery.recoverPendingInterruptions(this);
  }

async recoverPendingInterruptionsUntilSettled(): Promise<number> {
    return recovery.recoverPendingInterruptionsUntilSettled(this);
  }

async answerAsk(
    request: AnswerAskRequest,
    actor: DurableAgentTurnAskAnswerActor,
    signal: AbortSignal,
  ): Promise<AnswerAskResponse> {
    return asks.answerAsk(this, request, actor, signal);
  }

async execute(leaseFrame: Uint8Array): Promise<HostWorkerExecutionResult> {
    return exchange.execute(this, leaseFrame);
  }

budgetConsumedLeaseSupersessionControl(
    executionLeaseUid: string,
    forceAt: MessageShape<typeof TimestampSchema> = utilities.timestampFromDate(
      new Date(coordinatorState(this).scheduler.now().getTime() + coordinatorState(this).interruptionGraceMs),
    ),
  ): BudgetConsumedLeaseSupersessionControl {
    return budget.budgetConsumedLeaseSupersessionControl(this, executionLeaseUid, forceAt);
  }

adoptBudgetConsumedLeaseSupersession(
    executionLeaseUid: string,
  ): void {
    return budget.adoptBudgetConsumedLeaseSupersession(this, executionLeaseUid);
  }

async interruptBudgetConsumedLeaseSupersession(
    executionLeaseUid: string,
  ): Promise<HostWorkerInterruptedResult> {
    return budget.interruptBudgetConsumedLeaseSupersession(this, executionLeaseUid);
  }

adoptAccountingCapSiblingSuspension(
    executionLeaseUid: string,
  ): void {
    return budget.adoptAccountingCapSiblingSuspension(this, executionLeaseUid);
  }

async interruptAccountingCapSiblingSuspension(
    executionLeaseUid: string,
  ): Promise<HostWorkerInterruptedResult> {
    return budget.interruptAccountingCapSiblingSuspension(this, executionLeaseUid);
  }

readonly deliverAccountingCapSiblingSuspension = (
  targetUid: string,
  targetLane: ExecutionLeaseState | "intelligence",
  reasonRef?: "accounting_cap_exceeded" | "budget_replanned",
): void => {
  if (targetLane === "intelligence") {
    if (reasonRef === undefined || this.#intelligenceCancellationDelivery === undefined) {
      throw new HostWorkerExecutionError("INTELLIGENCE_CANCELLATION_DELIVERY_UNAVAILABLE");
    }
    this.#intelligenceCancellationDelivery(targetUid, reasonRef);
    return;
  }
  if (targetLane === ExecutionLeaseState.CONSUMED) {
    void this.interruptAccountingCapSiblingSuspension(targetUid)
      .catch(() => {
        // Durable pending suspension remains authoritative for retry.
      });
    return;
  }
  void this.teardownAccountingCapIssuedSiblingGeneration(targetUid)
    .catch(() => {
      // The exact native teardown request remains durable for retry.
    });
};

async teardownAccountingCapIssuedSiblingGeneration(
    executionLeaseUid: string,
  ): Promise<BudgetPreconsumeGenerationTeardownReceipt> {
    return budget.teardownAccountingCapIssuedSiblingGeneration(this, executionLeaseUid);
  }

async teardownAutonomyIssuedGeneration(
    executionLeaseUid: string,
  ): Promise<AutonomyGenerationTeardownReceipt> {
    return generation.teardownAutonomyIssuedGeneration(this, executionLeaseUid);
  }

async teardownGrantIssuedGeneration(
    executionLeaseUid: string,
  ): Promise<GrantGenerationTeardownReceipt> {
    return generation.teardownGrantIssuedGeneration(this, executionLeaseUid);
  }

async teardownGrantExpiryIssuedGeneration(
    executionLeaseUid: string,
  ): Promise<GrantExpiryGenerationTeardownReceipt> {
    return generation.teardownGrantExpiryIssuedGeneration(this, executionLeaseUid);
  }

expireGrantAuthority(): DurableGrantExpiryResult {
    return authority.expireGrantAuthority(this);
  }

adoptGrantExpiry(result: DurableGrantExpiryResult): void {
    return authority.adoptGrantExpiry(this, result);
  }

adoptGrantRevocation(result: DurableGrantRevocationResult): void {
    return authority.adoptGrantRevocation(this, result);
  }

adoptAutonomySessionEnd(result: DurableAutonomySessionEndResult): void {
    return authority.adoptAutonomySessionEnd(this, result);
  }

async deliverGrantExpiry(
    result: DurableGrantExpiryResult,
  ): Promise<readonly PromiseSettledResult<unknown>[]> {
    return authority.deliverGrantExpiry(this, result);
  }

revokeGrant(
    request: RevokeGrantRequest,
    actor: DurableWorkActor,
  ): DurableGrantRevocationResult {
    return authority.revokeGrant(this, request, actor);
  }

async deliverGrantRevocation(
    result: DurableGrantRevocationResult,
  ): Promise<readonly PromiseSettledResult<unknown>[]> {
    return authority.deliverGrantRevocation(this, result);
  }

endAutonomySession(
    request: RevokeAutonomySessionRequest,
    actorPrincipalUid: string,
    actorParticipantUid: string,
  ): DurableAutonomySessionEndResult {
    return authority.endAutonomySession(this, request, actorPrincipalUid, actorParticipantUid);
  }

async deliverAutonomySessionEnd(
    result: DurableAutonomySessionEndResult,
  ): Promise<readonly PromiseSettledResult<unknown>[]> {
    return authority.deliverAutonomySessionEnd(this, result);
  }

async interruptAgentTurn(
    request: RevokeExecutionLeaseRequest,
    state: ExecutionLeaseState.REVOKED | ExecutionLeaseState.EXPIRED,
    forceAt: MessageShape<typeof TimestampSchema>,
    options: HostWorkerCancellationOptions = {},
  ): Promise<ExecutionLeaseInterruptionResult> {
    return cancellation.interruptAgentTurn(this, request, state, forceAt, options);
  }

async cancelAgentTurn(
    request: RevokeExecutionLeaseRequest,
    state: ExecutionLeaseState.REVOKED | ExecutionLeaseState.EXPIRED =
      ExecutionLeaseState.REVOKED,
    options: HostWorkerCancellationOptions = {},
  ): Promise<HostWorkerExecutionResult> {
    return cancellation.cancelAgentTurn(this, request, state, options);
  }

async confirmRecoverySuccessorPendingGenerationTeardown(
    successorExecutionLeaseUid: string,
    generation: bigint,
    state: ExecutionLeaseState.REVOKED | ExecutionLeaseState.EXPIRED,
  ): Promise<RecoverySuccessorPendingGenerationTeardown> {
    return successor.confirmRecoverySuccessorPendingGenerationTeardown(this, successorExecutionLeaseUid, generation, state);
  }

async issueBudgetInvalidatedAgentTurnReplacement(
    replacement: ExecutionLease,
    teardownIdempotencyKey: string,
  ): Promise<ExecutionLease> {
    return successor.issueBudgetInvalidatedAgentTurnReplacement(this, replacement, teardownIdempotencyKey);
  }

withdrawInterruptedGenerationForSupervisorCleanup(
    executionLeaseUid: string,
    generation: bigint,
  ): void {
    return cleanup.withdrawInterruptedGenerationForSupervisorCleanup(this, executionLeaseUid, generation);
  }

async forceInterruptedGenerationForSupervisorCleanup(
    executionLeaseUid: string,
    generation: bigint,
  ): Promise<HostWorkerInterruptedResult> {
    return cleanup.forceInterruptedGenerationForSupervisorCleanup(this, executionLeaseUid, generation);
  }
}
