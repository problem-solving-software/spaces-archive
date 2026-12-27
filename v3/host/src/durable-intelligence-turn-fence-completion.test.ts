import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import {
  ContentPartSchema,
  TurnStatus,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { UpdateBudgetRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BUDGET_UID,
  NOW,
  executionFor,
  path,
  seed,
  tokenDraft,
} from "./durable-budget-admission-helpers.ts";
import {
  intelligenceBudgetScenario,
  intelligenceBudgetSession,
  startIntelligenceBudgetScenario,
} from "./durable-intelligence-turn-budget-helpers.ts";
import {
  createTwoLaneDispatch,
  twoLanePolicy,
} from "./durable-intelligence-turn-fencing-helpers.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";

const providerPart = create(ContentPartSchema, {
  part: { case: "text", value: { text: "late provider answer" } },
});
const providerUsage = create(TurnUsageSchema, { promptTokenCount: 7n });

test("an accounting fence binds late Intelligence completion", () => {
  const databasePath = path();
  const value = new DurableSpaceLedgerRepository(
    databasePath,
    () => new Date(NOW),
    { budgetAdmissionRuntimePolicy: twoLanePolicy(true) },
  );
  value.setIntelligenceAccountingCapSiblingDelivery(() => {});
  seed(value);
  const fixture = createTwoLaneDispatch(value);
  const siblingSession = intelligenceBudgetSession(fixture.siblingTurnUid);
  siblingSession.agentSessionUid = "ags_fenced_completion_sibling";
  siblingSession.agentUid = "agt_two";
  siblingSession.participantUid = "prt_agent_two";
  try {
    value.startIntelligenceAgentTurn(
      siblingSession,
      fixture.siblingTurnUid,
      executionFor(
        fixture.dispatchUid,
        fixture.inputTurnUid,
        fixture.siblingTurnUid,
      ).context,
      1n,
      NOW,
    );
    value.startIntelligenceAgentTurn(
      intelligenceBudgetSession(fixture.intelligenceTurnUid),
      fixture.intelligenceTurnUid,
      executionFor(
        fixture.dispatchUid,
        fixture.inputTurnUid,
        fixture.intelligenceTurnUid,
      ).context,
      1n,
      NOW,
    );
    value.completeIntelligenceAgentTurn(
      fixture.intelligenceTurnUid,
      1n,
      providerPart,
      create(TurnUsageSchema, { promptTokenCount: 90n }),
      NOW,
    );

    const completion = value.completeIntelligenceAgentTurn(
      fixture.siblingTurnUid,
      1n,
      providerPart,
      providerUsage,
      NOW,
    );
    expect(completion.turn).toMatchObject({
      status: TurnStatus.CANCELLED,
      parts: [],
    });
    expect(completion.turn.usage).toBeUndefined();
    const cancelled = completion.envelopes.find((envelope) =>
      envelope.event.case === "ledger" &&
      envelope.event.value.event.case === "turnCancelled"
    );
    expect(cancelled?.event.case === "ledger" &&
      cancelled.event.value.event.case === "turnCancelled"
      ? cancelled.event.value.event.value.error?.message
      : undefined).toBe("accounting_cap_exceeded");
    const database = new Database(databasePath, { readonly: true });
    expect(database.query(
      `SELECT COUNT(*) AS count FROM intelligence_turn_aggregate_bindings
       WHERE turn_uid = ?`,
    ).get(fixture.siblingTurnUid)).toEqual({ count: 1 });
    expect(database.query(
      `SELECT COUNT(*) AS count FROM dispatch_aggregate_charge_entries
       WHERE intelligence_turn_uid = ?`,
    ).get(fixture.siblingTurnUid)).toEqual({ count: 0 });
    expect(database.query(
      `SELECT released_at IS NOT NULL AS released
       FROM dispatch_target_aggregate_allocations WHERE turn_uid = ?`,
    ).get(fixture.siblingTurnUid)).toEqual({ released: 1 });
    database.close(false);
  } finally {
    value.close();
  }
});

test("a Budget replan fence binds late Intelligence completion", () => {
  const scenario = intelligenceBudgetScenario({
    key: "replan_fenced_completion",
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
        idempotencyKey: "replan-fenced-completion",
      }),
      "prn_owner",
    );

    const completion = scenario.value.completeIntelligenceAgentTurn(
      scenario.turnUid,
      1n,
      providerPart,
      providerUsage,
      NOW,
    );
    expect(completion.turn).toMatchObject({
      status: TurnStatus.CANCELLED,
      parts: [],
    });
    expect(completion.turn.usage).toBeUndefined();
    const cancelled = completion.envelopes.find((envelope) =>
      envelope.event.case === "ledger" &&
      envelope.event.value.event.case === "turnCancelled"
    );
    expect(cancelled?.event.case === "ledger" &&
      cancelled.event.value.event.case === "turnCancelled"
      ? cancelled.event.value.event.value.error?.message
      : undefined).toBe("budget_replanned");
    const database = new Database(scenario.databasePath, { readonly: true });
    expect(database.query(
      `SELECT COUNT(*) AS count FROM intelligence_turn_budget_bindings
       WHERE turn_uid = ?`,
    ).get(scenario.turnUid)).toEqual({ count: 1 });
    expect(database.query(
      `SELECT COUNT(*) AS count FROM budget_charge_entries
       WHERE intelligence_turn_uid = ?`,
    ).get(scenario.turnUid)).toEqual({ count: 0 });
    expect(database.query(
      `SELECT COUNT(*) AS count FROM dispatch_aggregate_charge_entries
       WHERE intelligence_turn_uid = ?`,
    ).get(scenario.turnUid)).toEqual({ count: 0 });
    expect(database.query(
      `SELECT released_at IS NOT NULL AS released
       FROM budget_reservations WHERE turn_uid = ?`,
    ).get(scenario.turnUid)).toEqual({ released: 1 });
    database.close(false);
  } finally {
    scenario.value.close();
  }
});
