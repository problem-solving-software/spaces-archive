import {
create,
type MessageShape
} from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { ErrorCode,ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import type { ExecutionLease } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
ExecutionLeaseState
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
RevokeExecutionLeaseRequestSchema
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";


import * as asks from "./host-worker-execution-asks.ts";
import {
coordinatorState,
type ActiveExecution,
type CoordinatorOwner
} from "./host-worker-execution-state.ts";
import * as utilities from "./host-worker-execution-utilities.ts";

export function armExecutionDeadline(owner: CoordinatorOwner,
    active: ActiveExecution,
    lease: ExecutionLease,
    consumedAt: MessageShape<typeof TimestampSchema>,
  ): void {
  const context = coordinatorState(owner);
    if (active.deadlineAbort !== undefined || lease.expiresAt === undefined) return;
    const consumedMilliseconds = utilities.timestampDate(consumedAt);
    const expiryMilliseconds = utilities.timestampDate(lease.expiresAt);
    const maximumWallTimeMs = lease.authority?.resources?.maximumWallTimeMs;
    let deadlineMilliseconds = expiryMilliseconds;
    let reasonRef = "lease_expired";
    if (maximumWallTimeMs !== undefined) {
      const maximumSafe = BigInt(Number.MAX_SAFE_INTEGER);
      if (maximumWallTimeMs <= maximumSafe) {
        const wallDeadline = consumedMilliseconds + Number(maximumWallTimeMs);
        if (Number.isSafeInteger(wallDeadline) && wallDeadline < expiryMilliseconds) {
          deadlineMilliseconds = wallDeadline;
          reasonRef = "wall_time_exceeded";
        }
      }
    }
    const controller = new AbortController();
    active.deadlineAbort = controller;
    void context.scheduler.waitUntil(new Date(deadlineMilliseconds), controller.signal)
      .then(async () => {
        if (controller.signal.aborted || active.terminalSettled || active.interruptionCommitted) {
          return;
        }
        const forceAt = new Date(context.scheduler.now().getTime() + context.interruptionGraceMs);
        await owner.interruptAgentTurn(
          create(RevokeExecutionLeaseRequestSchema, {
            executionLeaseUid: lease.executionLeaseUid,
            reasonRef,
          }),
          ExecutionLeaseState.EXPIRED,
          utilities.timestampFromDate(forceAt),
        );
      })
      .catch(() => {
        // Completion, manual interruption, and shutdown abort timers. A real
        // interruption failure remains durable and its force timer owns cleanup.
      });
  }

export function cleanupPreconsume(owner: CoordinatorOwner, active: ActiveExecution): Promise<void> {
  const context = coordinatorState(owner);
    if (active.preconsumeCleanupConfirmed) return Promise.resolve();
    if (active.preconsumeCleanup !== undefined) return active.preconsumeCleanup;
    const cleanup = Promise.resolve().then(async () => {
      const brandedTeardown = active.preconsumeBrandedTeardown;
      if (brandedTeardown !== undefined) {
        try {
          await brandedTeardown;
          active.preconsumeCleanupConfirmed = true;
          return;
        } catch {
          // Only a fully settled failed branded teardown permits generic abort.
        }
      }
      await context.relay.abort(active.generation, preconsumeAbortBody(owner, ));
      active.preconsumeCleanupConfirmed = true;
    });
    active.preconsumeCleanup = cleanup;
    void cleanup.catch(() => {
      if (active.preconsumeCleanup === cleanup) delete active.preconsumeCleanup;
    });
    return cleanup;
  }

export function preconsumeAbortBody(owner: CoordinatorOwner): Uint8Array {
  const context = coordinatorState(owner);
    return utilities.boundedCanonical(
      ErrorSchema,
      create(ErrorSchema, {
        code: ErrorCode.CANCELLED,
        message: "execution lease revoked before consumption",
        retryable: false,
      }),
      context.maximumFrameBytes,
    );
  }

export function cancelDeadlines(owner: CoordinatorOwner, active: ActiveExecution): void {
    if (active.agentTurnAsk !== undefined) {
      const slot = active.agentTurnAsk;
      asks.releaseAgentTurnAsk(owner, active, slot);
      slot.finalized.resolve();
    }
    active.deadlineAbort?.abort();
    active.forceAbort?.abort();
    delete active.deadlineAbort;
    delete active.forceAbort;
  }
