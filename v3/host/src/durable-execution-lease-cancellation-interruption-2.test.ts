import { describe, expect, test } from "bun:test";
import {
  Database,
  DurableSpaceLedgerRepository,
  ExecutionLeaseState,
  NOW,
  consume,
  directories,
  join,
  lease,
  materializedContext,
  mkdtempSync,
  prepare,
  revoke,
  session,
  tmpdir,
  ts,
} from "./durable-execution-lease-test-helpers.ts";

describe("durable AGENT_TURN execution leases", () => {
test("migrates a live schema-v11 consumed lease into the interruption journal", () => {
    const directory = mkdtempSync(join(tmpdir(), "spaceskit-lease-v11-"));
    directories.push(directory);
    const path = join(directory, "host.sqlite3");
    let repository = new DurableSpaceLedgerRepository(path, () => NOW);
    prepare(repository);
    const token = lease();
    repository.issueAgentTurnExecutionLease(token, session(), materializedContext());
    repository.consumeExecutionLease(consume(token));
    repository.close();
    const database = new Database(path, { strict: true });
    database.exec(`
      DROP TRIGGER pending_ask_capacity_update;
      DROP TABLE pending_ask_capacity;
      DROP TABLE budget_preconsume_generation_teardown_receipts;
      DROP TABLE budget_preconsume_generation_teardown_requests;
      DROP TABLE execution_lease_usage_reports;
      DROP TABLE execution_lease_usage_state;
      DROP TABLE usage_attribution_revisions;
      DROP TABLE recovery_successor_cancellations;
      DROP TABLE recovery_successor_cleanup_proofs;
      DROP TABLE native_worker_absence_receipts;
      DROP TABLE agent_turn_provider_terminal_receipts;
      DROP TABLE agent_turn_provider_bindings;
      DROP TABLE budget_consumed_lease_supersession_finalizations;
      DROP TABLE budget_consumed_lease_supersessions;
      DROP TABLE execution_lease_worker_generations;
      DROP TABLE execution_lease_interruption_finalizations;
      DROP TABLE execution_lease_interruptions;
      PRAGMA user_version = 11;
    `);
    database.close(false);

    repository = new DurableSpaceLedgerRepository(path, () => NOW);
    try {
      expect(repository.findExecutionLease(token.executionLeaseUid)?.state)
        .toBe(ExecutionLeaseState.CONSUMED);
      const result = repository.beginAgentTurnExecutionLeaseInterruption(
        revoke(),
        ExecutionLeaseState.REVOKED,
        12n,
        ts(5n),
      );
      expect(result).toMatchObject({ deliveryRequired: true, replayed: false });
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });
});
