import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import {
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ExecutionAuthoritySchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ConsumeExecutionLeaseRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  ReportUsageRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BUDGET_UID,
  NOW,
  executionFor,
} from "./durable-budget-admission-helpers.ts";
import { decodeSequence } from "./durable-space-ledger-support.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import {
  completeIntelligenceBudgetScenario,
  intelligenceBudgetPolicy,
  intelligenceBudgetScenario,
  intelligencePricingCatalog,
  startIntelligenceBudgetScenario,
  TOKEN_ONLY_BUDGET_UID,
} from "./durable-intelligence-turn-budget-helpers.ts";

test.each(["lease", "intelligence"] as const)(
  "%s charging tolerates token-only and cost-capped Budget bindings",
  (lane) => {
    const pricing = intelligencePricingCatalog(1_000_000n, 2 * 60 * 60 * 1_000);
    const scenario = intelligenceBudgetScenario({
      key: lane === "lease" ? "cost-admission" : "mixed_budget_intelligence",
      lane,
      pricing,
      includeTokenOnlyBudget: true,
      aggregateCap: 80n,
    });
    let originalClosed = false;
    try {
      if (lane === "intelligence") {
        startIntelligenceBudgetScenario(scenario);
        completeIntelligenceBudgetScenario(
          scenario,
          create(TurnUsageSchema, {
            promptTokenCount: 3n,
            completionTokenCount: 5n,
          }),
        );
      } else {
        const execution = executionFor(
          scenario.dispatchUid,
          scenario.inputTurnUid,
          scenario.turnUid,
        );
        execution.lease.authority!.resources!.maximumTokenCount = 80n;
        execution.lease.authority!.resources!.maximumCost!.amountMicros = 80n;
        execution.lease.authoritySha256 = createHash("sha256")
          .update(canonicalProtoBytes(
            ExecutionAuthoritySchema,
            execution.lease.authority!,
          ))
          .digest();
        scenario.value.issueAgentTurnExecutionLease(
          execution.lease,
          execution.session,
          execution.context,
        );
        scenario.value.consumeExecutionLease(
          create(ConsumeExecutionLeaseRequestSchema, {
            executionLeaseUid: execution.lease.executionLeaseUid,
            workerRef: execution.lease.workerRef,
            nonce: execution.lease.nonce,
            hostSignature: execution.lease.hostSignature,
          }),
        );
        const report = create(ReportUsageRequestSchema, {
          executionLeaseUid: execution.lease.executionLeaseUid,
          leaseCumulativeUsage: create(TurnUsageSchema, {
            promptTokenCount: 3n,
            completionTokenCount: 5n,
          }),
          sourceEvidenceSha256: new Uint8Array(32).fill(0x71),
          idempotencyKey: `mixed-budget-${lane}`,
        });
        const accepted = scenario.value.reportAgentTurnLeaseUsage(
          execution.lease.workerRef,
          report,
        );
        scenario.value.close();
        originalClosed = true;
        const reopened = new DurableSpaceLedgerRepository(
          scenario.databasePath,
          () => new Date(NOW),
          {
            budgetAdmissionRuntimePolicy: intelligenceBudgetPolicy(
              lane,
              pricing,
            ),
            usagePricingCatalog: pricing,
          },
        );
        try {
          expect(reopened.reportAgentTurnLeaseUsage(
            execution.lease.workerRef,
            report,
          )).toEqual(accepted);
        } finally {
          reopened.close();
        }
      }

      const database = new Database(scenario.databasePath, { readonly: true });
      try {
        const rows = database.query(
          `SELECT budget_uid, spent_token_count, spent_cost_micros
           FROM budget_windows ORDER BY budget_uid`,
        ).all() as Array<{
          budget_uid: string;
          spent_token_count: Uint8Array;
          spent_cost_micros: Uint8Array | null;
        }>;
        expect(rows.map((row) => ({
          budgetUid: row.budget_uid,
          tokens: decodeSequence(row.spent_token_count),
          cost: row.spent_cost_micros === null
            ? undefined
            : decodeSequence(row.spent_cost_micros),
        }))).toEqual([
          { budgetUid: BUDGET_UID, tokens: 8n, cost: 8n },
          { budgetUid: TOKEN_ONLY_BUDGET_UID, tokens: 8n, cost: undefined },
        ]);
        expect(database.query(
          `SELECT budget_uid, cost_currency_ref, cost_delta_micros
           FROM budget_charge_entries ORDER BY budget_uid`,
        ).all()).toEqual([
          {
            budget_uid: BUDGET_UID,
            cost_currency_ref: "USD",
            cost_delta_micros: new Uint8Array([0, 0, 0, 0, 0, 0, 0, 8]),
          },
          {
            budget_uid: TOKEN_ONLY_BUDGET_UID,
            cost_currency_ref: null,
            cost_delta_micros: null,
          },
        ]);
      } finally {
        database.close(false);
      }
    } finally {
      if (!originalClosed) scenario.value.close();
    }
  },
);
