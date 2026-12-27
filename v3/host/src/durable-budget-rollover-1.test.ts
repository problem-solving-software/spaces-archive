import { clone, create, fromBinary } from "@bufbuild/protobuf";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ErrorCode } from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import { CompleteExecutionLeaseRequestSchema, ConsumeExecutionLeaseRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { ExecutionProfile, TurnStatus, TurnUsageSchema } from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { AgentTurnCompletionSchema, ExecutionLeaseSchema } from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import { ReportUsageRequestSchema } from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import { BudgetState } from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { DurableBudgetRolloverExceededError } from "./durable-space-ledger-errors.ts";
import { askFailure } from "./host-router-helpers-ask.ts";
import { rolloverStaleBudgetReservationsForTurnInsideTransaction } from "./dlo-budget-rollover.ts";
import { decodeSequence, timestamp } from "./durable-space-ledger-support.ts";
import { lgcValidateExecutionLeaseBudgetAdmissionForConsume } from "./dlctx-budget-rollover.ts";
import type { lgcCtx } from "./dlctx-misc.ts";
import {
  rolloverDatabaseState,
  ROLLOVER_ADMITTED_AT,
  ROLLOVER_STARTED_AT,
  rolloverRows,
  rolloverScenario,
} from "./durable-budget-rollover-helpers.ts";
import { HostedAgentDispatchService } from "./hosted-agent-dispatch-service.ts";
import { coordinatorFor, echoHarness, serviceOptions } from "./hosted-agent-dispatch-service-helpers.ts";
import { appendSecondAgentDispatch, InProcessWorkerRelay, keyPair, sign, waitForCondition } from "./host-worker-execution-test-support.ts";

for (const lane of ["lease", "intelligence"] as const) {
  test(`${lane} over-cap rollover is write-free and a cap raise admits retry`, () => {
    const scenario = rolloverScenario(lane);
    try {
      scenario.admitCompetingHold();
      scenario.advance();
      const before = rolloverDatabaseState(scenario.databasePath);
      let refusal: DurableBudgetRolloverExceededError | undefined;
      try {
        scenario.start();
      } catch (error) {
        if (error instanceof DurableBudgetRolloverExceededError) refusal = error;
        else throw error;
      }
      expect(refusal).toBeInstanceOf(DurableBudgetRolloverExceededError);
      expect(refusal!.exceeded.dispatchUid).toBe(scenario.dispatchUid);
      expect(refusal!.exceeded.violations).toHaveLength(1);
      expect(refusal!.exceeded.violations[0]!.windowEndsAt?.seconds)
        .toBe(BigInt(new Date("2026-07-20T00:00:00.000Z").getTime() / 1_000));
      expect(rolloverDatabaseState(scenario.databasePath)).toBe(before);
      const routed = askFailure("req_rollover", refusal!);
      expect(routed.response.result.case).toBe("error");
      if (routed.response.result.case !== "error") throw new Error("missing routed error");
      expect(routed.response.result.value.code).toBe(ErrorCode.FAILED_PRECONDITION);
      expect(routed.response.result.value.details[0]?.typeUrl)
        .toBe("type.googleapis.com/spaces.v1.BudgetExceeded");
      scenario.raiseCap(200n);
      scenario.start();
      expect(rolloverRows(scenario.databasePath).reservations).toHaveLength(3);
    } finally {
      scenario.close();
    }
  });
}

test("hosted issuance clamps a near-boundary lease to the Budget window", async () => {
  const scenario = rolloverScenario("lease");
  try {
    const observed: string[] = [];
    const failures: unknown[] = [];
    const coordinator = coordinatorFor(
      scenario.value,
      new InProcessWorkerRelay(echoHarness(observed)),
    );
    coordinator.execute = async () => {
      observed.push("issued");
      throw new Error("test stops after issuance");
    };
    const prepared = scenario.execution;
    const service = new HostedAgentDispatchService(serviceOptions(
      scenario.value,
      coordinator,
      {
        now: () => ROLLOVER_ADMITTED_AT,
        prepareExecution: () => ({
          agentSession: prepared.session,
          materializedContext: prepared.context,
          contextManifest: prepared.lease.contextManifest!,
          authority: prepared.lease.authority!,
          executionProfile: ExecutionProfile.NATIVE,
          authorizingGrantUids: [],
        }),
        onExecutionFailed: (error) => failures.push(error),
      },
    ));
    service.start();
    await waitForCondition(() => observed.length === 1 && failures.length === 1);
    await service.stop();
    const lease = scenario.value.findAgentTurnExecution(scenario.turnUid)
      ?.currentExecutionLease?.lease;
    expect(lease?.expiresAt?.seconds)
      .toBe(BigInt(new Date("2026-07-19T00:00:00.000Z").getTime() / 1_000));
  } finally {
    scenario.close();
  }
});

test("hosted retry after a UTC-day boundary derives successor expiry and runs", async () => {
  const scenario = rolloverScenario("lease");
  try {
    scenario.replanCap(70n);
    scenario.advance();
    const failures: unknown[] = [];
    let signingAttempts = 0;
    const prepared = scenario.execution;
    const coordinator = coordinatorFor(
      scenario.value,
      new InProcessWorkerRelay(echoHarness([])),
    );
    coordinator.execute = async (frame) => {
      const lease = fromBinary(ExecutionLeaseSchema, frame);
      scenario.value.consumeExecutionLease(create(ConsumeExecutionLeaseRequestSchema, {
        executionLeaseUid: lease.executionLeaseUid,
        workerRef: lease.workerRef,
        nonce: lease.nonce,
        hostSignature: lease.hostSignature,
      }));
      const completion = create(AgentTurnCompletionSchema, {
        terminalStatus: TurnStatus.COMPLETED,
      });
      const request = create(CompleteExecutionLeaseRequestSchema, {
        executionLeaseUid: lease.executionLeaseUid,
        resultSha256: createHash("sha256")
          .update(canonicalProtoBytes(AgentTurnCompletionSchema, completion))
          .digest(),
        agentTurn: completion,
        finalLeaseCumulativeUsage: create(TurnUsageSchema),
        idempotencyKey: "rollover-hosted-complete",
        finalProgressSeq: 0n,
      });
      scenario.value.completeExecutionLease(request);
      return { outcome: "completed", generation: 0n, completion: request, workerAcknowledged: true, replayed: false };
    };
    const service = new HostedAgentDispatchService(serviceOptions(
      scenario.value,
      coordinator,
      {
        now: () => ROLLOVER_STARTED_AT,
        prepareExecution: (work) => work.targetTurn.turnUid !== scenario.turnUid ? undefined : ({
          agentSession: prepared.session,
          materializedContext: prepared.context,
          contextManifest: prepared.lease.contextManifest!,
          authority: prepared.lease.authority!,
          executionProfile: ExecutionProfile.NATIVE,
          authorizingGrantUids: [],
        }),
        signExecutionLease: (payload) => {
          signingAttempts += 1;
          if (signingAttempts === 1) throw new Error("retry after signing failure");
          return sign(null, payload, keyPair.privateKey);
        },
        onExecutionFailed: (error) => failures.push(error),
      },
    ));
    service.start();
    await waitForCondition(() => failures.length === 1);
    appendSecondAgentDispatch(scenario.value);
    await waitForCondition(() => failures.length > 1 ||
      scenario.value.snapshot("spc_alpha").turns.find(({ turnUid }) =>
        turnUid === scenario.turnUid
      )?.status === TurnStatus.COMPLETED);
    if (failures.length > 1) throw failures[1];
    await service.stop();
    const lease = scenario.value.findAgentTurnExecution(scenario.turnUid)
      ?.currentExecutionLease?.lease;
    expect(lease?.issuedAt).toBeDefined();
    expect(lease?.expiresAt).toBeDefined();
    expect(lease!.expiresAt!.seconds).toBeGreaterThan(lease!.issuedAt!.seconds);
    expect(signingAttempts).toBe(2);
    expect((rolloverRows(scenario.databasePath).rollover as { rollover_count: number }).rollover_count)
      .toBe(1);
  } finally {
    scenario.close();
  }
});

for (const lane of ["lease", "intelligence"] as const) {
  test(`${lane} rollover uses the exclusive end instant`, () => {
    const scenario = rolloverScenario(lane);
    try {
      scenario.start(new Date("2026-07-19T00:00:00.000Z"));
      expect((rolloverRows(scenario.databasePath).rollover as { rollover_count: number }).rollover_count)
        .toBe(1);
    } finally {
      scenario.close();
    }
  });
}

for (const lane of ["lease", "intelligence"] as const) {
  test(`${lane} start before the exclusive end does not roll`, () => {
    const scenario = rolloverScenario(lane);
    try {
      const beforeEnd = new Date("2026-07-18T23:59:59.999Z");
      scenario.advance(beforeEnd);
      scenario.start(beforeEnd);
      expect(rolloverRows(scenario.databasePath).rollover).toBeNull();
    } finally {
      scenario.close();
    }
  });
}

for (const lane of ["lease", "intelligence"] as const) {
  for (const kind of ["rolling", "lifetime"] as const) {
    test(`${lane} ${kind} hold never rolls with clock movement`, () => {
      const scenario = rolloverScenario(lane, kind);
      try {
        scenario.start();
        expect(rolloverRows(scenario.databasePath).rollover).toBeNull();
        expect(rolloverRows(scenario.databasePath).reservations).toHaveLength(1);
      } finally {
        scenario.close();
      }
    });
  }

  test(`${lane} ended fixed hold releases without a successor`, () => {
    const scenario = rolloverScenario(lane, "fixed");
    try {
      scenario.start();
      const rows = rolloverRows(scenario.databasePath);
      expect(rows.rollover).not.toBeNull();
      expect(rows.reservations).toHaveLength(1);
      expect((rows.reservations[0] as { released_at: Uint8Array | null }).released_at)
        .not.toBeNull();
    } finally {
      scenario.close();
    }
  });
}

for (const lane of ["lease", "intelligence"] as const) {
  test(`${lane} restart between admission and start preserves rollover`, () => {
    const scenario = rolloverScenario(lane);
    try {
      scenario.advance();
      scenario.restart();
      scenario.start();
      expect((rolloverRows(scenario.databasePath).rollover as { rollover_count: number }).rollover_count)
        .toBe(1);
    } finally {
      scenario.close();
    }
  });
}

test("restart after lease rollover consumes only the successor binding", () => {
  const scenario = rolloverScenario("lease");
  try {
    scenario.start();
    scenario.restart();
    scenario.value.consumeExecutionLease(create(ConsumeExecutionLeaseRequestSchema, {
      executionLeaseUid: scenario.execution.lease.executionLeaseUid,
      workerRef: scenario.execution.lease.workerRef,
      nonce: scenario.execution.lease.nonce,
      hostSignature: scenario.execution.lease.hostSignature,
    }));
    scenario.value.reportAgentTurnLeaseUsage(
      scenario.execution.lease.workerRef,
      create(ReportUsageRequestSchema, {
        executionLeaseUid: scenario.execution.lease.executionLeaseUid,
        leaseCumulativeUsage: create(TurnUsageSchema, {
          promptTokenCount: 5n,
        }),
        sourceEvidenceSha256: new Uint8Array(32).fill(7),
        idempotencyKey: "rollover-restart-usage",
      }),
    );
    const database = new Database(scenario.databasePath, { readonly: true });
    expect(database.query(
      `SELECT reservation.released_at IS NULL AS live
       FROM execution_lease_budget_bindings AS binding
       JOIN budget_reservations AS reservation
         ON reservation.budget_uid = binding.budget_uid
        AND reservation.turn_uid = binding.turn_uid
        AND reservation.reservation_sha256 = binding.reservation_sha256`,
    ).get()).toEqual({ live: 1 });
    expect(database.query(
      `SELECT reservation.released_at IS NULL AS live
       FROM budget_charge_entries AS charge
       JOIN budget_reservations AS reservation
         ON reservation.budget_uid = charge.budget_uid
        AND reservation.turn_uid = charge.turn_uid
        AND reservation.reservation_sha256 = charge.reservation_sha256`,
    ).get()).toEqual({ live: 1 });
    database.close(false);
  } finally {
    scenario.close();
  }
});

test("replayed lease issuance does not append a second rollover", () => {
  const scenario = rolloverScenario("lease");
  try {
    scenario.start();
    expect(() => scenario.start()).toThrow("UNIQUE constraint failed");
    const database = new Database(scenario.databasePath, { readonly: true });
    expect(database.query("SELECT COUNT(*) AS count FROM budget_admission_rollovers").get())
      .toEqual({ count: 1 });
    database.close(false);
  } finally {
    scenario.close();
  }
});

test("two queued UTC-day boundaries append a chained rollover", () => {
  const scenario = rolloverScenario("lease");
  try {
    const database = new Database(scenario.databasePath);
    database.transaction(() =>
      rolloverStaleBudgetReservationsForTurnInsideTransaction(
        database,
        scenario.turnUid,
        new Date("2026-07-19T00:00:10.000Z"),
      )
    ).immediate();
    database.transaction(() =>
      rolloverStaleBudgetReservationsForTurnInsideTransaction(
        database,
        scenario.turnUid,
        new Date("2026-07-20T00:00:10.000Z"),
      )
    ).immediate();
    expect(database.query(
      "SELECT COUNT(*) AS count FROM budget_admission_rollovers",
    ).get()).toEqual({ count: 2 });
    expect(database.query(
      `SELECT first.successor_set_sha256 = second.predecessor_set_sha256 AS chained
       FROM budget_admission_rollovers AS first
       JOIN budget_admission_rollovers AS second
         ON second.turn_uid = first.turn_uid
        AND second.rollover_count = first.rollover_count + 1
       WHERE first.rollover_count = 1`,
    ).get()).toEqual({ chained: 1 });
    database.close(false);
  } finally {
    scenario.close();
  }
});

for (const lane of ["lease", "intelligence"] as const) {
  test(`${lane} rollover carries a pre-start cap replan into the successor`, () => {
    const scenario = rolloverScenario(lane);
    try {
      scenario.replanCap(70n);
      scenario.start();
      const database = new Database(scenario.databasePath, { readonly: true });
      expect(database.query(
        "SELECT COUNT(*) AS count FROM budget_reservation_adjustments",
      ).get()).toEqual({ count: 1 });
      const successor = database.query(
        `SELECT budget_revision_count, total_token_count, remaining_token_count
         FROM budget_reservations
         WHERE turn_uid = ? AND released_at IS NULL`,
      ).get(scenario.turnUid) as {
        budget_revision_count: number;
        total_token_count: Uint8Array;
        remaining_token_count: Uint8Array;
      };
      expect(successor.budget_revision_count).toBe(2);
      expect(decodeSequence(successor.total_token_count)).toBe(70n);
      expect(decodeSequence(successor.remaining_token_count)).toBe(70n);
      database.close(false);
      scenario.restart();
    } finally {
      scenario.close();
    }
  });
}

test("a pre-rollover Budget snapshot retains only the predecessor usage", () => {
  const scenario = rolloverScenario("lease");
  try {
    const before = scenario.value.listBudgetPage({
      states: [BudgetState.ACTIVE],
      limit: 1,
    });
    expect(before.budgets[0]?.currentWindow?.reserved
      ?.estimatedCompletionTokenCount).toBe(80n);
    scenario.start();
    const frozen = scenario.value.listBudgetPage({
      states: [BudgetState.ACTIVE],
      limit: 1,
      snapshotSequence: before.snapshotSequence,
      asOf: before.asOf,
    });
    expect(frozen.budgets[0]?.currentWindow?.reserved
      ?.estimatedCompletionTokenCount).toBe(80n);
    expect(scenario.value.listBudgetPage({
      states: [BudgetState.ACTIVE],
      limit: 1,
    }).budgets[0]?.currentWindow?.reserved
      ?.estimatedCompletionTokenCount).toBe(80n);
  } finally {
    scenario.close();
  }
});

test("consume validation rejects a stale window while its lease remains live", () => {
  const scenario = rolloverScenario("lease");
  try {
    scenario.start(new Date("2026-07-18T23:59:40.000Z"));
    const database = new Database(scenario.databasePath);
    try {
      const liveLease = clone(ExecutionLeaseSchema, scenario.execution.lease);
      liveLease.expiresAt = timestamp(new Date("2026-07-19T00:00:10.000Z"));
      expect(() => lgcValidateExecutionLeaseBudgetAdmissionForConsume(
        {
          database,
          clock: () => new Date("2026-07-19T00:00:00.000Z"),
        } as unknown as lgcCtx,
        liveLease,
        scenario.execution.session,
      )).toThrow("ExecutionLease Budget reservation window has rolled over");
      expect(database.query(
        "SELECT COUNT(*) AS count FROM budget_admission_rollovers",
      ).get()).toEqual({ count: 0 });
    } finally {
      database.close(false);
    }
  } finally {
    scenario.close();
  }
});

test("repository consume routes stale windows through verify-only validation", () => {
  const scenario = rolloverScenario("lease");
  try {
    scenario.start(new Date("2026-07-18T23:59:40.000Z"));
    let clockReadCount = 0;
    scenario.setClock(() => clockReadCount++ === 0
      ? new Date("2026-07-18T23:59:59.999Z")
      : new Date("2026-07-19T00:00:00.000Z"));
    expect(() => scenario.value.consumeExecutionLease(create(
      ConsumeExecutionLeaseRequestSchema,
      {
        executionLeaseUid: scenario.execution.lease.executionLeaseUid,
        workerRef: scenario.execution.lease.workerRef,
        nonce: scenario.execution.lease.nonce,
        hostSignature: scenario.execution.lease.hostSignature,
      },
    ))).toThrow("ExecutionLease Budget reservation window has rolled over");
    const database = new Database(scenario.databasePath, { readonly: true });
    try {
      expect(database.query(
        "SELECT COUNT(*) AS count FROM budget_admission_rollovers",
      ).get()).toEqual({ count: 0 });
    } finally {
      database.close(false);
    }
  } finally {
    scenario.close();
  }
});
