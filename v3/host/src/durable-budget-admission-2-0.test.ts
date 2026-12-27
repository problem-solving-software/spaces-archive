import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
  fromBinary,
} from "@bufbuild/protobuf";
import {
  createHash,
} from "node:crypto";
import {
  DispatchSchema,
  DispatchTargetSchema,
  TurnSchema,
  TurnStatus,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateDispatchRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  CreateBudgetRequestSchema,
  UpdateBudgetRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BudgetState,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  ExecutionAuthoritySchema,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ConsumeExecutionLeaseRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  BUDGET_UID,
  NOW,
  decodeUint64,
  dispatchAdmission,
  executionFor,
  path,
  prepareCapInvalidatedLease,
  seed,
  tokenDraft,
} from "./durable-budget-admission-helpers.ts";

describe("durable Budget admission foundation", () => {
test("atomically shrinks one unspent hold and supersedes its issued lease", () => {
    const databasePath = path();
    const policy = {
      revisionSha256: new Uint8Array(32).fill(5),
      resolveTarget: () => ({
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        finiteReservationCaps: create(UsageCapsSchema, {
          maximumTokenCount: 80n,
        }),
      }),
    };
    let value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    seed(value);
    value.createBudget(
      BUDGET_UID,
      create(CreateBudgetRequestSchema, {
        budget: tokenDraft(100n),
        idempotencyKey: "cap-replan-budget",
      }),
      "prn_owner",
    );
    const admitted = dispatchAdmission(
      "dsp_cap_replan",
      "trn_input_cap_replan",
      "trn_target_cap_replan",
      "cost-admission",
    );
    value.createBudgetAdmittedDispatchIdempotent(
      "spc_alpha",
      admitted.append,
      admitted.response,
      admitted.idempotency,
      {
        askUid: "ask_00000000000070008000000000000013",
        controllerParticipantUid: "prt_budget_controller",
      },
    );
    const execution = executionFor(
      "dsp_cap_replan",
      "trn_input_cap_replan",
      "trn_target_cap_replan",
    );
    execution.lease.authority!.resources!.maximumTokenCount = 80n;
    execution.lease.authority!.resources!.maximumCost = undefined;
    execution.lease.authoritySha256 = createHash("sha256")
      .update(canonicalProtoBytes(
        ExecutionAuthoritySchema,
        execution.lease.authority!,
      ))
      .digest();
    value.issueAgentTurnExecutionLease(
      execution.lease,
      execution.session,
      execution.context,
    );
    const before = value.listBudgetPage({
      states: [BudgetState.ACTIVE],
      limit: 1,
    });
    expect(
      before.budgets[0]?.currentWindow?.reserved
        ?.estimatedCompletionTokenCount,
    ).toBe(80n);
    const sequenceBefore = value.lastSequence("spc_alpha");
    const request = create(UpdateBudgetRequestSchema, {
      budgetUid: BUDGET_UID,
      budget: tokenDraft(50n),
      expectedRevisionCount: 1,
      idempotencyKey: "cap-replan-update",
    });
    const updated = value.updateBudget(request, "prn_owner");
    expect(updated.budget?.budget?.revisionCount).toBe(2);
    expect(
      updated.budget?.currentWindow?.reserved
        ?.estimatedCompletionTokenCount,
    ).toBe(50n);
    expect(
      updated.budget?.currentWindow?.remainingCaps?.maximumTokenCount,
    ).toBe(0n);
    expect(value.findExecutionLease(execution.lease.executionLeaseUid)?.state)
      .toBe(ExecutionLeaseState.REVOKED);
    expect(value.lastSequence("spc_alpha")).toBe(sequenceBefore);
    expect(() => value.consumeExecutionLease(
      create(ConsumeExecutionLeaseRequestSchema, {
        executionLeaseUid: execution.lease.executionLeaseUid,
        workerRef: execution.lease.workerRef,
        nonce: execution.lease.nonce,
        hostSignature: execution.lease.hostSignature,
      }),
    )).toThrow("invalidated by a Budget cap replan");
    const frozen = value.listBudgetPage({
      states: [BudgetState.ACTIVE],
      limit: 1,
      snapshotSequence: before.snapshotSequence,
      asOf: before.asOf,
    });
    expect(frozen.budgets[0]?.budget?.revisionCount).toBe(1);
    expect(
      frozen.budgets[0]?.currentWindow?.reserved
        ?.estimatedCompletionTokenCount,
    ).toBe(80n);
    const raw = new Database(databasePath);
    try {
      expect(
        (raw.query(
          "SELECT COUNT(*) AS count FROM budget_cap_replans",
        ).get() as { count: number }).count,
      ).toBe(1);
      expect(
        (raw.query(
          "SELECT COUNT(*) AS count FROM budget_reservation_adjustments",
        ).get() as { count: number }).count,
      ).toBe(1);
      expect(
        (raw.query(
          `SELECT COUNT(*) AS count
           FROM execution_lease_budget_invalidations`,
        ).get() as { count: number }).count,
      ).toBe(1);
      const turn = fromBinary(
        TurnSchema,
        (raw.query(
          "SELECT message FROM turns WHERE turn_uid = ?",
        ).get("trn_target_cap_replan") as { message: Uint8Array }).message,
      );
      expect(turn.status).toBe(TurnStatus.QUEUED);
    } finally {
      raw.close(false);
    }
    value.close();

    value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    expect(value.updateBudget(request, "prn_owner")).toEqual(updated);
    const secondRequest = create(UpdateBudgetRequestSchema, {
      budgetUid: BUDGET_UID,
      budget: tokenDraft(40n),
      expectedRevisionCount: 2,
      idempotencyKey: "cap-replan-update-again",
    });
    const updatedAgain = value.updateBudget(secondRequest, "prn_owner");
    expect(updatedAgain.budget?.budget?.revisionCount).toBe(3);
    expect(
      updatedAgain.budget?.currentWindow?.reserved
        ?.estimatedCompletionTokenCount,
    ).toBe(40n);
    const replacement = clone(ExecutionLeaseSchema, execution.lease);
    replacement.executionLeaseUid = "exl_budget_cap_replacement";
    replacement.nonce = new Uint8Array(32).fill(9);
    replacement.hostSignature = new Uint8Array(64).fill(10);
    replacement.predecessorExecutionLeaseUid =
      execution.lease.executionLeaseUid;
    replacement.authority!.resources!.maximumTokenCount = 40n;
    replacement.authoritySha256 = createHash("sha256")
      .update(canonicalProtoBytes(
        ExecutionAuthoritySchema,
        replacement.authority!,
      ))
      .digest();
    try {
      expect(value.updateBudget(secondRequest, "prn_owner"))
        .toEqual(updatedAgain);
      expect(
        value.findBudget(BUDGET_UID)?.currentWindow?.reserved
          ?.estimatedCompletionTokenCount,
      ).toBe(40n);
      expect(() =>
        value.issueNarrowedAgentTurnSuccessorLease(replacement)
      ).toThrow("recovery successor");
      const wider = clone(ExecutionLeaseSchema, replacement);
      wider.executionLeaseUid = "exl_budget_cap_replacement_wider";
      wider.nonce = new Uint8Array(32).fill(11);
      wider.authority!.resources!.maximumTokenCount = 41n;
      wider.authoritySha256 = createHash("sha256")
        .update(canonicalProtoBytes(
          ExecutionAuthoritySchema,
          wider.authority!,
        ))
        .digest();
      expect(() =>
        value.issueNarrowedAgentTurnReplacementLease(wider)
      ).toThrow("exceeds");
      const suspended = clone(ExecutionLeaseSchema, replacement);
      suspended.executionLeaseUid = "exl_budget_cap_replacement_zero";
      suspended.nonce = new Uint8Array(32).fill(13);
      suspended.authority!.resources!.maximumTokenCount = 0n;
      suspended.authoritySha256 = createHash("sha256")
        .update(canonicalProtoBytes(
          ExecutionAuthoritySchema,
          suspended.authority!,
        ))
        .digest();
      expect(() =>
        value.issueNarrowedAgentTurnReplacementLease(suspended)
      ).toThrow("exceeds");
      const changedSubject = clone(ExecutionLeaseSchema, replacement);
      changedSubject.executionLeaseUid =
        "exl_budget_cap_replacement_changed";
      changedSubject.nonce = new Uint8Array(32).fill(12);
      changedSubject.workerRef = "worker.changed";
      expect(() =>
        value.issueNarrowedAgentTurnReplacementLease(changedSubject)
      ).toThrow("changed signed authority or subject");
      expect(value.issueNarrowedAgentTurnReplacementLease(replacement))
        .toEqual(replacement);
      expect(value.issueNarrowedAgentTurnReplacementLease(replacement))
        .toEqual(replacement);
      expect(value.lastSequence("spc_alpha")).toBe(sequenceBefore);
    } finally {
      value.close();
    }
    value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    try {
      expect(value.issueNarrowedAgentTurnReplacementLease(replacement))
        .toEqual(replacement);
      const consumed = value.consumeExecutionLease(
        create(ConsumeExecutionLeaseRequestSchema, {
          executionLeaseUid: replacement.executionLeaseUid,
          workerRef: replacement.workerRef,
          nonce: replacement.nonce,
          hostSignature: replacement.hostSignature,
        }),
      );
      expect(consumed.acknowledgedTurn?.status).toBe(TurnStatus.RUNNING);
      expect(consumed.acknowledgedTurn?.startedAt).toBeDefined();
      expect(value.lastSequence("spc_alpha")).toBe(sequenceBefore + 1n);
      expect(value.issueNarrowedAgentTurnReplacementLease(replacement))
        .toEqual(replacement);
    } finally {
      value.close();
    }
    const tampered = new Database(databasePath);
    tampered.exec(`
      DROP TRIGGER budget_reservation_adjustment_delete;
      DELETE FROM budget_reservation_adjustments;
    `);
    tampered.close(false);
    expect(() => new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    )).toThrow("cap replan child set");
  });

test("replans multiple reservations in canonical order and preserves snapshots", () => {
    const databasePath = path();
    const policy = {
      revisionSha256: new Uint8Array(32).fill(17),
      resolveTarget: () => ({
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        finiteReservationCaps: create(UsageCapsSchema, {
          maximumTokenCount: 80n,
        }),
      }),
    };
    let value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    seed(value);
    const budget = tokenDraft(200n);
    budget.scope!.participantUid = undefined;
    value.createBudget(
      BUDGET_UID,
      create(CreateBudgetRequestSchema, {
        budget,
        idempotencyKey: "multi-replan-budget",
      }),
      "prn_owner",
    );
    const input = dispatchAdmission(
      "dsp_multi_replan",
      "trn_input_multi_replan",
      "trn_target_multi_replan_one",
      "cost-admission",
    );
    const created = input.append.event.event;
    if (created.case !== "dispatchCreated") throw new Error("bad fixture");
    const secondTurn = clone(TurnSchema, created.value.targetTurns[0]!);
    secondTurn.turnUid = "trn_target_multi_replan_two";
    secondTurn.participantUid = "prt_agent_two";
    created.value.targetTurns.push(secondTurn);
    const changedDispatch = clone(DispatchSchema, created.value.dispatch!);
    changedDispatch.targets.push(create(DispatchTargetSchema, {
      participantUid: secondTurn.participantUid,
      turnUid: secondTurn.turnUid,
      turnStatus: TurnStatus.QUEUED,
    }));
    created.value.dispatch = changedDispatch;
    input.response.dispatch = clone(DispatchSchema, changedDispatch);
    input.request.targetParticipantUids.push(secondTurn.participantUid);
    input.idempotency.requestBytes = canonicalProtoBytes(
      CreateDispatchRequestSchema,
      input.request,
    );
    value.createBudgetAdmittedDispatchIdempotent(
      "spc_alpha",
      input.append,
      input.response,
      input.idempotency,
      {
        askUid: "ask_00000000000070008000000000000017",
        controllerParticipantUid: "prt_budget_controller",
      },
    );
    const firstExecution = executionFor(
      "dsp_multi_replan",
      "trn_input_multi_replan",
      "trn_target_multi_replan_one",
    );
    firstExecution.lease.authority!.resources!.maximumTokenCount = 80n;
    firstExecution.lease.authority!.resources!.maximumCost = undefined;
    firstExecution.lease.authoritySha256 = createHash("sha256")
      .update(canonicalProtoBytes(
        ExecutionAuthoritySchema,
        firstExecution.lease.authority!,
      ))
      .digest();
    value.issueAgentTurnExecutionLease(
      firstExecution.lease,
      firstExecution.session,
      firstExecution.context,
    );
    const secondExecution = executionFor(
      "dsp_multi_replan",
      "trn_input_multi_replan",
      "trn_target_multi_replan_two",
    );
    secondExecution.lease.executionLeaseUid = "exl_budget_multi_replan_two";
    secondExecution.lease.workerRef = "worker.test.two";
    secondExecution.lease.principalUid = "prn_agent_two";
    secondExecution.lease.participantUid = "prt_agent_two";
    secondExecution.lease.agentSessionUid = "ags_budget_multi_two";
    secondExecution.lease.authority!.resources!.maximumTokenCount = 80n;
    secondExecution.lease.authority!.resources!.maximumCost = undefined;
    secondExecution.lease.authoritySha256 = createHash("sha256")
      .update(canonicalProtoBytes(
        ExecutionAuthoritySchema,
        secondExecution.lease.authority!,
      ))
      .digest();
    secondExecution.session.agentSessionUid = "ags_budget_multi_two";
    secondExecution.session.agentUid = "agt_two";
    secondExecution.session.participantUid = "prt_agent_two";
    value.issueAgentTurnExecutionLease(
      secondExecution.lease,
      secondExecution.session,
      secondExecution.context,
    );
    const before = value.listBudgetPage({
      states: [BudgetState.ACTIVE],
      limit: 1,
    });
    expect(
      before.budgets[0]?.currentWindow?.reserved
        ?.estimatedCompletionTokenCount,
    ).toBe(160n);
    value.updateBudget(
      create(UpdateBudgetRequestSchema, {
        budgetUid: BUDGET_UID,
        budget: (() => {
          const next = tokenDraft(50n);
          next.scope!.participantUid = undefined;
          return next;
        })(),
        expectedRevisionCount: 1,
        idempotencyKey: "multi-replan-update",
      }),
      "prn_owner",
    );
    expect(
      value.findBudget(BUDGET_UID)?.currentWindow?.reserved
        ?.estimatedCompletionTokenCount,
    ).toBe(50n);
    const raw = new Database(databasePath);
    try {
      const remaining = (raw.query(
        `SELECT turn_uid, remaining_token_count
         FROM budget_reservations
         WHERE budget_uid = ?
         ORDER BY admitted_at, dispatch_uid, turn_uid`,
      ).all(BUDGET_UID) as Array<{
        turn_uid: string;
        remaining_token_count: Uint8Array;
      }>).map((row) => [
        row.turn_uid,
        decodeUint64(row.remaining_token_count),
      ]);
      expect(remaining).toEqual([
        ["trn_target_multi_replan_one", 50n],
        ["trn_target_multi_replan_two", 0n],
      ]);
      expect(
        (raw.query(
          `SELECT COUNT(*) AS count
           FROM budget_reservation_adjustments`,
        ).get() as { count: number }).count,
      ).toBe(2);
      expect(
        (raw.query(
          `SELECT COUNT(*) AS count
           FROM execution_lease_budget_invalidations`,
        ).get() as { count: number }).count,
      ).toBe(2);
    } finally {
      raw.close(false);
    }
    const frozen = value.listBudgetPage({
      states: [BudgetState.ACTIVE],
      limit: 1,
      snapshotSequence: before.snapshotSequence,
      asOf: before.asOf,
    });
    expect(
      frozen.budgets[0]?.currentWindow?.reserved
        ?.estimatedCompletionTokenCount,
    ).toBe(160n);
    value.close();
    value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    try {
      expect(
        value.findBudget(BUDGET_UID)?.currentWindow?.reserved
          ?.estimatedCompletionTokenCount,
      ).toBe(50n);
    } finally {
      value.close();
    }
  });

test("reconstructs the exact cap-replan invalidation population", () => {
    const databasePath = path();
    const prepared = prepareCapInvalidatedLease(databasePath);
    prepared.value.close();
    const raw = new Database(databasePath);
    raw.exec(`
      DROP TRIGGER execution_lease_budget_invalidation_delete;
      DELETE FROM execution_lease_budget_invalidations;
      CREATE TRIGGER execution_lease_budget_invalidation_delete
      BEFORE DELETE ON execution_lease_budget_invalidations
      BEGIN
        SELECT RAISE(
          ABORT,
          'ExecutionLease Budget invalidation is append-only'
        );
      END;
    `);
    raw.close(false);
    expect(() => new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: prepared.policy },
    )).toThrow("invalidation population is incomplete");
  });

test("orders a same-clock initial lease after its cap replan", () => {
    const databasePath = path();
    const policy = {
      revisionSha256: new Uint8Array(32).fill(31),
      resolveTarget: () => ({
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        finiteReservationCaps: create(UsageCapsSchema, {
          maximumTokenCount: 80n,
        }),
      }),
    };
    let value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    seed(value);
    value.createBudget(
      BUDGET_UID,
      create(CreateBudgetRequestSchema, {
        budget: tokenDraft(100n),
        idempotencyKey: "same-clock-budget",
      }),
      "prn_owner",
    );
    const admitted = dispatchAdmission(
      "dsp_same_clock",
      "trn_input_same_clock",
      "trn_target_same_clock",
      "cost-admission",
    );
    value.createBudgetAdmittedDispatchIdempotent(
      "spc_alpha",
      admitted.append,
      admitted.response,
      admitted.idempotency,
      {
        askUid: "ask_00000000000070008000000000000031",
        controllerParticipantUid: "prt_budget_controller",
      },
    );
    value.updateBudget(
      create(UpdateBudgetRequestSchema, {
        budgetUid: BUDGET_UID,
        budget: tokenDraft(50n),
        expectedRevisionCount: 1,
        idempotencyKey: "same-clock-replan",
      }),
      "prn_owner",
    );
    const execution = executionFor(
      "dsp_same_clock",
      "trn_input_same_clock",
      "trn_target_same_clock",
    );
    execution.lease.authority!.resources!.maximumTokenCount = 50n;
    execution.lease.authority!.resources!.maximumCost = undefined;
    execution.lease.authoritySha256 = createHash("sha256")
      .update(canonicalProtoBytes(
        ExecutionAuthoritySchema,
        execution.lease.authority!,
      ))
      .digest();
    value.issueAgentTurnExecutionLease(
      execution.lease,
      execution.session,
      execution.context,
    );
    const raw = new Database(databasePath);
    try {
      const row = raw.query(
        `SELECT lifecycle.created_change_seq, replan.change_seq
         FROM execution_lease_budget_binding_lifecycle AS lifecycle
         JOIN budget_cap_replans AS replan
           ON replan.budget_uid = lifecycle.budget_uid
         WHERE lifecycle.execution_lease_uid = ?`,
      ).get(execution.lease.executionLeaseUid) as {
        created_change_seq: Uint8Array;
        change_seq: Uint8Array;
      };
      expect(decodeUint64(row.created_change_seq))
        .toBeGreaterThan(decodeUint64(row.change_seq));
    } finally {
      raw.close(false);
    }
    value.close();
    value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    value.close();
  });
});
