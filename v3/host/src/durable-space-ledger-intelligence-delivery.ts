import type { Database } from "bun:sqlite";
import type { IntelligenceTurnEffects } from "./durable-intelligence-turn.ts";
import {
  emitDurableLedgerDiagnostic,
  type DurableLedgerDiagnosticSink,
} from "./durable-ledger-diagnostics.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import { errorMessage, requireUID } from "./durable-space-ledger-support.ts";

type IntelligenceDelivery =
  IntelligenceTurnEffects["deliverAccountingCapSiblingSuspension"];

export class DurableSpaceLedgerIntelligenceDelivery {
  readonly #database: Database;
  readonly #diagnosticSink: DurableLedgerDiagnosticSink | undefined;
  #delivery: IntelligenceDelivery | undefined;

  constructor(
    database: Database,
    diagnosticSink: DurableLedgerDiagnosticSink | undefined,
  ) {
    this.#database = database;
    this.#diagnosticSink = diagnosticSink;
  }

  set(delivery: IntelligenceDelivery): void {
    this.#delivery = delivery;
  }

  deliver(...input: Parameters<IntelligenceDelivery>): void {
    if (this.#delivery === undefined) {
      throw new DurableLedgerInvariantError(
        "Intelligence accounting suspension delivery is unbound",
      );
    }
    this.#delivery(...input);
  }

  deliverBudgetReplanCancellations(
    budgetUid: string,
    revisionCount: number | undefined,
  ): void {
    if (revisionCount === undefined) return;
    for (const { turnUid } of this.listBudgetReplanCancellations(
      budgetUid,
      revisionCount,
    )) {
      try {
        if (this.#delivery === undefined) {
          throw new DurableLedgerInvariantError(
            "Intelligence Budget replan delivery is unbound",
          );
        }
        this.#delivery(turnUid, "intelligence", "budget_replanned");
      } catch (error) {
        this.recordFailure(
          turnUid,
          error instanceof DurableLedgerInvariantError
            ? error
            : new DurableLedgerInvariantError(
                "Intelligence Budget replan delivery failed",
              ),
        );
      }
    }
  }

  listBudgetReplanCancellations(
    budgetUid: string,
    revisionCount: number,
  ): readonly { readonly turnUid: string }[] {
    return this.#database.query(
      `SELECT invalidation.turn_uid AS turnUid
       FROM intelligence_turn_budget_invalidations AS invalidation
       JOIN intelligence_turn_executions AS execution
         ON execution.turn_uid = invalidation.turn_uid AND execution.state = 1
       WHERE invalidation.budget_uid = ?
         AND invalidation.revision_count = ?
       ORDER BY invalidation.turn_uid`,
    ).all(budgetUid, revisionCount) as Array<{ turnUid: string }>;
  }

  recordFailure(turnUid: string, error: DurableLedgerInvariantError): void {
    emitDurableLedgerDiagnostic(this.#diagnosticSink, turnUid, error);
  }

  recordDeliveryFailure(turnUid: string, cause: unknown): void {
    const error = new DurableLedgerInvariantError(
      `Intelligence accounting suspension delivery failed: ${errorMessage(cause)}`,
    );
    error.cause = cause;
    this.recordFailure(turnUid, error);
  }

  listPendingCancellations(): readonly {
    readonly turnUid: string;
    readonly reasonRef: "accounting_cap_exceeded" | "budget_replanned";
  }[] {
    return this.#database.query(
      `SELECT request.turn_uid AS turnUid, request.reason_ref AS reasonRef
       FROM intelligence_turn_cancellation_requests AS request
       JOIN intelligence_turn_executions AS execution
         ON execution.turn_uid = request.turn_uid AND execution.state = 1
       ORDER BY request.turn_uid`,
    ).all() as Array<{
      turnUid: string;
      reasonRef: "accounting_cap_exceeded" | "budget_replanned";
    }>;
  }

  listSuspensionsForLeaseTrigger(
    triggerExecutionLeaseUid: string,
    triggerIdempotencyKey: string,
  ): readonly { readonly turnUid: string }[] {
    requireUID(triggerExecutionLeaseUid, "trigger execution_lease_uid");
    requireUID(triggerIdempotencyKey, "trigger idempotency_key");
    return this.#database.query(
      `SELECT suspended_intelligence_turn_uid AS turnUid
       FROM accounting_cap_sibling_suspensions
       JOIN intelligence_turn_executions AS execution
         ON execution.turn_uid = suspended_intelligence_turn_uid
        AND execution.state = 1
       WHERE trigger_execution_lease_uid = ?
         AND trigger_idempotency_key = ?
         AND suspended_intelligence_lane = 1
       ORDER BY suspended_intelligence_turn_uid`,
    ).all(triggerExecutionLeaseUid, triggerIdempotencyKey) as Array<{
      turnUid: string;
    }>;
  }
}
