import type { RevokeExecutionGrantRequest } from "../../sdk/ts/src/gen/spaces/v1/harness_permission_service_pb.ts";
import type { DurablePrincipalAuthorizationCoordinator } from "./principal-authorization-coordinator.ts";
import {
create,
type MessageShape
} from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import type {
RevokeAutonomySessionRequest,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
import {
ExecutionLeaseState
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import type {
RevokeGrantRequest,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import {
RevokeExecutionLeaseRequestSchema
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
type DurableAutonomySessionEndResult,
type DurableGrantExpiryResult,
type DurableGrantRevocationResult,
type DurableWorkActor,
type ExecutionLeaseInterruptionResult
} from "./durable-space-ledger.ts";


import {
HostWorkerExecutionError
} from "./host-worker-execution-contracts.ts";
import {
coordinatorState,
type ActiveExecution,
type CoordinatorOwner
} from "./host-worker-execution-state.ts";
import * as utilities from "./host-worker-execution-utilities.ts";
import * as cleanup from "./host-worker-force-cleanup.ts";

export function adoptTerminalCutoffs(owner: CoordinatorOwner,
    cutoffs: readonly ExecutionLeaseInterruptionResult[],
    allowedReasonRefs: ReadonlySet<
      "lease_expired" | "grant_revoked" | "autonomy_stopped"
    >,
    errorPrefix: "WORKER_GRANT" | "WORKER_AUTONOMY",
  ): void {
  const context = coordinatorState(owner);
    const candidates: Array<{
      readonly active: ActiveExecution;
      readonly executionLeaseUid: string;
      readonly forceAt: MessageShape<typeof TimestampSchema>;
      readonly interruptionSha256: Uint8Array;
      readonly alreadyAdopted: boolean;
    }> = [];
    for (const cutoff of cutoffs) {
      if (
        cutoff.completionWon ||
        cutoff.issuedBeforeConsume ||
        !cutoff.deliveryRequired
      ) {
        continue;
      }
      const lease = cutoff.revocation.lease;
      const interruption = cutoff.interruption;
      const interruptionSha256 = cutoff.interruptionSha256;
      const reasonRef = interruption?.reasonRef;
      const expectedState = reasonRef === "lease_expired"
        ? ExecutionLeaseState.EXPIRED
        : ExecutionLeaseState.REVOKED;
      const active = lease === undefined
        ? undefined
        : context.activeExecutions.get(lease.executionLeaseUid);
      if (
        lease === undefined ||
        interruption === undefined ||
        interruption.forceAt === undefined ||
        (
          reasonRef !== "lease_expired" &&
          reasonRef !== "grant_revoked" &&
          reasonRef !== "autonomy_stopped"
        ) ||
        !allowedReasonRefs.has(reasonRef) ||
        interruption.state !== expectedState ||
        cutoff.revocation.state !== expectedState ||
        interruptionSha256 === undefined ||
        active === undefined ||
        active.generation !== interruption.workerGeneration
      ) {
        throw new HostWorkerExecutionError(
          `${errorPrefix}_INTERRUPTION_NOT_ACTIVE`,
        );
      }
      if (active.interruptionCommitted) {
        if (
          active.interruptionKind !== "terminal" ||
          active.interruptionSha256 === undefined ||
          !utilities.equalBytes(active.interruptionSha256, interruptionSha256)
        ) {
          throw new HostWorkerExecutionError(
            `${errorPrefix}_INTERRUPTION_CONFLICT`,
          );
        }
      } else if (active.executionSettled) {
        throw new HostWorkerExecutionError(
          `${errorPrefix}_INTERRUPTION_NOT_ACTIVE`,
        );
      }
      candidates.push({
        active,
        executionLeaseUid: lease.executionLeaseUid,
        forceAt: interruption.forceAt,
        interruptionSha256,
        alreadyAdopted: active.interruptionCommitted,
      });
    }
    for (const candidate of candidates) {
      if (candidate.alreadyAdopted) continue;
      const { active } = candidate;
      active.interruptionKind = "terminal";
      active.interruptionCommitted = true;
      active.interruptionSha256 = utilities.copy(candidate.interruptionSha256);
      active.deadlineAbort?.abort();
      delete active.deadlineAbort;
      active.agentTurnAsk?.deadlineAbort?.abort();
      if (active.agentTurnAsk !== undefined) {
        delete active.agentTurnAsk.deadlineAbort;
      }
      cleanup.armForceDeadline(owner,
        active,
        candidate.executionLeaseUid,
        candidate.forceAt,
      );
    }
  }

export function expireGrantAuthority(owner: CoordinatorOwner): DurableGrantExpiryResult {
  const context = coordinatorState(owner);
    const now = context.scheduler.now();
    const result = context.ledger.materializeExpiredGrantAuthority(
      utilities.timestampFromDate(
        new Date(now.getTime() + context.interruptionGraceMs),
      ),
      now,
    );
    owner.adoptGrantExpiry(result);
    return result;
  }

export function adoptGrantExpiry(owner: CoordinatorOwner, result: DurableGrantExpiryResult): void {
    adoptTerminalCutoffs(owner,
      result.leaseCutoffs,
      new Set(["lease_expired"]),
      "WORKER_GRANT",
    );
  }

export function adoptGrantRevocation(owner: CoordinatorOwner, result: DurableGrantRevocationResult): void {
    if (result.precedingExpiry !== undefined) {
      owner.adoptGrantExpiry(result.precedingExpiry);
    }
    adoptTerminalCutoffs(owner,
      result.leaseCutoffs,
      new Set(["grant_revoked"]),
      "WORKER_GRANT",
    );
  }

export function adoptAutonomySessionEnd(owner: CoordinatorOwner, result: DurableAutonomySessionEndResult): void {
    adoptTerminalCutoffs(owner,
      result.leaseCutoffs,
      new Set(["lease_expired", "grant_revoked", "autonomy_stopped"]),
      "WORKER_AUTONOMY",
    );
  }

export async function deliverGrantExpiry(owner: CoordinatorOwner,
    result: DurableGrantExpiryResult,
  ): Promise<readonly PromiseSettledResult<unknown>[]> {
    return Promise.allSettled(grantExpiryDeliveries(owner, result));
  }

export function grantExpiryDeliveries(owner: CoordinatorOwner,
    result: DurableGrantExpiryResult,
  ): Promise<unknown>[] {
    const deliveries: Promise<unknown>[] = [];
    for (const teardown of result.pendingGenerationTeardowns) {
      deliveries.push(
        owner.teardownGrantExpiryIssuedGeneration(
          teardown.executionLeaseUid,
        ),
      );
    }
    for (const cutoff of result.leaseCutoffs) {
      if (
        cutoff.completionWon ||
        cutoff.revocation.lease === undefined ||
        cutoff.issuedBeforeConsume
      ) {
        continue;
      }
      const interruption = cutoff.interruption;
      if (
        interruption?.forceAt === undefined ||
        interruption.reasonRef !== "lease_expired"
      ) {
        deliveries.push(Promise.reject(
          new HostWorkerExecutionError(
            "WORKER_GRANT_EXPIRY_INTERRUPTION_BINDING_INVALID",
          ),
        ));
        continue;
      }
      deliveries.push(owner.interruptAgentTurn(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid:
            cutoff.revocation.lease.executionLeaseUid,
          reasonRef: "lease_expired",
        }),
        ExecutionLeaseState.EXPIRED,
        interruption.forceAt,
      ));
    }
    for (const cutoff of result.recoverySuccessorCutoffs) {
      if (
        cutoff.pendingWorkerGeneration === undefined ||
        cutoff.pendingGenerationTeardownConfirmed
      ) {
        continue;
      }
      deliveries.push(
        owner.confirmRecoverySuccessorPendingGenerationTeardown(
          cutoff.lease.executionLeaseUid,
          cutoff.pendingWorkerGeneration,
          cutoff.state,
        ),
      );
    }
    return deliveries;
  }

export function revokeHarnessExecutionGrant(owner: CoordinatorOwner, principal: DurablePrincipalAuthorizationCoordinator,
  request: RevokeExecutionGrantRequest, actor: DurableWorkActor): DurableGrantRevocationResult {
  const context = coordinatorState(owner);
  if (!principal.coordinatesRepository(context.ledger)) throw new HostWorkerExecutionError("Harness permission repository mismatch");
  const now = context.scheduler.now();
  return principal.revokeExecutionGrant(request, actor,
    utilities.timestampFromDate(new Date(now.getTime() + context.interruptionGraceMs)), now);
}

export function revokeGrant(owner: CoordinatorOwner,
    request: RevokeGrantRequest,
    actor: DurableWorkActor,
  ): DurableGrantRevocationResult {
  const context = coordinatorState(owner);
    const now = context.scheduler.now();
    return context.ledger.revokeGrantIdempotent(
      request,
      actor,
      utilities.timestampFromDate(new Date(now.getTime() + context.interruptionGraceMs)),
      now,
    );
  }

export async function deliverGrantRevocation(owner: CoordinatorOwner,
    result: DurableGrantRevocationResult,
  ): Promise<readonly PromiseSettledResult<unknown>[]> {
    const deliveries: Promise<unknown>[] = [];
    if (result.precedingExpiry !== undefined) {
      deliveries.push(...grantExpiryDeliveries(owner, result.precedingExpiry));
    }
    for (const teardown of result.pendingGenerationTeardowns) {
      deliveries.push(
        owner.teardownGrantIssuedGeneration(teardown.executionLeaseUid),
      );
    }
    for (const cutoff of result.leaseCutoffs) {
      if (
        cutoff.completionWon ||
        cutoff.revocation.lease === undefined ||
        cutoff.issuedBeforeConsume
      ) {
        continue;
      }
      const interruption = cutoff.interruption;
      if (
        interruption?.forceAt === undefined ||
        interruption.reasonRef !== "grant_revoked"
      ) {
        deliveries.push(Promise.reject(
          new HostWorkerExecutionError(
            "WORKER_GRANT_INTERRUPTION_BINDING_INVALID",
          ),
        ));
        continue;
      }
      deliveries.push(owner.interruptAgentTurn(
        create(RevokeExecutionLeaseRequestSchema, {
          executionLeaseUid:
            cutoff.revocation.lease.executionLeaseUid,
          reasonRef: "grant_revoked",
        }),
        ExecutionLeaseState.REVOKED,
        interruption.forceAt,
        {
          ...(cutoff.requestingParticipantUid === undefined
            ? {}
            : {
              actorParticipantUid:
                cutoff.requestingParticipantUid,
            }),
        },
      ));
    }
    for (const cutoff of result.recoverySuccessorCutoffs) {
      if (
        cutoff.pendingWorkerGeneration === undefined ||
        cutoff.pendingGenerationTeardownConfirmed
      ) {
        continue;
      }
      deliveries.push(
        owner.confirmRecoverySuccessorPendingGenerationTeardown(
          cutoff.lease.executionLeaseUid,
          cutoff.pendingWorkerGeneration,
          cutoff.state,
        ),
      );
    }
    return Promise.allSettled(deliveries);
  }

export function endAutonomySession(owner: CoordinatorOwner,
    request: RevokeAutonomySessionRequest,
    actorPrincipalUid: string,
    actorParticipantUid: string,
  ): DurableAutonomySessionEndResult {
  const context = coordinatorState(owner);
    const now = context.scheduler.now();
    return context.ledger.endAutonomySessionIdempotent(
      request,
      actorPrincipalUid,
      actorParticipantUid,
      utilities.timestampFromDate(new Date(now.getTime() + context.interruptionGraceMs)),
      now,
    );
  }

export async function deliverAutonomySessionEnd(owner: CoordinatorOwner,
    result: DurableAutonomySessionEndResult,
  ): Promise<readonly PromiseSettledResult<unknown>[]> {
  const context = coordinatorState(owner);
    const deliveries: Promise<unknown>[] = result.leaseCutoffs
      .filter((cutoff) =>
        !cutoff.completionWon &&
        (
          cutoff.deliveryRequired ||
          (
            cutoff.issuedBeforeConsume &&
            cutoff.revocation.lease !== undefined &&
            context.ledger.findAutonomyGenerationTeardown(
              cutoff.revocation.lease.executionLeaseUid,
            ) !== undefined
          )
        ) &&
        cutoff.revocation.lease !== undefined
      )
      .map((cutoff) => {
        const interruption = cutoff.interruption;
        const lease = cutoff.revocation.lease!;
        if (
          cutoff.issuedBeforeConsume &&
          context.ledger.findAutonomyGenerationTeardown(
            lease.executionLeaseUid,
          ) !== undefined
        ) {
          return owner.teardownAutonomyIssuedGeneration(
            lease.executionLeaseUid,
          );
        }
        const state = cutoff.revocation.state;
        if (
          state !== ExecutionLeaseState.REVOKED &&
          state !== ExecutionLeaseState.EXPIRED
        ) {
          return Promise.reject(
            new HostWorkerExecutionError("WORKER_CANCELLATION_STATE_INVALID"),
          );
        }
        const reasonRef = interruption?.reasonRef ??
          (
            state === ExecutionLeaseState.EXPIRED
              ? "lease_expired"
              : "autonomy_stopped"
          );
        const forceAt = interruption?.forceAt ??
          utilities.timestampFromDate(new Date(
            context.scheduler.now().getTime() + context.interruptionGraceMs,
          ));
        return owner.interruptAgentTurn(
          create(RevokeExecutionLeaseRequestSchema, {
            executionLeaseUid: lease.executionLeaseUid,
            reasonRef,
          }),
          state,
          forceAt,
          {
            ...(cutoff.requestingParticipantUid === undefined
              ? {}
              : { actorParticipantUid: cutoff.requestingParticipantUid }),
          },
        );
      });
    for (const cutoff of result.recoverySuccessorCutoffs) {
      if (
        cutoff.pendingWorkerGeneration === undefined ||
        cutoff.pendingGenerationTeardownConfirmed
      ) {
        continue;
      }
      deliveries.push(
        owner.confirmRecoverySuccessorPendingGenerationTeardown(
          cutoff.lease.executionLeaseUid,
          cutoff.pendingWorkerGeneration,
          cutoff.state,
        ),
      );
    }
    return Promise.allSettled(deliveries);
  }
