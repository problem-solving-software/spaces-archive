import type { CoordinatorOwner } from "./host-worker-execution-state.ts";
import { coordinatorState } from "./host-worker-execution-state.ts";

export function deliverIntelligenceAccountingSuspensions(
  owner: CoordinatorOwner,
  suspensions: readonly { readonly turnUid: string }[],
): void {
  deliverIntelligenceCancellations(
    owner,
    suspensions.map(({ turnUid }) => ({
      turnUid,
      reasonRef: "accounting_cap_exceeded" as const,
    })),
  );
}

export function deliverIntelligenceCancellations(
  owner: CoordinatorOwner,
  cancellations: readonly {
    readonly turnUid: string;
    readonly reasonRef: "accounting_cap_exceeded" | "budget_replanned";
  }[],
): number {
  const context = coordinatorState(owner);
  for (const cancellation of cancellations) {
    try {
      owner.deliverAccountingCapSiblingSuspension(
        cancellation.turnUid,
        "intelligence",
        cancellation.reasonRef,
      );
    } catch (error) {
      context.ledger.recordIntelligenceCancellationDeliveryFailure(
        cancellation.turnUid,
        error,
      );
    }
  }
  return cancellations.length;
}
