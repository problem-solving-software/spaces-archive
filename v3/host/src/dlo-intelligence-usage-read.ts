import type { Database } from "bun:sqlite";
import type { UsageAttributionRevision } from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type { SQLiteBlob } from "./durable-host-security-utils.ts";
import { readIntelligenceTurnPricingBinding } from "./durable-intelligence-turn-terminal-charge.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import { bytesEqual } from "./durable-space-ledger-support.ts";

interface IntelligenceUsageLaneRow {
  readonly intelligence_lane: number;
  readonly execution_lease_uid: string | null;
  readonly pricing_basis_sha256: SQLiteBlob | null;
}

export function validateIntelligenceUsagePricingBinding(
  database: Database,
  attribution: UsageAttributionRevision,
  pricingBasisSha256: SQLiteBlob,
): boolean {
  if (attribution.executionLeaseUid !== undefined) return false;
  const row = database.query(
    `SELECT intelligence_lane, execution_lease_uid, pricing_basis_sha256
     FROM usage_accounting_entries
     WHERE turn_uid = ? AND revision_count = ?`,
  ).get(
    attribution.turnUid,
    attribution.usageRevisionCount,
  ) as IntelligenceUsageLaneRow | null;
  if (
    row === null ||
    row.intelligence_lane !== 1 ||
    row.execution_lease_uid !== null ||
    row.pricing_basis_sha256 === null ||
    !bytesEqual(row.pricing_basis_sha256, pricingBasisSha256)
  ) {
    throw new DurableLedgerInvariantError(
      "usage accounting entry lost its Intelligence lane",
    );
  }
  const basis = readIntelligenceTurnPricingBinding(
    database,
    attribution.turnUid,
  );
  if (
    basis === undefined ||
    !bytesEqual(basis.sha256, pricingBasisSha256)
  ) {
    throw new DurableLedgerInvariantError(
      "usage accounting entry lost its pricing basis",
    );
  }
  return true;
}
