import type { Database } from "bun:sqlite";
import { MAXIMUM_GRANT_PAGE_SIZE, type GrantPage, type GrantPageQuery } from "./durable-space-ledger.ts";
import { GrantDecision } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ledgerListGrantPage } from "./dla-grant.ts";
import { isHarnessExecutionGrant } from "./harness-permission-guards.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";

export type HarnessPermissionPageQuery = Pick<GrantPageQuery, "limit" | "snapshotSequence" | "after">;

/** Candidate pages are internal scanning batches, not filtered public pages. */
export function harnessPermissionPage(database: Database, query: HarnessPermissionPageQuery, ownerUid: string): GrantPage {
  if (!database.inTransaction) throw new DurableLedgerInvariantError("Harness permission requires a transaction");
  if (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > MAXIMUM_GRANT_PAGE_SIZE) throw new DurableLedgerInvariantError("Grant page limit is invalid");
  let snapshotSequence = query.snapshotSequence;
  let after = query.after;
  const grants: GrantPage["grants"][number][] = [];
  const orders: GrantPage["orders"][number][] = [];
  for (;;) {
    const candidates = ledgerListGrantPage(database, {
      principalUid: ownerUid, capability: "profile.harness", decisions: [GrantDecision.ALLOW], includeRevoked: true,
      limit: Math.min(query.limit + 1, 64),
      ...(snapshotSequence === undefined ? {} : { snapshotSequence }),
      ...(after === undefined ? {} : { after }),
    });
    snapshotSequence = candidates.snapshotSequence;
    for (const [index, grant] of candidates.grants.entries()) {
      if (!isHarnessExecutionGrant(grant, ownerUid)) continue;
      grants.push(grant);
      orders.push(candidates.orders[index]!);
      if (grants.length > query.limit) break;
    }
    if (grants.length > query.limit || candidates.next === undefined) break;
    after = candidates.next;
  }
  return {
    grants: grants.slice(0, query.limit), orders: orders.slice(0, query.limit), snapshotSequence,
    ...(grants.length > query.limit ? { next: orders[query.limit - 1]! } : {}),
  };
}
