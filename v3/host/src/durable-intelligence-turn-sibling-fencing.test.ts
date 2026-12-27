import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { clone, create } from "@bufbuild/protobuf";
import {
  ContentPartSchema,
  TurnStatus,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AgentSessionSchema,
  AgentSessionState,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { ErrorCode, ErrorSchema } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { ConsumeExecutionLeaseRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { ReportUsageRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import {
  NOW,
  executionFor,
  path,
  prepareWaitingAgentTurnAsk,
  seed,
} from "./durable-budget-admission-helpers.ts";
import {
  completeIntelligenceBudgetScenario,
  intelligenceBudgetScenario,
  intelligenceBudgetSession,
  startIntelligenceBudgetScenario,
} from "./durable-intelligence-turn-budget-helpers.ts";
import { transportTestUid } from "./transport-test-fixture.ts";
import {
  createTwoLaneDispatch,
  createTwoLaneLeaseExecution,
  twoLanePolicy,
} from "./durable-intelligence-turn-fencing-helpers.ts";

test.each([
  ExecutionLeaseState.CONSUMED,
  ExecutionLeaseState.ISSUED,
])("Intelligence aggregate overrun fences lease sibling state %s and reopens", (priorState) => {
  const databasePath = path();
  const deliveredLeaseUids: string[] = [];
  let value = new DurableSpaceLedgerRepository(
    databasePath,
    () => new Date(NOW),
    { budgetAdmissionRuntimePolicy: twoLanePolicy() },
  );
  value.setIntelligenceAccountingCapSiblingDelivery((executionLeaseUid) => {
    const committed = new Database(databasePath, { readonly: true });
    expect(committed.query(
      "SELECT state FROM execution_leases WHERE execution_lease_uid = ?",
    ).get(executionLeaseUid)).toEqual({ state: ExecutionLeaseState.REVOKED });
    committed.close(false);
    deliveredLeaseUids.push(executionLeaseUid);
  });
  seed(value);
  const fixture = createTwoLaneDispatch(value);
  const sibling = createTwoLaneLeaseExecution(
    fixture,
    "exl_intelligence_sibling_fence",
  );
  try {
    value.issueAgentTurnExecutionLease(
      sibling.lease,
      sibling.session,
      sibling.context,
    );
    const generation = value.allocateExecutionLeaseWorkerGeneration(
      sibling.lease.executionLeaseUid,
    );
    const waitingAsk = priorState === ExecutionLeaseState.CONSUMED
      ? (() => {
          value.consumeExecutionLease(create(ConsumeExecutionLeaseRequestSchema, {
            executionLeaseUid: sibling.lease.executionLeaseUid,
            workerRef: sibling.lease.workerRef,
            nonce: sibling.lease.nonce,
            hostSignature: sibling.lease.hostSignature,
          }));
          return prepareWaitingAgentTurnAsk(
            value,
            sibling.lease,
            generation,
            transportTestUid("ask", 8_411),
            "intelligence-sibling-waiting",
          );
        })()
      : undefined;
    const intelligenceSession = intelligenceBudgetSession(
      fixture.intelligenceTurnUid,
    );
    value.startIntelligenceAgentTurn(
      intelligenceSession,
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
      create(ContentPartSchema, {
        part: { case: "text", value: { text: "answer" } },
      }),
      create(TurnUsageSchema, { promptTokenCount: 90n }),
      NOW,
    );
    expect(value.findExecutionLease(sibling.lease.executionLeaseUid)?.state)
      .toBe(ExecutionLeaseState.REVOKED);
    expect(value.findAgentSession(sibling.session.agentSessionUid)?.state)
      .toBe(priorState === ExecutionLeaseState.CONSUMED
        ? AgentSessionState.RUNNING
        : AgentSessionState.DISCONNECTED);
    if (waitingAsk !== undefined) {
      expect(value.findExecutionLeaseInterruption(
        sibling.lease.executionLeaseUid,
      )).toMatchObject({
        request: { reasonRef: "accounting_cap_exceeded" },
        retiredAgentTurnAskUid: waitingAsk.askUid,
      });
    }
    expect(deliveredLeaseUids).toEqual([sibling.lease.executionLeaseUid]);
    if (waitingAsk !== undefined) {
      expect(value.replay("spc_alpha").some((envelope) =>
        envelope.event.case === "ledger" &&
        envelope.event.value.event.case === "askResolved" &&
        envelope.event.value.event.value.askUid === waitingAsk.askUid
      )).toBe(true);
    }
    const database = new Database(databasePath, { readonly: true });
    expect(database.query(
      `SELECT trigger_execution_lease_uid, trigger_intelligence_turn_uid,
              intelligence_lane
       FROM accounting_cap_sibling_suspensions`,
    ).get()).toEqual({
      trigger_execution_lease_uid: null,
      trigger_intelligence_turn_uid: fixture.intelligenceTurnUid,
      intelligence_lane: 1,
    });
    database.close(false);
  } finally {
    value.close();
  }
  value = new DurableSpaceLedgerRepository(
    databasePath,
    () => new Date(NOW),
    { budgetAdmissionRuntimePolicy: twoLanePolicy() },
  );
  try {
    expect(value.integrityCheck()).toBe("ok");
    expect(value.findAccountingCapSiblingSuspension(
      "exl_intelligence_sibling_fence",
    )).toMatchObject({
      triggerIntelligenceTurnUid: fixture.intelligenceTurnUid,
      triggerTurnUid: fixture.intelligenceTurnUid,
      priorLeaseState: priorState,
    });
  } finally {
    value.close();
  }
});

test("Intelligence completion does not deliver a sibling interruption without fencing", () => {
  const scenario = intelligenceBudgetScenario({ key: "no_sibling_fence" });
  const deliveredLeaseUids: string[] = [];
  scenario.value.setIntelligenceAccountingCapSiblingDelivery(
    (executionLeaseUid) => deliveredLeaseUids.push(executionLeaseUid),
  );
  try {
    startIntelligenceBudgetScenario(scenario);
    completeIntelligenceBudgetScenario(
      scenario,
      create(TurnUsageSchema, { promptTokenCount: 8n }),
    );
    expect(deliveredLeaseUids).toEqual([]);
  } finally {
    scenario.value.close();
  }
});

test("lease accounting overrun discovers a running Intelligence sibling", () => {
  const value = new DurableSpaceLedgerRepository(
    path(),
    () => new Date(NOW),
    { budgetAdmissionRuntimePolicy: twoLanePolicy() },
  );
  seed(value);
  const fixture = createTwoLaneDispatch(value);
  const reporter = createTwoLaneLeaseExecution(
    fixture,
    "exl_lease_trigger_fm_sibling",
  );
  try {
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
    value.issueAgentTurnExecutionLease(
      reporter.lease,
      reporter.session,
      reporter.context,
    );
    value.consumeExecutionLease(create(ConsumeExecutionLeaseRequestSchema, {
      executionLeaseUid: reporter.lease.executionLeaseUid,
      workerRef: reporter.lease.workerRef,
      nonce: reporter.lease.nonce,
      hostSignature: reporter.lease.hostSignature,
    }));
    value.reportAgentTurnLeaseUsage(
      reporter.lease.workerRef,
      create(ReportUsageRequestSchema, {
        executionLeaseUid: reporter.lease.executionLeaseUid,
        leaseCumulativeUsage: create(TurnUsageSchema, {
          promptTokenCount: 30n,
        }),
        sourceEvidenceSha256: new Uint8Array(32).fill(0x62),
        idempotencyKey: "lease-trigger-fm-sibling",
      }),
    );
    expect(value.listAccountingCapIntelligenceSuspensionsForTrigger(
      reporter.lease.executionLeaseUid,
      "lease-trigger-fm-sibling",
    )).toEqual([{ turnUid: fixture.intelligenceTurnUid }]);
  } finally {
    value.close();
  }
});

test("a later lease overrun does not refence a pending Intelligence sibling", () => {
  const databasePath = path();
  const value = new DurableSpaceLedgerRepository(
    databasePath,
    () => new Date(NOW),
    { budgetAdmissionRuntimePolicy: twoLanePolicy() },
  );
  seed(value);
  const fixture = createTwoLaneDispatch(value);
  const reporter = createTwoLaneLeaseExecution(
    fixture,
    "exl_lease_trigger_fm_idempotent",
  );
  try {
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
    value.issueAgentTurnExecutionLease(
      reporter.lease,
      reporter.session,
      reporter.context,
    );
    value.consumeExecutionLease(create(ConsumeExecutionLeaseRequestSchema, {
      executionLeaseUid: reporter.lease.executionLeaseUid,
      workerRef: reporter.lease.workerRef,
      nonce: reporter.lease.nonce,
      hostSignature: reporter.lease.hostSignature,
    }));
    for (const [promptTokenCount, idempotencyKey] of [
      [30n, "lease-trigger-fm-first"],
      [31n, "lease-trigger-fm-second"],
    ] as const) {
      expect(() => value.reportAgentTurnLeaseUsage(
        reporter.lease.workerRef,
        create(ReportUsageRequestSchema, {
          executionLeaseUid: reporter.lease.executionLeaseUid,
          leaseCumulativeUsage: create(TurnUsageSchema, { promptTokenCount }),
          sourceEvidenceSha256: new Uint8Array(32).fill(0x63),
          idempotencyKey,
        }),
      )).not.toThrow();
    }
    const database = new Database(databasePath, { readonly: true });
    expect(database.query(
      `SELECT COUNT(*) AS count FROM accounting_cap_sibling_suspensions
       WHERE suspended_intelligence_turn_uid = ?`,
    ).get(fixture.intelligenceTurnUid)).toEqual({ count: 1 });
    expect(database.query(
      "SELECT COUNT(*) AS count FROM intelligence_turn_cancellation_requests",
    ).get()).toEqual({ count: 1 });
    database.close(false);
    const recovery = value.failStaleIntelligenceAgentTurnsOnRestart(2n, NOW);
    expect(recovery.reconciled[0]?.turn.status).toBe(TurnStatus.CANCELLED);
    const cancellation = recovery.reconciled[0]?.envelopes.find((envelope) =>
      envelope.event.case === "ledger" &&
      envelope.event.value.event.case === "turnCancelled"
    );
    expect(cancellation?.event.case === "ledger" &&
      cancellation.event.value.event.case === "turnCancelled"
      ? cancellation.event.value.event.value.error?.message
      : undefined).toBe("accounting_cap_exceeded");
  } finally {
    value.close();
  }
});

test("Intelligence aggregate overrun cancels a running Intelligence sibling", () => {
  const databasePath = path();
  const delivered: Array<readonly [string, string, string | undefined]> = [];
  const value = new DurableSpaceLedgerRepository(
    databasePath,
    () => new Date(NOW),
    { budgetAdmissionRuntimePolicy: twoLanePolicy(true) },
  );
  value.setIntelligenceAccountingCapSiblingDelivery((uid, lane, reasonRef) => {
    delivered.push([uid, String(lane), reasonRef]);
    if (lane === "intelligence") {
      if (reasonRef === undefined) throw new Error("missing reason");
      value.failIntelligenceAgentTurn(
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
  });
  seed(value);
  const fixture = createTwoLaneDispatch(value);
  const triggerSession = intelligenceBudgetSession(fixture.intelligenceTurnUid);
  const siblingSession = clone(
    AgentSessionSchema,
    intelligenceBudgetSession(fixture.siblingTurnUid),
  );
  siblingSession.agentSessionUid = "ags_intelligence_fm_sibling";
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
      triggerSession,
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
      create(ContentPartSchema, {
        part: { case: "text", value: { text: "answer" } },
      }),
      create(TurnUsageSchema, { promptTokenCount: 90n }),
      NOW,
    );
    expect(delivered).toEqual([[
      fixture.siblingTurnUid,
      "intelligence",
      "accounting_cap_exceeded",
    ]]);
    expect(value.snapshot("spc_alpha").turns.find(
      ({ turnUid }) => turnUid === fixture.siblingTurnUid,
    )).toMatchObject({
      status: TurnStatus.CANCELLED,
    });
    const database = new Database(databasePath, { readonly: true });
    expect(database.query(
      `SELECT suspended_execution_lease_uid,
              suspended_intelligence_turn_uid, suspended_intelligence_lane
       FROM accounting_cap_sibling_suspensions
       WHERE suspended_intelligence_turn_uid = ?`,
    ).get(fixture.siblingTurnUid)).toEqual({
      suspended_execution_lease_uid: null,
      suspended_intelligence_turn_uid: fixture.siblingTurnUid,
      suspended_intelligence_lane: 1,
    });
    expect(database.query(
      `SELECT reason_ref FROM intelligence_turn_cancellation_requests
       WHERE turn_uid = ?`,
    ).get(fixture.siblingTurnUid)).toEqual({
      reason_ref: "accounting_cap_exceeded",
    });
    expect(database.query(
      `SELECT COUNT(*) AS count FROM budget_charge_entries
       WHERE intelligence_turn_uid = ?`,
    ).get(fixture.siblingTurnUid)).toEqual({ count: 0 });
    database.close(false);
  } finally {
    value.close();
  }
  const reopened = new DurableSpaceLedgerRepository(
    databasePath,
    () => new Date(NOW),
    { budgetAdmissionRuntimePolicy: twoLanePolicy(true) },
  );
  try {
    expect(reopened.integrityCheck()).toBe("ok");
  } finally {
    reopened.close();
  }
});
