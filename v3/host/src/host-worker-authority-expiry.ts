import {
type DurableAutonomySessionEndResult,
type DurableGrantExpiryResult
} from "./durable-space-ledger.ts";


import {
coordinatorState,
type ActiveAuthorityExpiryLoop,
type CoordinatorOwner
} from "./host-worker-execution-state.ts";
import * as utilities from "./host-worker-execution-utilities.ts";

export function startAuthorityExpiryOwnership(owner: CoordinatorOwner): void {
  const context = coordinatorState(owner);
    if (context.authorityExpiryLoop !== undefined) return;
    const loop: ActiveAuthorityExpiryLoop = {
      lifecycleAbort: new AbortController(),
      unsubscribe: () => {},
      promise: Promise.resolve(),
    };
    context.authorityExpiryLoop = loop;
    try {
      loop.unsubscribe = context.ledger.observeGrantAuditCommits(() => {
        owner.rearmAuthorityExpiryDeadline();
      });
      activateMaterializedAuthorityExpiry(owner,
        materializeDueAuthorityExpiry(owner, ),
      );
      loop.promise = runAuthorityExpiryLoop(owner, loop);
    } catch (error) {
      loop.unsubscribe();
      if (context.authorityExpiryLoop === loop) {
        context.authorityExpiryLoop = undefined;
      }
      throw error;
    }
  }

export function rearmAuthorityExpiryDeadline(owner: CoordinatorOwner): void {
  const context = coordinatorState(owner);
    const loop = context.authorityExpiryLoop;
    if (loop === undefined || loop.lifecycleAbort.signal.aborted) return;
    loop.wakeAbort?.abort();
  }

export function authorityExpiryOwnershipFailure(
  owner: CoordinatorOwner,
): Promise<void> | undefined {
  return coordinatorState(owner).authorityExpiryLoop?.promise;
}

export async function stopAuthorityExpiryOwnership(owner: CoordinatorOwner): Promise<void> {
  const context = coordinatorState(owner);
    const loop = context.authorityExpiryLoop;
    if (loop === undefined) return;
    loop.unsubscribe();
    loop.lifecycleAbort.abort();
    loop.wakeAbort?.abort();
    try {
      await loop.promise;
    } finally {
      if (context.authorityExpiryLoop === loop) {
        context.authorityExpiryLoop = undefined;
      }
    }
  }

export async function runAuthorityExpiryLoop(owner: CoordinatorOwner,
    loop: ActiveAuthorityExpiryLoop,
  ): Promise<void> {
  const context = coordinatorState(owner);
    while (!loop.lifecycleAbort.signal.aborted) {
      const deadline = context.ledger.nextAuthorityExpiryDeadline();
      const wake = new AbortController();
      loop.wakeAbort = wake;
      if (deadline === undefined) {
        await utilities.waitForAbort(wake.signal);
        if (loop.wakeAbort === wake) delete loop.wakeAbort;
        continue;
      }
      try {
        await context.scheduler.waitUntil(
          new Date(utilities.timestampDateCeiling(deadline.expiresAt)),
          wake.signal,
        );
      } catch (error) {
        if (!wake.signal.aborted) throw error;
      }
      if (loop.wakeAbort === wake) delete loop.wakeAbort;
      if (
        loop.lifecycleAbort.signal.aborted ||
        wake.signal.aborted
      ) {
        continue;
      }
      let materialized:
        | {
          readonly autonomy:
            readonly DurableAutonomySessionEndResult[];
          readonly grant: DurableGrantExpiryResult;
        }
        | undefined;
      try {
        materialized = materializeDueAuthorityExpiry(owner, );
      } catch {
        await waitForAuthorityExpiryRetry(owner, loop);
        continue;
      }
      try {
        activateMaterializedAuthorityExpiry(owner, materialized);
      } catch {
        await waitForAuthorityExpiryRetry(owner, loop);
      }
    }
  }

export function materializeDueAuthorityExpiry(owner: CoordinatorOwner): {
    readonly autonomy: readonly DurableAutonomySessionEndResult[];
    readonly grant: DurableGrantExpiryResult;
  } {
  const context = coordinatorState(owner);
    const now = context.scheduler.now();
    const forceAt = utilities.timestampFromDate(new Date(
      now.getTime() + context.interruptionGraceMs,
    ));
    const autonomy = context.ledger.materializeExpiredAutonomySessions(
      forceAt,
      now,
    );
    const grant = context.ledger.materializeExpiredGrantAuthority(
      forceAt,
      now,
    );
    return { autonomy, grant };
  }

export function activateMaterializedAuthorityExpiry(owner: CoordinatorOwner, materialized: {
    readonly autonomy: readonly DurableAutonomySessionEndResult[];
    readonly grant: DurableGrantExpiryResult;
  }): void {
    let adoptionError: unknown;
    try {
      owner.adoptGrantExpiry(materialized.grant);
      for (const result of materialized.autonomy) {
        owner.adoptAutonomySessionEnd(result);
      }
    } catch (error) {
      adoptionError = error;
    }
    for (const result of materialized.autonomy) {
      void owner.deliverAutonomySessionEnd(result).catch(() => {
        // Durable interruption/teardown journals own later recovery.
      });
    }
    void owner.deliverGrantExpiry(materialized.grant).catch(() => {
      // Durable Grant-expiry journals own later recovery.
    });
    if (adoptionError !== undefined) throw adoptionError;
  }

export async function waitForAuthorityExpiryRetry(owner: CoordinatorOwner,
    loop: ActiveAuthorityExpiryLoop,
  ): Promise<void> {
  const context = coordinatorState(owner);
    if (loop.lifecycleAbort.signal.aborted) return;
    const wake = new AbortController();
    loop.wakeAbort = wake;
    try {
      await context.scheduler.waitUntil(
        new Date(context.scheduler.now().getTime() + context.forceRetryMs),
        wake.signal,
      );
    } catch (error) {
      if (!wake.signal.aborted) throw error;
    } finally {
      if (loop.wakeAbort === wake) delete loop.wakeAbort;
    }
  }
