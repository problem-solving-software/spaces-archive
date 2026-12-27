import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { TurnStatus } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { UpdateBudgetRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BUDGET_UID,
  NOW,
  tokenDraft,
} from "./durable-budget-admission-helpers.ts";
import {
  intelligenceBudgetScenario,
  intelligenceBudgetPolicy,
  startIntelligenceBudgetScenario,
} from "./durable-intelligence-turn-budget-helpers.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";

test("narrowing a Budget cancels its running Intelligence turn", () => {
  const scenario = intelligenceBudgetScenario({
    key: "intelligence_replan",
    budgetCap: 100n,
  });
  const delivered: Array<readonly [string, string, string | undefined]> = [];
  scenario.value.setIntelligenceAccountingCapSiblingDelivery(
    (uid, lane, reasonRef) => {
      delivered.push([uid, String(lane), reasonRef]);
      if (lane === "intelligence") {
        if (reasonRef === undefined) throw new Error("missing reason");
        scenario.value.failIntelligenceAgentTurn(
          uid,
          1n,
          create(ErrorSchema, {
            code: ErrorCode.CANCELLED,
            message: reasonRef,
            retryable: false,
          }),
          TurnStatus.CANCELLED,
          NOW,
        );
      }
    },
  );
  try {
    startIntelligenceBudgetScenario(scenario);
    const draft = tokenDraft(10n);
    draft.scope!.providerRef = "apple";
    draft.scope!.modelRef = "apple.default";
    const response = scenario.value.updateBudget(
      create(UpdateBudgetRequestSchema, {
        budgetUid: BUDGET_UID,
        expectedRevisionCount: 1,
        budget: draft,
        idempotencyKey: "intelligence-replan-cutoff",
      }),
      "prn_owner",
    );
    scenario.value.deliverIntelligenceBudgetReplanCancellations(
      BUDGET_UID,
      response.budget!.budget!.revisionCount,
    );
    expect(delivered).toEqual([[
      scenario.turnUid,
      "intelligence",
      "budget_replanned",
    ]]);
    expect(scenario.value.snapshot("spc_alpha").turns.find(
      ({ turnUid }) => turnUid === scenario.turnUid,
    )).toMatchObject({
      status: TurnStatus.CANCELLED,
    });
    const database = new Database(scenario.databasePath, { readonly: true });
    expect(database.query(
      `SELECT reason_ref FROM intelligence_turn_budget_invalidations
       WHERE turn_uid = ? AND budget_uid = ?`,
    ).get(scenario.turnUid, BUDGET_UID)).toEqual({
      reason_ref: "budget_replanned",
    });
    expect(database.query(
      `SELECT COUNT(*) AS count FROM budget_charge_entries
       WHERE intelligence_turn_uid = ?`,
    ).get(scenario.turnUid)).toEqual({ count: 0 });
    database.close(false);
  } finally {
    scenario.value.close();
  }
  const reopened = new DurableSpaceLedgerRepository(
    scenario.databasePath,
    () => new Date(NOW),
    { budgetAdmissionRuntimePolicy: intelligenceBudgetPolicy("intelligence") },
  );
  try {
    expect(reopened.integrityCheck()).toBe("ok");
  } finally {
    reopened.close();
  }
});

test("a Budget update without an effective cap decrease leaves Intelligence running", () => {
  const scenario = intelligenceBudgetScenario({
    key: "intelligence_replan_noop",
    budgetCap: 100n,
  });
  const delivered: string[] = [];
  scenario.value.setIntelligenceAccountingCapSiblingDelivery((uid) => {
    delivered.push(uid);
  });
  try {
    startIntelligenceBudgetScenario(scenario);
    const draft = tokenDraft(100n);
    draft.displayName = "Renamed without narrowing";
    draft.scope!.providerRef = "apple";
    draft.scope!.modelRef = "apple.default";
    scenario.value.updateBudget(
      create(UpdateBudgetRequestSchema, {
        budgetUid: BUDGET_UID,
        expectedRevisionCount: 1,
        budget: draft,
        idempotencyKey: "intelligence-replan-noop",
      }),
      "prn_owner",
    );
    expect(delivered).toEqual([]);
    expect(scenario.value.snapshot("spc_alpha").turns.find(
      ({ turnUid }) => turnUid === scenario.turnUid,
    )).toMatchObject({
      status: TurnStatus.RUNNING,
    });
  } finally {
    scenario.value.close();
  }
});

test("successive Budget narrowings do not duplicate a pending Intelligence cancellation", () => {
  const scenario = intelligenceBudgetScenario({
    key: "intelligence_replan_twice",
    budgetCap: 100n,
  });
  scenario.value.setIntelligenceAccountingCapSiblingDelivery(() => {});
  try {
    startIntelligenceBudgetScenario(scenario);
    for (const [revisionCount, cap] of [[1, 10n], [2, 5n]] as const) {
      const draft = tokenDraft(cap);
      draft.scope!.providerRef = "apple";
      draft.scope!.modelRef = "apple.default";
      expect(() => scenario.value.updateBudget(
        create(UpdateBudgetRequestSchema, {
          budgetUid: BUDGET_UID,
          expectedRevisionCount: revisionCount,
          budget: draft,
          idempotencyKey: `intelligence-replan-${cap}`,
        }),
        "prn_owner",
      )).not.toThrow();
    }
    const database = new Database(scenario.databasePath, { readonly: true });
    expect(database.query(
      "SELECT COUNT(*) AS count FROM intelligence_turn_cancellation_requests",
    ).get()).toEqual({ count: 1 });
    database.close(false);
  } finally {
    scenario.value.close();
  }
});

test("restart finishes a fenced running Intelligence turn with its stored reason", () => {
  const scenario = intelligenceBudgetScenario({
    key: "intelligence_replan_restart",
    budgetCap: 100n,
  });
  scenario.value.setIntelligenceAccountingCapSiblingDelivery(() => {});
  try {
    startIntelligenceBudgetScenario(scenario);
    const draft = tokenDraft(10n);
    draft.scope!.providerRef = "apple";
    draft.scope!.modelRef = "apple.default";
    scenario.value.updateBudget(
      create(UpdateBudgetRequestSchema, {
        budgetUid: BUDGET_UID,
        expectedRevisionCount: 1,
        budget: draft,
        idempotencyKey: "intelligence-replan-restart",
      }),
      "prn_owner",
    );

    const recovery = scenario.value.failStaleIntelligenceAgentTurnsOnRestart(2n, NOW);
    expect(recovery.failedTurnUids).toEqual([]);
    expect(recovery.reconciled[0]?.turn.status).toBe(TurnStatus.CANCELLED);
    const cancellation = recovery.reconciled[0]?.envelopes.find((envelope) =>
      envelope.event.case === "ledger" &&
      envelope.event.value.event.case === "turnCancelled"
    );
    expect(cancellation?.event.case === "ledger" &&
      cancellation.event.value.event.case === "turnCancelled"
      ? cancellation.event.value.event.value.error?.message
      : undefined).toBe("budget_replanned");
  } finally {
    scenario.value.close();
  }
});
