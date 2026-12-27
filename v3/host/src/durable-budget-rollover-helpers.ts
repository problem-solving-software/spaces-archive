import { clone, create } from "@bufbuild/protobuf";
import { createHash } from "node:crypto";
import { CreateBudgetRequestSchema, UpdateBudgetRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import { AnswerAskRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import { ExecutionAuthoritySchema, ExecutionLeaseState, MaterializedExecutionContextSchema } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { Database } from "bun:sqlite";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import {
  BUDGET_UID,
  dispatchAdmission,
  executionFor,
  path,
  seed,
  timestamp,
  tokenDraft,
  rollingTokenDraft,
} from "./durable-budget-admission-helpers.ts";
import {
  intelligenceBudgetPolicy,
  intelligenceBudgetSession,
  type IntelligenceBudgetLane,
} from "./durable-intelligence-turn-budget-helpers.ts";
import { transportTestUid } from "./transport-test-fixture.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { BudgetSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import { BudgetWindowKind, BudgetWindowSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import { encodeSequence } from "./durable-space-ledger-support.ts";

export const ROLLOVER_ADMITTED_AT = new Date("2026-07-18T23:59:30.000Z");
export const ROLLOVER_STARTED_AT = new Date("2026-07-19T00:00:10.000Z");

let scenarioCount = 9_000;

function utcDayTokenDraft(maximumTokenCount: bigint) {
  const value = tokenDraft(maximumTokenCount);
  value.window = create(BudgetWindowSchema, { kind: BudgetWindowKind.UTC_DAY });
  return value;
}

export function rolloverScenario(
  lane: IntelligenceBudgetLane,
  windowKind: "utcDay" | "fixed" | "rolling" | "lifetime" = "utcDay",
) {
  const databasePath = path();
  let now = ROLLOVER_ADMITTED_AT;
  let clock = () => new Date(now);
  let value = new DurableSpaceLedgerRepository(
    databasePath,
    () => clock(),
    { budgetAdmissionRuntimePolicy: intelligenceBudgetPolicy(lane) },
  );
  seed(value);
  const budget = windowKind === "rolling"
    ? rollingTokenDraft(100n, 60_000n)
    : windowKind === "lifetime" ? tokenDraft(100n) : utcDayTokenDraft(100n);
  if (windowKind === "fixed") {
    budget.window = create(BudgetWindowSchema, {
      kind: BudgetWindowKind.FIXED,
      startsAt: timestamp(new Date(ROLLOVER_ADMITTED_AT.getTime() - 60_000)),
      endsAt: timestamp(new Date("2026-07-19T00:00:00.000Z")),
    });
  }
  budget.scope!.providerRef = lane === "intelligence" ? "apple" : "provider.test";
  budget.scope!.modelRef = lane === "intelligence" ? "apple.default" : "model.test";
  value.createBudget(
    BUDGET_UID,
    create(CreateBudgetRequestSchema, {
      budget,
      idempotencyKey: `rollover-budget-${lane}-${scenarioCount}`,
    }),
    "prn_owner",
  );
  const suffix = `${lane}_${scenarioCount++}`;
  const dispatchUid = `dsp_rollover_${suffix}`;
  const inputTurnUid = `trn_input_rollover_${suffix}`;
  const turnUid = `trn_target_rollover_${suffix}`;
  const admitted = dispatchAdmission(dispatchUid, inputTurnUid, turnUid, "cost-admission");
  value.createBudgetAdmittedDispatchIdempotent(
    "spc_alpha",
    admitted.append,
    admitted.response,
    admitted.idempotency,
    {
      askUid: transportTestUid("ask", scenarioCount++),
      controllerParticipantUid: "prt_budget_controller",
    },
  );
  const execution = executionFor(dispatchUid, inputTurnUid, turnUid);
  execution.lease.issuedAt = timestamp(ROLLOVER_STARTED_AT);
  execution.lease.expiresAt = timestamp(
    new Date(ROLLOVER_STARTED_AT.getTime() + 60_000),
  );
  execution.lease.authority!.resources!.maximumTokenCount = 80n;
  execution.lease.authority!.resources!.maximumCost = undefined;
  execution.lease.authoritySha256 = createHash("sha256")
    .update(canonicalProtoBytes(ExecutionAuthoritySchema, execution.lease.authority!))
    .digest();
  return {
    get value() { return value; },
    databasePath,
    dispatchUid,
    inputTurnUid,
    turnUid,
    execution,
    session: intelligenceBudgetSession(turnUid),
    advance(date = ROLLOVER_STARTED_AT) { now = date; },
    restart() {
      value.close();
      value = new DurableSpaceLedgerRepository(
        databasePath,
        () => clock(),
        { budgetAdmissionRuntimePolicy: intelligenceBudgetPolicy(lane) },
      );
    },
    setClock(nextClock: () => Date) { clock = nextClock; },
    admitCompetingHold() {
      now = ROLLOVER_STARTED_AT;
      const competing = dispatchAdmission(
        `dsp_competing_${suffix}`,
        `trn_input_competing_${suffix}`,
        `trn_target_competing_${suffix}`,
        `competing-${suffix}`,
      );
      value.createBudgetAdmittedDispatchIdempotent(
        "spc_alpha",
        competing.append,
        competing.response,
        competing.idempotency,
        {
          askUid: transportTestUid("ask", scenarioCount++),
          controllerParticipantUid: "prt_budget_controller",
        },
      );
    },
    admitOverride() {
      const overrideTurnUid = `trn_target_override_${suffix}`;
      const askUid = transportTestUid("ask", scenarioCount++);
      const override = dispatchAdmission(
        `dsp_override_${suffix}`,
        `trn_input_override_${suffix}`,
        overrideTurnUid,
        `override-${suffix}`,
      );
      value.createBudgetAdmittedDispatchIdempotent(
        "spc_alpha",
        override.append,
        override.response,
        override.idempotency,
        { askUid, controllerParticipantUid: "prt_budget_controller" },
      );
      value.answerBudgetAskIdempotent(create(AnswerAskRequestSchema, {
        askUid,
        selectedOptionKey: "approve_once",
        idempotencyKey: `approve-rollover-${suffix}`,
      }), "prn_owner", "prt_owner");
      const execution = executionFor(
        `dsp_override_${suffix}`,
        `trn_input_override_${suffix}`,
        overrideTurnUid,
      );
      const text = execution.context.turns[0]?.contentParts[0]?.part?.part;
      if (text?.case === "text") text.value.text = `override-${suffix}`;
      execution.lease.materializedContextSha256 = createHash("sha256")
        .update(canonicalProtoBytes(MaterializedExecutionContextSchema, execution.context))
        .digest();
      execution.lease.authority!.resources!.maximumTokenCount = 70n;
      execution.lease.authority!.resources!.maximumCost = undefined;
      execution.lease.authoritySha256 = createHash("sha256")
        .update(canonicalProtoBytes(ExecutionAuthoritySchema, execution.lease.authority!))
        .digest();
      return {
        turnUid: overrideTurnUid,
        execution,
      };
    },
    raiseCap(maximumTokenCount: bigint) {
      const current = value.findBudget(BUDGET_UID)!.budget!;
      const updated = clone(BudgetSchema, current);
      updated.caps!.maximumTokenCount = maximumTokenCount;
      updated.updatedAt = timestamp(now);
      const database = new Database(databasePath);
      database.query(
        `UPDATE budgets SET message = ?, maximum_token_count = ?,
           updated_seconds = ?, updated_nanos = ? WHERE budget_uid = ?`,
      ).run(
        canonicalProtoBytes(BudgetSchema, updated),
        encodeSequence(maximumTokenCount),
        updated.updatedAt.seconds,
        updated.updatedAt.nanos,
        BUDGET_UID,
      );
      database.close(false);
    },
    replanCap(maximumTokenCount: bigint) {
      const updated = utcDayTokenDraft(maximumTokenCount);
      updated.scope!.providerRef = lane === "intelligence" ? "apple" : "provider.test";
      updated.scope!.modelRef = lane === "intelligence" ? "apple.default" : "model.test";
      value.updateBudget(create(UpdateBudgetRequestSchema, {
        budgetUid: BUDGET_UID,
        budget: updated,
        expectedRevisionCount: 1,
        idempotencyKey: `rollover-replan-${suffix}`,
      }), "prn_owner");
      execution.lease.authority!.resources!.maximumTokenCount = maximumTokenCount;
      execution.lease.authoritySha256 = createHash("sha256")
        .update(canonicalProtoBytes(ExecutionAuthoritySchema, execution.lease.authority!))
        .digest();
    },
    start(startedAt = ROLLOVER_STARTED_AT) {
      now = startedAt;
      execution.lease.issuedAt = timestamp(startedAt);
      const ordinaryExpiry = new Date(startedAt.getTime() + 60_000);
      const firstBoundary = new Date("2026-07-19T00:00:00.000Z");
      execution.lease.expiresAt = timestamp(
        lane === "lease" && (windowKind === "utcDay" || windowKind === "fixed") &&
          startedAt < firstBoundary && ordinaryExpiry > firstBoundary
          ? firstBoundary
          : ordinaryExpiry,
      );
      if (lane === "intelligence") {
        value.startIntelligenceAgentTurn(
          intelligenceBudgetSession(turnUid),
          turnUid,
          execution.context,
          1n,
          now,
        );
      } else {
        value.issueAgentTurnExecutionLease(
          execution.lease,
          execution.session,
          execution.context,
        );
      }
    },
    close() { value.close(); },
  };
}

export function rolloverRows(databasePath: string) {
  const database = new Database(databasePath, { readonly: true });
  try {
    const reservations = database.query(
      `SELECT turn_uid, budget_revision_count, window_key, admitted_at, released_at,
              total_token_count, remaining_token_count, reservation_sha256
       FROM budget_reservations WHERE budget_uid = ?
       ORDER BY created_change_seq`,
    ).all(BUDGET_UID);
    const rollover = database.query(
      `SELECT rollover_count, plan_sha256, rolled_at,
              predecessor_set_sha256, successor_set_sha256, rollover_sha256
       FROM budget_admission_rollovers`,
    ).get();
    const windowUsage = database.query(
      `SELECT starts_at, ends_at, reserved_token_count
       FROM budget_windows WHERE budget_uid = ? ORDER BY starts_at`,
    ).all(BUDGET_UID);
    const lease = database.query(
      "SELECT state FROM execution_leases WHERE turn_uid = ?",
    ).get((database.query(
      "SELECT turn_uid FROM dispatch_target_admission_plans LIMIT 1",
    ).get() as { turn_uid: string }).turn_uid) as { state: number } | null;
    return { reservations, rollover, windowUsage, leaseState: lease?.state };
  } finally {
    database.close(false);
  }
}

export function rolloverDatabaseState(databasePath: string): string {
  const database = new Database(databasePath, { readonly: true });
  try {
    const state = [
      "budgets",
      "budget_revisions",
      "budget_windows",
      "budget_reservations",
      "budget_accounting_state",
      "budget_admission_rollovers",
      "budget_reservation_rollovers",
      "turns",
      "dispatches",
      "space_ledger",
      "agent_sessions",
      "execution_leases",
      "intelligence_turn_executions",
    ].map((table) => [table, database.query(`SELECT * FROM ${table}`).all()]);
    return JSON.stringify(state, (_key, value) =>
      value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value
    );
  } finally {
    database.close(false);
  }
}

export const ISSUED = ExecutionLeaseState.ISSUED;
