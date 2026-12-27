import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { clone, create } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import {
  DispatchStatus,
  DispatchUsageCapsSchema,
  MonetaryAmountSchema,
  TurnStatus,
  TurnUsageSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ExecutionAuthoritySchema } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { ReportUsageRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import { ConsumeExecutionLeaseRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { migrate } from "./durable-space-ledger-migrations.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import {
  BUDGET_UID,
  NOW,
  dispatchAdmission,
  executionFor,
} from "./durable-budget-admission-helpers.ts";
import { decodeSequence, encodeSequence } from "./durable-space-ledger-support.ts";
import { transportTestUid } from "./transport-test-fixture.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  completeIntelligenceBudgetScenario as complete,
  intelligenceBudgetPolicy,
  intelligenceBudgetScenario as scenario,
  intelligencePricingCatalog as pricingCatalog,
  startIntelligenceBudgetScenario as start,
} from "./durable-intelligence-turn-budget-helpers.ts";

function schema(database: Database, table: string): string | undefined {
  return (
    database
      .query("SELECT sql FROM sqlite_schema WHERE name = ?")
      .get(table) as { sql: string } | null
  )?.sql;
}

test("fresh Intelligence budget schema is v85 on memory and file databases", () => {
  const memory = new Database(":memory:");
  migrate(memory, undefined, undefined);
  expect(
    (memory.query("PRAGMA user_version").get() as { user_version: number })
      .user_version,
  ).toBe(87);
  const path = `/tmp/spaces-intelligence-budget-${crypto.randomUUID()}.sqlite`;
  const file = new Database(path);
  try {
    migrate(file, undefined, undefined);
    expect(
      (file.query("PRAGMA user_version").get() as { user_version: number })
        .user_version,
    ).toBe(87);
    expect(schema(file, "intelligence_turn_budget_bindings")).toContain(
      "intelligence_turn_budget_bindings",
    );
    expect(schema(file, "intelligence_turn_aggregate_bindings")).toContain(
      "intelligence_turn_aggregate_bindings",
    );
    expect(
      schema(file, "intelligence_turn_budget_charge_entries"),
    ).toBeUndefined();
    expect(
      schema(file, "intelligence_turn_aggregate_charge_entries"),
    ).toBeUndefined();
  } finally {
    file.close(false);
    memory.close(false);
    try {
      unlinkSync(path);
    } catch {
      /* fixture cleanup is best effort */
    }
  }
});

function count(database: Database, table: string): number {
  return (database.query(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
}

function thrownMessage(operation: () => unknown): string {
  try {
    operation();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("operation did not throw");
}

test("(a) admitted Intelligence usage charges both shared lanes and releases holds", () => {
  const s = scenario({ key: "usage" });
  try {
    start(s);
    complete(s, create(TurnUsageSchema, { promptTokenCount: 3n, completionTokenCount: 5n }));
    const database = new Database(s.databasePath, { readonly: true });
    try {
      expect(count(database, "intelligence_turn_budget_bindings")).toBe(1);
      expect(count(database, "intelligence_turn_aggregate_bindings")).toBe(1);
      expect(count(database, "budget_charge_entries")).toBe(1);
      expect(count(database, "dispatch_aggregate_charge_entries")).toBe(1);
      expect(database.query("SELECT intelligence_lane FROM budget_charge_entries").get()).toEqual({ intelligence_lane: 1 });
      expect(database.query("SELECT intelligence_lane FROM dispatch_aggregate_charge_entries").get()).toEqual({ intelligence_lane: 1 });
      const window = database.query("SELECT spent_token_count FROM budget_windows WHERE budget_uid = ?").get(BUDGET_UID) as {
        spent_token_count: Uint8Array;
      };
      expect(decodeSequence(window.spent_token_count)).toBe(8n);
      const aggregate = database.query("SELECT spent_amount FROM dispatch_aggregate_reservations").get() as {
        spent_amount: Uint8Array;
      };
      expect(decodeSequence(aggregate.spent_amount)).toBe(8n);
      expect(database.query("SELECT released_at IS NOT NULL AS released FROM budget_reservations").get()).toEqual({ released: 1 });
      expect(database.query("SELECT released_at IS NOT NULL AS released FROM dispatch_target_aggregate_allocations").get())
        .toEqual({ released: 1 });
    } finally {
      database.close(false);
    }
  } finally {
    s.value.close();
  }
});

test("(b) admitted Intelligence completion without usage releases without charging", () => {
  const s = scenario({ key: "no_usage" });
  try {
    start(s);
    complete(s);
    expect(s.value.findBudget(BUDGET_UID)?.currentWindow?.spent?.promptTokenCount).toBe(0n);
    const database = new Database(s.databasePath, { readonly: true });
    try {
      expect(count(database, "intelligence_turn_budget_bindings")).toBe(1);
      expect(count(database, "budget_charge_entries")).toBe(0);
      expect(count(database, "dispatch_aggregate_charge_entries")).toBe(0);
      expect(database.query("SELECT released_at IS NOT NULL AS released FROM budget_reservations").get()).toEqual({ released: 1 });
    } finally {
      database.close(false);
    }
  } finally {
    s.value.close();
  }
});

test("(c) aggregate over-cap admission has the same typed refusal in both lanes", () => {
  const messages: string[] = [];
  for (const lane of ["intelligence", "lease"] as const) {
    const s = scenario({ key: lane === "lease" ? "cost-admission" : "over_cap_intelligence", lane });
    try {
      const database = new Database(s.databasePath);
      database.query("UPDATE dispatch_aggregate_reservations SET spent_amount = ?").run(encodeSequence(1n));
      database.close(false);
      messages.push(lane === "intelligence"
        ? thrownMessage(() => start(s))
        : thrownMessage(() => {
            const execution = executionFor(s.dispatchUid, s.inputTurnUid, s.turnUid);
            execution.lease.authority!.resources!.maximumTokenCount = 50n;
            execution.lease.authority!.resources!.maximumCost = undefined;
            execution.lease.authoritySha256 = createHash("sha256")
              .update(canonicalProtoBytes(ExecutionAuthoritySchema, execution.lease.authority!))
              .digest();
            s.value.issueAgentTurnExecutionLease(execution.lease, execution.session, execution.context);
          }));
    } finally {
      s.value.close();
    }
  }
  expect(messages).toEqual([
    "Dispatch aggregate allocation binding is invalid",
    "Dispatch aggregate allocation binding is invalid",
  ]);
});

test.each(["completed", "failed", "cancelled", "pre-start-cancelled", "restart-swept"])(
  "(d) %s releases reservations and allocations without charge rows",
  (terminalCase) => {
    const s = scenario({ key: terminalCase.replaceAll("-", "_") });
    try {
      if (terminalCase === "pre-start-cancelled") {
        s.value.cancelUnleasedQueuedAgentTurn(s.turnUid, "prt_owner", "turn_cancelled", NOW);
      } else {
        start(s);
        if (terminalCase === "completed") complete(s);
        else if (terminalCase === "restart-swept") s.value.failStaleIntelligenceAgentTurnsOnRestart(2n, NOW);
        else {
          s.value.failIntelligenceAgentTurn(
            s.turnUid,
            1n,
            create(ErrorSchema, { code: ErrorCode.CANCELLED, message: terminalCase }),
            terminalCase === "failed" ? TurnStatus.FAILED : TurnStatus.CANCELLED,
            NOW,
          );
        }
      }
      const database = new Database(s.databasePath, { readonly: true });
      try {
        expect(count(database, "budget_charge_entries")).toBe(0);
        expect(count(database, "dispatch_aggregate_charge_entries")).toBe(0);
        expect(database.query("SELECT released_at IS NOT NULL AS released FROM budget_reservations").get())
          .toEqual({ released: 1 });
        expect(database.query("SELECT released_at IS NOT NULL AS released FROM dispatch_target_aggregate_allocations").get())
          .toEqual({ released: 1 });
      } finally {
        database.close(false);
      }
    } finally {
      s.value.close();
    }
  },
);

test("(e) a second Intelligence start cannot double-bind", () => {
  const s = scenario({ key: "double_bind" });
  try {
    start(s);
    expect(() => start(s)).toThrow();
    const database = new Database(s.databasePath, { readonly: true });
    try {
      expect(count(database, "intelligence_turn_budget_bindings")).toBe(1);
      expect(count(database, "intelligence_turn_aggregate_bindings")).toBe(1);
    } finally {
      database.close(false);
    }
  } finally {
    s.value.close();
  }
});

test("(f) a tampered reservation digest rolls back Intelligence charging", () => {
  const s = scenario({ key: "tampered" });
  try {
    start(s);
    const database = new Database(s.databasePath);
    database.exec("PRAGMA foreign_keys = OFF");
    database.query("UPDATE budget_reservations SET reservation_sha256 = ?").run(new Uint8Array(32).fill(0x7a));
    database.close(false);
    expect(() => complete(s, create(TurnUsageSchema, { promptTokenCount: 8n })))
      .toThrow("Execution Budget bindings lost their live reservation");
    expect(s.value.findBudget(BUDGET_UID)?.currentWindow?.spent?.promptTokenCount).toBe(0n);
  } finally {
    s.value.close();
  }
});

test("(g) usage 3+5 releases aggregate 50, admits another Dispatch, and reopens the file ledger", () => {
  const s = scenario({ key: "reopen", budgetCap: 1_000n, aggregateCap: 50n });
  try {
    start(s);
    complete(s, create(TurnUsageSchema, { promptTokenCount: 3n, completionTokenCount: 5n }));
    const second = dispatchAdmission("dsp_reopen_second", "trn_input_reopen_second", "trn_target_reopen_second", "reopen-second");
    const secondCreated = second.append.event.event;
    if (secondCreated.case !== "dispatchCreated") throw new Error("invalid second Dispatch fixture");
    const aggregate = create(DispatchUsageCapsSchema, {
      aggregateCaps: create(UsageCapsSchema, { maximumTokenCount: 50n }),
    });
    secondCreated.value.dispatch!.requestedUsageCaps = aggregate;
    second.response.dispatch!.requestedUsageCaps = clone(DispatchUsageCapsSchema, aggregate);
    s.value.createBudgetAdmittedDispatchIdempotent(
      "spc_alpha",
      second.append,
      second.response,
      second.idempotency,
      { askUid: transportTestUid("ask", 8_399), controllerParticipantUid: "prt_budget_controller" },
    );
    expect(s.value.findDispatch("dsp_reopen_second")?.status).toBe(DispatchStatus.RUNNING);
  } finally {
    s.value.close();
  }
  const reopened = new DurableSpaceLedgerRepository(s.databasePath, () => new Date(NOW), {
    budgetAdmissionRuntimePolicy: intelligenceBudgetPolicy("intelligence"),
  });
  try {
    expect(reopened.integrityCheck()).toBe("ok");
    expect(reopened.findBudget(BUDGET_UID)?.currentWindow?.spent?.promptTokenCount).toBe(8n);
  } finally {
    reopened.close();
  }
});

test("(h) over-cap usage has the same thresholds and violation state in both lanes", () => {
  const outcomes: unknown[] = [];
  for (const lane of ["lease", "intelligence"] as const) {
    const s = scenario({
      key: lane === "lease" ? "cost-admission" : "violation_intelligence",
      lane,
      budgetCap: 100n,
      aggregateCap: 50n,
      warningThresholds: [50, 80],
      rollingWindowMs: 60_000n,
      pricing: pricingCatalog(1_000_000n, 2 * 60 * 60 * 1_000),
    });
    try {
      if (lane === "intelligence") {
        start(s);
        complete(s, create(TurnUsageSchema, { promptTokenCount: 60n }));
      } else {
        const execution = executionFor(s.dispatchUid, s.inputTurnUid, s.turnUid);
        execution.lease.authority!.resources!.maximumTokenCount = 50n;
        execution.lease.authority!.resources!.maximumCost = create(
          MonetaryAmountSchema,
          { currencyRef: "USD", amountMicros: 50n },
        );
        execution.lease.authoritySha256 = createHash("sha256")
          .update(canonicalProtoBytes(
            ExecutionAuthoritySchema,
            execution.lease.authority!,
          ))
          .digest();
        s.value.issueAgentTurnExecutionLease(
          execution.lease,
          execution.session,
          execution.context,
        );
        s.value.consumeExecutionLease(create(ConsumeExecutionLeaseRequestSchema, {
          executionLeaseUid: execution.lease.executionLeaseUid,
          workerRef: execution.lease.workerRef,
          nonce: execution.lease.nonce,
          hostSignature: execution.lease.hostSignature,
        }));
        const response = s.value.reportAgentTurnLeaseUsage(
          execution.lease.workerRef,
          create(ReportUsageRequestSchema, {
            executionLeaseUid: execution.lease.executionLeaseUid,
            leaseCumulativeUsage: create(TurnUsageSchema, {
              promptTokenCount: 60n,
            }),
            sourceEvidenceSha256: new Uint8Array(32).fill(0x64),
            idempotencyKey: "lane-parity-overrun",
          }),
        );
        expect(response.exceeded?.violations).toHaveLength(2);
        expect(response.dispatchAggregateUsageCapExceeded?.violations)
          .toHaveLength(2);
      }
      const database = new Database(s.databasePath, { readonly: true });
      outcomes.push({
        thresholds: s.value.replay("spc_alpha").flatMap((envelope) =>
          envelope.event.case === "ledger" &&
          envelope.event.value.event.case === "budgetThresholdReached"
            ? [envelope.event.value.event.value.thresholdPercent]
            : []
        ),
        spent: s.value.findBudget(BUDGET_UID)?.currentWindow?.spent
          ?.promptTokenCount,
        budgetCharges: count(database, "budget_charge_entries"),
        aggregateCharges: count(database, "dispatch_aggregate_charge_entries"),
        suspensionSets: count(
          database,
          "accounting_cap_sibling_suspension_sets",
        ),
      });
      database.close(false);
    } finally {
      s.value.close();
    }
  }
  expect(outcomes[1]).toEqual(outcomes[0]);
  expect(outcomes[0]).toEqual({
    thresholds: [50],
    spent: 60n,
    budgetCharges: 1,
    aggregateCharges: 2,
    suspensionSets: 1,
  });
});

test("(i) an expired pricing-bound plan is refused before Intelligence execution", () => {
  const catalog = pricingCatalog();
  const s = scenario({ key: "expired", pricing: catalog });
  try {
    expect(() => s.value.startIntelligenceAgentTurn(
      s.session,
      s.turnUid,
      s.context,
      1n,
      new Date(NOW.getTime() + 1_000),
    )).toThrow("Intelligence Budget admission plan is expired");
  } finally {
    s.value.close();
  }
});

test("a fixed Budget window ended before validation rolls out of Intelligence admission", () => {
  const s = scenario({
    key: "ended_fixed_window",
    fixedWindowEndsAt: new Date(NOW.getTime() + 500),
  });
  try {
    start(s, 1n, new Date(NOW.getTime() + 1_000));
    const database = new Database(s.databasePath, { readonly: true });
    expect(count(database, "budget_admission_rollovers")).toBe(1);
    expect(database.query("SELECT COUNT(*) AS count FROM budget_reservations WHERE released_at IS NULL").get()).toEqual({ count: 0 });
    expect(count(database, "intelligence_turn_executions")).toBe(1);
    expect(database.query(
      "SELECT released_at IS NULL AS held FROM budget_reservations",
    ).get()).toEqual({ held: 0 });
    database.close(false);
  } finally {
    s.value.close();
  }
});

test("a fixed Budget window ending exactly at validation rolls over exclusively", () => {
  const endsAt = new Date(NOW.getTime() + 500);
  const s = scenario({ key: "exclusive_fixed_window_end", fixedWindowEndsAt: endsAt });
  try {
    start(s, 1n, endsAt);
    const database = new Database(s.databasePath, { readonly: true });
    expect(count(database, "budget_admission_rollovers")).toBe(1);
    database.close(false);
  } finally {
    s.value.close();
  }
});

test("a released aggregate allocation refuses Intelligence admission", () => {
  const s = scenario({ key: "released_allocation" });
  try {
    const database = new Database(s.databasePath);
    database.query(
      `UPDATE dispatch_target_aggregate_allocations
       SET released_at = ?, remaining_amount = zeroblob(8)`,
    ).run(new Uint8Array([1]));
    database.close(false);
    expect(() => start(s)).toThrow(
      "Dispatch aggregate allocation set is incomplete",
    );
  } finally {
    s.value.close();
  }
});

test("a tampered Intelligence aggregate binding rolls back charging", () => {
  const s = scenario({ key: "tampered_aggregate_binding" });
  try {
    start(s);
    const database = new Database(s.databasePath);
    database.exec("PRAGMA foreign_keys = OFF");
    database.query(
      "UPDATE intelligence_turn_aggregate_bindings SET binding_sha256 = ?",
    ).run(new Uint8Array(32).fill(0x7b));
    database.close(false);
    expect(() => complete(
      s,
      create(TurnUsageSchema, { promptTokenCount: 8n }),
    )).toThrow("Dispatch aggregate charge binding is invalid");
    expect(s.value.findBudget(BUDGET_UID)?.currentWindow?.spent?.promptTokenCount)
      .toBe(0n);
    const verification = new Database(s.databasePath, { readonly: true });
    expect(
      decodeSequence((verification.query(
        "SELECT spent_amount FROM dispatch_aggregate_reservations",
      ).get() as { spent_amount: Uint8Array }).spent_amount),
    ).toBe(0n);
    verification.close(false);
  } finally {
    s.value.close();
  }
});
