import type { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";

export interface DurableLedgerDiagnosticRecord {
  readonly kind: "intelligence_reconciliation_failure";
  readonly turnUid: string;
  readonly error: DurableLedgerInvariantError;
}

export type DurableLedgerDiagnosticSink = (record: DurableLedgerDiagnosticRecord) => void;

export function emitDurableLedgerDiagnostic(
  sink: DurableLedgerDiagnosticSink | undefined,
  turnUid: string,
  error: DurableLedgerInvariantError,
): void {
  try { sink?.({ kind: "intelligence_reconciliation_failure", turnUid, error }); } catch {}
}
