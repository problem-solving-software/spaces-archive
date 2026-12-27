import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import {
  ContentPartSchema,
  TurnStatus,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  UsageAccountingSource,
  UsageQueryScopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import { BUDGET_UID, NOW, timestamp } from "./durable-budget-admission-helpers.ts";
import { decodeSequence } from "./durable-space-ledger-support.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { HostUsagePricingCatalog } from "./host-usage-pricing.ts";
import {
  completeIntelligenceBudgetScenario as complete,
  intelligenceBudgetPolicy,
  intelligenceBudgetScenario as scenario,
  intelligencePricingCatalog as pricingCatalog,
  startIntelligenceBudgetScenario as start,
} from "./durable-intelligence-turn-budget-helpers.ts";

function reopen(
  databasePath: string,
  catalog: HostUsagePricingCatalog,
): DurableSpaceLedgerRepository {
  return new DurableSpaceLedgerRepository(databasePath, () => new Date(NOW), {
    budgetAdmissionRuntimePolicy: intelligenceBudgetPolicy("intelligence", catalog),
    usagePricingCatalog: catalog,
  });
}

function outputPart() {
  return create(ContentPartSchema, {
    part: { case: "text", value: { text: "answer" } },
  });
}

test("prices Intelligence tokens with the admitted Host basis before charging and storage", () => {
  const catalog = pricingCatalog(1_000_000n);
  const s = scenario({ key: "priced", pricing: catalog });
  try {
    start(s);
    complete(s, create(TurnUsageSchema, { promptTokenCount: 3n, completionTokenCount: 5n }));
    expect(s.value.findBudget(BUDGET_UID)?.currentWindow?.spent?.costs).toContainEqual(
      expect.objectContaining({ currencyRef: "USD", amountMicros: 8n }),
    );
    expect(s.value.snapshot("spc_alpha").turns.find(({ turnUid }) => turnUid === s.turnUid)?.usage)
      .toMatchObject({ cost: { currencyRef: "USD", amountMicros: 8n } });
    const database = new Database(s.databasePath, { readonly: true });
    try {
      const accounting = database.query(
        `SELECT cost_delta_micros, cost_source, pricing_basis_sha256
         FROM usage_accounting_entries WHERE turn_uid = ?`,
      ).get(s.turnUid) as {
        cost_delta_micros: Uint8Array;
        cost_source: number;
        pricing_basis_sha256: Uint8Array;
      };
      expect(decodeSequence(accounting.cost_delta_micros)).toBe(8n);
      expect(accounting.cost_source).toBe(UsageAccountingSource.HOST_ESTIMATED);
      const basis = catalog.resolve({
        harnessRef: "apple.foundation-models",
        providerRef: "apple",
        modelRef: "apple.default",
        currencyRef: "USD",
        issuedAt: timestamp(),
        expiresAt: timestamp(new Date(NOW.getTime() + 1_000)),
      });
      if (basis === undefined) throw new Error("pricing fixture did not resolve");
      expect(accounting.pricing_basis_sha256).toEqual(basis.sha256);
      const binding = database.query(
        `SELECT pricing_basis_sha256
         FROM intelligence_turn_pricing_bindings WHERE turn_uid = ?`,
      ).get(s.turnUid) as { pricing_basis_sha256: Uint8Array };
      expect(binding.pricing_basis_sha256).toEqual(basis.sha256);
      const aggregate = database.query(
        "SELECT spent_amount FROM dispatch_aggregate_reservations WHERE dispatch_uid = ? AND limit_kind = 2",
      ).get(s.dispatchUid) as { spent_amount: Uint8Array };
      expect(decodeSequence(aggregate.spent_amount)).toBe(8n);
      const scope = create(UsageQueryScopeSchema, {
        subject: { case: "turnUid", value: s.turnUid },
      });
      expect(s.value.listUsageAttributions({
        scope,
        includeSuperseded: false,
        limit: 10,
      }).attributions[0]).toMatchObject({
        turnUid: s.turnUid,
        cumulativeUsage: {
          promptTokenCount: 3n,
          completionTokenCount: 5n,
          cost: { currencyRef: "USD", amountMicros: 8n },
        },
      });
      expect(s.value.getUsageTotals({ scope })).toMatchObject({
        promptTokenCount: 3n,
        completionTokenCount: 5n,
        costs: [{ currencyRef: "USD", amountMicros: 8n }],
      });
      expect(s.value.latestUsageAttribution(s.turnUid)).toMatchObject({
        turnUid: s.turnUid,
        cumulativeUsage: {
          cost: { currencyRef: "USD", amountMicros: 8n },
        },
      });
    } finally {
      database.close(false);
    }
  } finally {
    s.value.close();
  }
});

test("uses the admitted Intelligence pricing basis after the Host catalog changes", () => {
  const admitted = pricingCatalog(1_000_000n);
  const changed = pricingCatalog(2_000_000n);
  const s = scenario({ key: "pricing_restart", pricing: admitted });
  let reopened: DurableSpaceLedgerRepository | undefined;
  try {
    start(s);
    s.value.close();
    reopened = reopen(s.databasePath, changed);
    const result = reopened.completeIntelligenceAgentTurn(
      s.turnUid,
      1n,
      outputPart(),
      create(TurnUsageSchema, {
        promptTokenCount: 3n,
        completionTokenCount: 5n,
      }),
      NOW,
    );
    expect(result.turn.usage?.cost).toMatchObject({
      currencyRef: "USD",
      amountMicros: 8n,
    });
  } finally {
    reopened?.close();
  }
});

test.each([
  [TurnStatus.FAILED, ErrorCode.INTERNAL],
  [TurnStatus.CANCELLED, ErrorCode.CANCELLED],
] as const)("terminalizes Intelligence status %s after the Host catalog changes", (
  terminalStatus,
  errorCode,
) => {
  const admitted = pricingCatalog(1_000_000n);
  const s = scenario({ key: `pricing_terminal_${terminalStatus}`, pricing: admitted });
  let reopened: DurableSpaceLedgerRepository | undefined;
  try {
    start(s);
    s.value.close();
    reopened = reopen(s.databasePath, pricingCatalog(2_000_000n));
    const result = reopened.failIntelligenceAgentTurn(
      s.turnUid,
      1n,
      create(ErrorSchema, { code: errorCode, message: "terminal fixture" }),
      terminalStatus,
      NOW,
    );
    expect(result.turn.status).toBe(terminalStatus);
    expect(result.turn.usage).toBeUndefined();
  } finally {
    reopened?.close();
  }
});

test("restart reconciliation does not fail an in-flight priced Intelligence turn after a catalog change", () => {
  const admitted = pricingCatalog(1_000_000n);
  const s = scenario({ key: "pricing_reconcile", pricing: admitted });
  let reopened: DurableSpaceLedgerRepository | undefined;
  try {
    start(s);
    s.value.close();
    reopened = reopen(s.databasePath, pricingCatalog(2_000_000n));
    const result = reopened.failStaleIntelligenceAgentTurnsOnRestart(2n, NOW);
    expect(result.failedTurnUids).toEqual([]);
    expect(result.reconciled).toHaveLength(1);
    expect(result.reconciled[0]?.turn.status).toBe(TurnStatus.FAILED);
  } finally {
    reopened?.close();
  }
});

test("refuses absent or mismatched Intelligence pricing with the lease-path error", () => {
  const admitted = pricingCatalog(1_000_000n);
  const absent = scenario({ key: "pricing_absent", pricing: admitted, omitUsagePricingCatalog: true });
  try {
    expect(() => start(absent)).toThrow("cost-capped lease has no trusted Host pricing catalog");
  } finally {
    absent.value.close();
  }
  const mismatched = scenario({
    key: "pricing_mismatch",
    pricing: admitted,
    usagePricingCatalog: new HostUsagePricingCatalog({
      entries: [{
        harnessRef: "apple.foundation-models",
        providerRef: "apple",
        modelRef: "apple.default",
        currencyRef: "USD",
        validFrom: timestamp(new Date(NOW.getTime() - 1_000)),
        validBefore: timestamp(new Date(NOW.getTime() + 1_000)),
        uncachedPromptMicrosPerMillionTokens: 2_000_000n,
        cachedPromptMicrosPerMillionTokens: 2_000_000n,
        completionMicrosPerMillionTokens: 2_000_000n,
        policyRef: "pricing.test/v2",
        policyRevisionSha256: new Uint8Array(32).fill(0x64),
      }],
    }),
  });
  try {
    expect(() => start(mismatched)).toThrow("ExecutionLease pricing differs from its Budget admission plan");
  } finally {
    mismatched.value.close();
  }
});
