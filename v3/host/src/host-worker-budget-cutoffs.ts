import {
type MessageShape
} from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
ExecutionLeaseState
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
ExecutionLeaseInterruptionSchema,
WorkerLeaseExchangeRequestSchema
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
type BudgetConsumedLeaseSupersessionControl,
type BudgetPreconsumeGenerationTeardownReceipt
} from "./durable-space-ledger.ts";
import type {
VerifiedWorkerGenerationTeardown
} from "./native-host-worker-relay.ts";


import * as cancellation from "./host-worker-execution-cancellation.ts";
import {
HostWorkerExecutionError,
type HostWorkerInterruptedResult
} from "./host-worker-execution-contracts.ts";
import {
coordinatorState,
type CoordinatorOwner
} from "./host-worker-execution-state.ts";
import * as utilities from "./host-worker-execution-utilities.ts";
import * as cleanup from "./host-worker-force-cleanup.ts";

export function budgetConsumedLeaseSupersessionControl(owner: CoordinatorOwner,
    executionLeaseUid: string,
    forceAt: MessageShape<typeof TimestampSchema>,
  ): BudgetConsumedLeaseSupersessionControl {
  const context = coordinatorState(owner);
    const active = context.activeExecutions.get(executionLeaseUid);
    if (
      active === undefined ||
      active.interruptionCommitted ||
      active.executionSettled
    ) {
      throw new HostWorkerExecutionError("WORKER_EXECUTION_NOT_ACTIVE");
    }
    return {
      executionLeaseUid,
      workerGeneration: active.generation,
      forceAt,
    };
  }

export function adoptBudgetConsumedLeaseSupersession(owner: CoordinatorOwner,
    executionLeaseUid: string,
  ): void {
  const context = coordinatorState(owner);
    const active = context.activeExecutions.get(executionLeaseUid);
    const supersession = context.ledger.findBudgetConsumedLeaseSupersession(
      executionLeaseUid,
    );
    if (
      active === undefined ||
      supersession === undefined ||
      supersession.finalization !== undefined ||
      supersession.workerGeneration !== active.generation
    ) {
      throw new HostWorkerExecutionError(
        "WORKER_BUDGET_SUPERSESSION_NOT_ACTIVE",
      );
    }
    if (active.interruptionCommitted) {
      if (
        active.interruptionKind !== "budget" ||
        active.interruptionSha256 === undefined ||
        !utilities.equalBytes(
          active.interruptionSha256,
          supersession.interruptionSha256,
        )
      ) {
        throw new HostWorkerExecutionError(
          "WORKER_BUDGET_SUPERSESSION_CONFLICT",
        );
      }
    } else {
      active.interruptionKind = "budget";
      active.interruptionCommitted = true;
      active.interruptionSha256 = utilities.copy(supersession.interruptionSha256);
      active.deadlineAbort?.abort();
      delete active.deadlineAbort;
      active.agentTurnAsk?.deadlineAbort?.abort();
      if (active.agentTurnAsk !== undefined) {
        delete active.agentTurnAsk.deadlineAbort;
      }
      cleanup.armForceDeadline(owner,
        active,
        executionLeaseUid,
        supersession.interruption.forceAt,
      );
    }
  }

export async function interruptBudgetConsumedLeaseSupersession(owner: CoordinatorOwner,
    executionLeaseUid: string,
  ): Promise<HostWorkerInterruptedResult> {
  const context = coordinatorState(owner);
    owner.adoptBudgetConsumedLeaseSupersession(executionLeaseUid);
    const active = context.activeExecutions.get(executionLeaseUid)!;
    const supersession = context.ledger.findBudgetConsumedLeaseSupersession(
      executionLeaseUid,
    )!;
    try {
      const acknowledgementFrame = await context.relay.interrupt(
        active.generation,
        utilities.boundedCanonical(
          ExecutionLeaseInterruptionSchema,
          supersession.interruption,
          context.maximumFrameBytes,
        ),
      );
      const exchangeRequest = utilities.decodeCanonical(
        WorkerLeaseExchangeRequestSchema,
        acknowledgementFrame,
        context.maximumFrameBytes,
        "INVALID_WORKER_EXCHANGE_REQUEST",
      );
      if (
        exchangeRequest.request.case !== "acknowledgeInterruption" ||
        exchangeRequest.request.value.executionLeaseUid !==
          executionLeaseUid
      ) {
        throw new HostWorkerExecutionError(
          "INVALID_WORKER_INTERRUPTION_ACK",
        );
      }
      return await cancellation.finalizeInterruption(owner,
        active,
        exchangeRequest.request.value,
      );
    } catch (error) {
      throw new HostWorkerExecutionError(
        "WORKER_BUDGET_SUPERSESSION_DELIVERY_FAILED",
        { cause: error },
      );
    }
  }

export function adoptAccountingCapSiblingSuspension(owner: CoordinatorOwner,
    executionLeaseUid: string,
  ): void {
  const context = coordinatorState(owner);
    const active = context.activeExecutions.get(executionLeaseUid);
    const suspension = context.ledger.findAccountingCapSiblingSuspension(
      executionLeaseUid,
    );
    if (
      active === undefined ||
      suspension === undefined ||
      suspension.priorLeaseState !== ExecutionLeaseState.CONSUMED ||
      suspension.workerGeneration === undefined ||
      suspension.interruption === undefined ||
      suspension.interruptionSha256 === undefined ||
      suspension.finalization !== undefined ||
      suspension.workerGeneration !== active.generation
    ) {
      throw new HostWorkerExecutionError(
        "WORKER_ACCOUNTING_SUSPENSION_NOT_ACTIVE",
      );
    }
    if (active.interruptionCommitted) {
      if (
        active.interruptionKind !== "accounting" ||
        active.interruptionSha256 === undefined ||
        !utilities.equalBytes(
          active.interruptionSha256,
          suspension.interruptionSha256,
        )
      ) {
        throw new HostWorkerExecutionError(
          "WORKER_ACCOUNTING_SUSPENSION_CONFLICT",
        );
      }
    } else {
      active.interruptionKind = "accounting";
      active.interruptionCommitted = true;
      active.interruptionSha256 = utilities.copy(suspension.interruptionSha256);
      active.deadlineAbort?.abort();
      delete active.deadlineAbort;
      active.agentTurnAsk?.deadlineAbort?.abort();
      if (active.agentTurnAsk !== undefined) {
        delete active.agentTurnAsk.deadlineAbort;
      }
      cleanup.armForceDeadline(owner,
        active,
        executionLeaseUid,
        suspension.interruption.forceAt,
      );
    }
  }

export async function interruptAccountingCapSiblingSuspension(owner: CoordinatorOwner,
    executionLeaseUid: string,
  ): Promise<HostWorkerInterruptedResult> {
  const context = coordinatorState(owner);
    owner.adoptAccountingCapSiblingSuspension(executionLeaseUid);
    const active = context.activeExecutions.get(executionLeaseUid)!;
    const suspension = context.ledger.findAccountingCapSiblingSuspension(
      executionLeaseUid,
    )!;
    const interruption = suspension.interruption;
    if (interruption === undefined) {
      throw new HostWorkerExecutionError(
        "WORKER_ACCOUNTING_SUSPENSION_NOT_ACTIVE",
      );
    }
    try {
      const acknowledgementFrame = await context.relay.interrupt(
        active.generation,
        utilities.boundedCanonical(
          ExecutionLeaseInterruptionSchema,
          interruption,
          context.maximumFrameBytes,
        ),
      );
      const exchangeRequest = utilities.decodeCanonical(
        WorkerLeaseExchangeRequestSchema,
        acknowledgementFrame,
        context.maximumFrameBytes,
        "INVALID_WORKER_EXCHANGE_REQUEST",
      );
      if (
        exchangeRequest.request.case !== "acknowledgeInterruption" ||
        exchangeRequest.request.value.executionLeaseUid !==
          executionLeaseUid
      ) {
        throw new HostWorkerExecutionError(
          "INVALID_WORKER_INTERRUPTION_ACK",
        );
      }
      return await cancellation.finalizeInterruption(owner,
        active,
        exchangeRequest.request.value,
      );
    } catch (error) {
      throw new HostWorkerExecutionError(
        "WORKER_ACCOUNTING_SUSPENSION_DELIVERY_FAILED",
        { cause: error },
      );
    }
  }

export async function teardownAccountingCapIssuedSiblingGeneration(owner: CoordinatorOwner,
    executionLeaseUid: string,
  ): Promise<BudgetPreconsumeGenerationTeardownReceipt> {
  const context = coordinatorState(owner);
    const existing = context.accountingPreconsumeTeardowns.get(
      executionLeaseUid,
    );
    if (existing !== undefined) return existing;
    const attempt = (async () => {
      const suspension = context.ledger.findAccountingCapSiblingSuspension(
        executionLeaseUid,
      );
      const teardown = context.ledger.findBudgetPreconsumeGenerationTeardown(
        executionLeaseUid,
      );
      if (
        suspension?.priorLeaseState !== ExecutionLeaseState.ISSUED ||
        teardown === undefined ||
        suspension.pendingGenerationTeardown === undefined
      ) {
        throw new HostWorkerExecutionError(
          "WORKER_ACCOUNTING_PRECONSUME_TEARDOWN_MISSING",
        );
      }
      if (teardown.receipt !== undefined) return teardown.receipt;
      const generation = teardown.request.workerGeneration;
      const active = context.activeExecutions.get(executionLeaseUid);
      if (active !== undefined && active.generation !== generation) {
        throw new HostWorkerExecutionError(
          "WORKER_ACCOUNTING_PRECONSUME_GENERATION_MISMATCH",
        );
      }
      const teardownGeneration = context.relay.teardownGeneration ??
        context.relay.teardownRecoverySuccessor;
      if (teardownGeneration === undefined) {
        throw new HostWorkerExecutionError(
          "WORKER_ACCOUNTING_PRECONSUME_TEARDOWN_UNAVAILABLE",
        );
      }
      if (active !== undefined) {
        active.preconsumeCancellationState = ExecutionLeaseState.REVOKED;
      }
      let proof: VerifiedWorkerGenerationTeardown;
      try {
        proof = await teardownGeneration.call(
          context.relay,
          generation,
          Uint8Array.from(teardown.request.requestSha256),
        );
      } catch (error) {
        throw new HostWorkerExecutionError(
          "WORKER_ACCOUNTING_PRECONSUME_TEARDOWN_PROOF_UNAVAILABLE",
          { cause: error },
        );
      }
      let receipt: BudgetPreconsumeGenerationTeardownReceipt;
      try {
        receipt = context.ledger.confirmBudgetPreconsumeGenerationTeardown(
          executionLeaseUid,
          proof,
          context.scheduler.now(),
        );
      } catch (error) {
        throw new HostWorkerExecutionError(
          "WORKER_ACCOUNTING_PRECONSUME_TEARDOWN_CONFIRMATION_FAILED",
          { cause: error },
        );
      }
      if (active !== undefined) {
        active.preconsumeCleanupConfirmed = true;
      }
      return receipt;
    })();
    context.accountingPreconsumeTeardowns.set(executionLeaseUid, attempt);
    try {
      return await attempt;
    } finally {
      if (
        context.accountingPreconsumeTeardowns.get(executionLeaseUid) ===
          attempt
      ) {
        context.accountingPreconsumeTeardowns.delete(executionLeaseUid);
      }
    }
  }
