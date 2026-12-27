import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import {
  AskState,
  DispatchStatus,
  TurnStatus,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  CreateBudgetRequestSchema,
  UpdateBudgetRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  DurableAskAlreadyResolvedError,
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  BUDGET_UID,
  NOW,
  decodeUint64,
  dispatchAdmission,
  path,
  rollingTokenDraft,
  seed,
  tokenDraft,
} from "./durable-budget-admission-helpers.ts";

describe("durable Budget admission foundation", () => {
test("serializes independent repository admissions and blocks the exhausted one", () => {
    const databasePath = path();
    const policy = {
      revisionSha256: new Uint8Array(32).fill(7),
      resolveTarget: () => ({
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        finiteReservationCaps: create(UsageCapsSchema, {
          maximumTokenCount: 80n,
        }),
      }),
    };
    const first = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    seed(first);
    first.createBudget(
      BUDGET_UID,
      create(CreateBudgetRequestSchema, {
        budget: tokenDraft(100n),
        idempotencyKey: "token-budget",
      }),
      "prn_owner",
    );
    const second = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    try {
      const admittedInput = dispatchAdmission(
        "dsp_admitted",
        "trn_input_admitted",
        "trn_target_admitted",
        "admitted",
      );
      const admitted = first.createBudgetAdmittedDispatchIdempotent(
        "spc_alpha",
        admittedInput.append,
        admittedInput.response,
        admittedInput.idempotency,
        {
          askUid: "ask_00000000000070008000000000000001",
          controllerParticipantUid: "prt_budget_controller",
        },
      );
      expect(admitted.response.dispatch?.status).toBe(DispatchStatus.RUNNING);
      expect(
        admitted.response.dispatch?.effectiveUsageCaps?.targetCaps[0]?.caps
          ?.maximumTokenCount,
      ).toBe(80n);
      expect(admitted.envelopes).toHaveLength(1);

      const blockedInput = dispatchAdmission(
        "dsp_blocked",
        "trn_input_blocked",
        "trn_target_blocked",
        "blocked",
      );
      const blocked = second.createBudgetAdmittedDispatchIdempotent(
        "spc_alpha",
        blockedInput.append,
        blockedInput.response,
        blockedInput.idempotency,
        {
          askUid: "ask_00000000000070008000000000000002",
          controllerParticipantUid: "prt_budget_controller",
        },
      );
      expect(blocked.response.dispatch?.status).toBe(DispatchStatus.BLOCKED);
      expect(blocked.response.dispatch?.askUid)
        .toBe("ask_00000000000070008000000000000002");
      expect(blocked.envelopes).toHaveLength(3);
      expect(
        second.snapshot("spc_alpha").asks.map((ask) => [
          ask.askUid,
          ask.kind,
          ask.detail.case,
          ask.detail.case === "budget"
            ? ask.detail.value.exceeded?.violations[0]?.requested?.quantity
                .case
            : undefined,
        ]),
      ).toEqual([[
        "ask_00000000000070008000000000000002",
        5,
        "budget",
        "tokenCount",
      ]]);

      const raw = new Database(databasePath);
      try {
        expect(
          (raw.query(
            "SELECT COUNT(*) AS count FROM budget_reservations",
          ).get() as { count: number }).count,
        ).toBe(1);
        expect(
          (raw.query(
            "SELECT COUNT(*) AS count FROM dispatch_target_admission_plans",
          ).get() as { count: number }).count,
        ).toBe(2);
      } finally {
        raw.close(false);
      }
      expect(second.createBudgetAdmittedDispatchIdempotent(
        "spc_alpha",
        blockedInput.append,
        blockedInput.response,
        blockedInput.idempotency,
        {
          askUid: "ask_00000000000070008000000000000002",
          controllerParticipantUid: "prt_budget_controller",
        },
      ).response).toEqual(blocked.response);

      const pendingAsk = second.snapshot("spc_alpha").asks[0]!;
      expect(pendingAsk.detail.case).toBe("budget");
      expect(pendingAsk.options.map((option) => option.optionKey))
        .toEqual(["deny", "approve_once"]);
      expect(
        pendingAsk.detail.case === "budget"
          ? pendingAsk.detail.value.variants[0]?.allowances[0]
            ?.additionalCaps?.maximumTokenCount
          : undefined,
      ).toBe(60n);

      const denialRequest = create(AnswerAskRequestSchema, {
        askUid: pendingAsk.askUid,
        selectedOptionKey: "deny",
        idempotencyKey: "deny-blocked-budget",
      });
      const denied = second.answerBudgetAskIdempotent(
        denialRequest,
        "prn_owner",
        "prt_owner",
      );
      expect(denied.response.ask?.state).toBe(AskState.ANSWERED);
      expect(denied.envelopes).toHaveLength(2);
      expect(second.findDispatch("dsp_blocked")?.status)
        .toBe(DispatchStatus.FAILED);
      expect(second.findTurnView("trn_target_blocked")?.turn?.status)
        .toBe(TurnStatus.REJECTED);
      expect(second.findTurnView("trn_target_blocked")?.turn?.error?.code)
        .toBe(ErrorCode.FAILED_PRECONDITION);
      const sequenceAfterDenial = second.lastSequence("spc_alpha");
      expect(second.answerBudgetAskIdempotent(
        denialRequest,
        "prn_owner",
        "prt_owner",
      ).response).toEqual(denied.response);
      expect(second.lastSequence("spc_alpha")).toBe(sequenceAfterDenial);

      const changedDenial = clone(AnswerAskRequestSchema, denialRequest);
      changedDenial.selectedOptionKey = "approve_once";
      expect(() => second.answerBudgetAskIdempotent(
        changedDenial,
        "prn_owner",
        "prt_owner",
      )).toThrow("idempotency key conflicts");
      const lateDenial = clone(AnswerAskRequestSchema, denialRequest);
      lateDenial.idempotencyKey = "late-deny";
      expect(() => second.answerBudgetAskIdempotent(
        lateDenial,
        "prn_owner",
        "prt_owner",
      )).toThrow(DurableAskAlreadyResolvedError);
    } finally {
      second.close();
      first.close();
    }
  });

test("approves one exact persisted Budget override with split funding and replay", () => {
    const databasePath = path();
    let now = new Date(NOW);
    const policy = {
      revisionSha256: new Uint8Array(32).fill(41),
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
      () => new Date(now),
      { budgetAdmissionRuntimePolicy: policy },
    );
    seed(value);
    value.createBudget(
      BUDGET_UID,
      create(CreateBudgetRequestSchema, {
        budget: tokenDraft(100n),
        idempotencyKey: "override-budget",
      }),
      "prn_owner",
    );
    const admittedInput = dispatchAdmission(
      "dsp_override_base",
      "trn_override_base_input",
      "trn_override_base_target",
      "override-base",
    );
    value.createBudgetAdmittedDispatchIdempotent(
      "spc_alpha",
      admittedInput.append,
      admittedInput.response,
      admittedInput.idempotency,
      {
        askUid: "ask_00000000000070008000000000000040",
        controllerParticipantUid: "prt_budget_controller",
      },
    );
    now = new Date(NOW.getTime() + 1_000);
    const blockedInput = dispatchAdmission(
      "dsp_override",
      "trn_override_input",
      "trn_override_target",
      "override-blocked",
    );
    value.createBudgetAdmittedDispatchIdempotent(
      "spc_alpha",
      blockedInput.append,
      blockedInput.response,
      blockedInput.idempotency,
      {
        askUid: "ask_00000000000070008000000000000041",
        controllerParticipantUid: "prt_budget_controller",
      },
    );
    const request = create(AnswerAskRequestSchema, {
      askUid: "ask_00000000000070008000000000000041",
      selectedOptionKey: "approve_once",
      idempotencyKey: "approve-once",
    });
    const approved = value.answerBudgetAskIdempotent(
      request,
      "prn_owner",
      "prt_owner",
    );
    expect(approved.response.ask?.state).toBe(AskState.ANSWERED);
    expect(approved.response.ask?.resolution?.outcome.case).toBe("answer");
    expect(
      approved.response.ask?.resolution?.outcome.case === "answer" &&
        approved.response.ask.resolution.outcome.value.detail.case ===
          "budget"
        ? approved.response.ask.resolution.outcome.value.detail.value
          .appliedAllowances[0]?.additionalCaps?.maximumTokenCount
        : undefined,
    ).toBe(60n);
    expect(approved.envelopes).toHaveLength(2);
    expect(value.findDispatch("dsp_override")?.status)
      .toBe(DispatchStatus.RUNNING);
    expect(value.findDispatch("dsp_override")?.askUid).toBeUndefined();

    const raw = new Database(databasePath);
    try {
      const component = raw.query(
        `SELECT base_token_count, allowance_token_count
         FROM budget_override_reservation_components
         WHERE budget_uid = ? AND turn_uid = ?`,
      ).get(
        BUDGET_UID,
        "trn_override_target",
      ) as {
        base_token_count: Uint8Array;
        allowance_token_count: Uint8Array;
      };
      expect(decodeUint64(component.base_token_count)).toBe(20n);
      expect(decodeUint64(component.allowance_token_count)).toBe(60n);
      expect(
        (raw.query(
          "SELECT COUNT(*) AS count FROM budget_dispatch_overrides",
        ).get() as { count: number }).count,
      ).toBe(1);
    } finally {
      raw.close(false);
    }
    value.updateBudget(
      create(UpdateBudgetRequestSchema, {
        budgetUid: BUDGET_UID,
        budget: tokenDraft(90n),
        expectedRevisionCount: 1,
        idempotencyKey: "override-preserving-replan",
      }),
      "prn_owner",
    );
    const replanned = new Database(databasePath);
    try {
      const reservations = replanned.query(
        `SELECT turn_uid, remaining_token_count
         FROM budget_reservations
         WHERE budget_uid = ? AND released_at IS NULL
         ORDER BY admitted_at, dispatch_uid, turn_uid`,
      ).all(BUDGET_UID) as Array<{
        turn_uid: string;
        remaining_token_count: Uint8Array;
      }>;
      expect(reservations.map((row) => [
        row.turn_uid,
        decodeUint64(row.remaining_token_count),
      ])).toEqual([
        ["trn_override_base_target", 80n],
        ["trn_override_target", 70n],
      ]);
      const adjustment = replanned.query(
        `SELECT old_base_token_count, new_base_token_count,
                old_allowance_token_count, new_allowance_token_count
         FROM budget_override_component_adjustments
         WHERE budget_uid = ? AND turn_uid = ?`,
      ).get(BUDGET_UID, "trn_override_target") as {
        old_base_token_count: Uint8Array;
        new_base_token_count: Uint8Array;
        old_allowance_token_count: Uint8Array;
        new_allowance_token_count: Uint8Array;
      };
      expect([
        decodeUint64(adjustment.old_base_token_count),
        decodeUint64(adjustment.new_base_token_count),
        decodeUint64(adjustment.old_allowance_token_count),
        decodeUint64(adjustment.new_allowance_token_count),
      ]).toEqual([20n, 10n, 60n, 60n]);
    } finally {
      replanned.close(false);
    }
    value.updateBudget(
      create(UpdateBudgetRequestSchema, {
        budgetUid: BUDGET_UID,
        budget: tokenDraft(80n),
        expectedRevisionCount: 2,
        idempotencyKey: "override-preserving-replan-2",
      }),
      "prn_owner",
    );
    const sequential = new Database(databasePath);
    try {
      const adjustment = sequential.query(
        `SELECT new_base_token_count, new_allowance_token_count
         FROM budget_override_component_adjustments
         WHERE budget_uid = ? AND turn_uid = ? AND revision_count = 3`,
      ).get(BUDGET_UID, "trn_override_target") as {
        new_base_token_count: Uint8Array;
        new_allowance_token_count: Uint8Array;
      };
      expect([
        decodeUint64(adjustment.new_base_token_count),
        decodeUint64(adjustment.new_allowance_token_count),
      ]).toEqual([0n, 60n]);
    } finally {
      sequential.close(false);
    }
    const sequence = value.lastSequence("spc_alpha");
    value.close();
    value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(now),
      { budgetAdmissionRuntimePolicy: policy },
    );
    try {
      expect(value.answerBudgetAskIdempotent(
        request,
        "prn_owner",
        "prt_owner",
      ).response).toEqual(approved.response);
      expect(value.lastSequence("spc_alpha")).toBe(sequence);
    } finally {
      value.close();
    }
    const tampered = new Database(databasePath);
    try {
      tampered.exec(
        "DROP TRIGGER budget_override_component_adjustments_delete",
      );
      tampered.query(
        `DELETE FROM budget_override_component_adjustments
         WHERE budget_uid = ? AND turn_uid = ? AND revision_count = 3`,
      ).run(BUDGET_UID, "trn_override_target");
    } finally {
      tampered.close(false);
    }
    expect(() =>
      new DurableSpaceLedgerRepository(
        databasePath,
        () => new Date(now),
        { budgetAdmissionRuntimePolicy: policy },
      )
    ).toThrow("lost its component adjustment");
  });

test("expires a durable Budget Ask through the default denial transaction once", () => {
    const databasePath = path();
    let now = new Date(NOW);
    const policy = {
      revisionSha256: new Uint8Array(32).fill(42),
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
      () => new Date(now),
      { budgetAdmissionRuntimePolicy: policy },
    );
    seed(value);
    value.createBudget(
      BUDGET_UID,
      create(CreateBudgetRequestSchema, {
        budget: tokenDraft(100n),
        idempotencyKey: "expiry-budget",
      }),
      "prn_owner",
    );
    for (const [suffix, key, askSuffix] of [
      ["expiry_base", "expiry-base", "42"],
      ["expiry_blocked", "expiry-blocked", "43"],
    ] as const) {
      const input = dispatchAdmission(
        `dsp_${suffix}`,
        `trn_${suffix}_input`,
        `trn_${suffix}_target`,
        key,
      );
      value.createBudgetAdmittedDispatchIdempotent(
        "spc_alpha",
        input.append,
        input.response,
        input.idempotency,
        {
          askUid:
            `ask_000000000000700080000000000000${askSuffix}`,
          controllerParticipantUid: "prt_budget_controller",
        },
      );
    }
    expect(value.findDispatch("dsp_expiry_blocked")?.status)
      .toBe(DispatchStatus.BLOCKED);
    const before = value.lastSequence("spc_alpha");
    value.close();

    now = new Date(NOW.getTime() + 86_400_000);
    value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(now),
      { budgetAdmissionRuntimePolicy: policy },
    );
    try {
      expect(value.materializeExpiredBudgetAsks()).toEqual([]);
      expect(value.findDispatch("dsp_expiry_blocked")?.status)
        .toBe(DispatchStatus.FAILED);
      expect(value.findTurnView("trn_expiry_blocked_target")?.turn?.status)
        .toBe(TurnStatus.REJECTED);
      expect(value.lastSequence("spc_alpha")).toBe(before + 2n);
      const raw = new Database(databasePath);
      try {
        expect(
          (raw.query(
            `SELECT resolved_seq IS NOT NULL AS resolved
             FROM ask_expiry_schedule WHERE ask_uid = ?`,
          ).get(
            "ask_00000000000070008000000000000043",
          ) as { resolved: number }).resolved,
        ).toBe(1);
      } finally {
        raw.close(false);
      }
    } finally {
      value.close();
    }
  });

test("admits and globally replans rolling holds across restart", () => {
    const databasePath = path();
    let now = new Date(NOW);
    const policy = {
      revisionSha256: new Uint8Array(32).fill(38),
      resolveTarget: () => ({
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        finiteReservationCaps: create(UsageCapsSchema, {
          maximumTokenCount: 80n,
        }),
      }),
    };
    const first = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(now),
      { budgetAdmissionRuntimePolicy: policy },
    );
    seed(first);
    first.createBudget(
      BUDGET_UID,
      create(CreateBudgetRequestSchema, {
        budget: rollingTokenDraft(100n),
        idempotencyKey: "rolling-token-budget",
      }),
      "prn_owner",
    );
    const second = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(now),
      { budgetAdmissionRuntimePolicy: policy },
    );
    try {
      const admittedInput = dispatchAdmission(
        "dsp_rolling_admitted",
        "trn_input_rolling_admitted",
        "trn_target_rolling_admitted",
        "rolling-admitted",
      );
      expect(first.createBudgetAdmittedDispatchIdempotent(
        "spc_alpha",
        admittedInput.append,
        admittedInput.response,
        admittedInput.idempotency,
        {
          askUid: "ask_00000000000070008000000000000038",
          controllerParticipantUid: "prt_budget_controller",
        },
      ).response.dispatch?.status).toBe(DispatchStatus.RUNNING);
      now = new Date(NOW.getTime() + 2_000);
      const blockedInput = dispatchAdmission(
        "dsp_rolling_blocked",
        "trn_input_rolling_blocked",
        "trn_target_rolling_blocked",
        "rolling-blocked",
      );
      expect(second.createBudgetAdmittedDispatchIdempotent(
        "spc_alpha",
        blockedInput.append,
        blockedInput.response,
        blockedInput.idempotency,
        {
          askUid: "ask_00000000000070008000000000000039",
          controllerParticipantUid: "prt_budget_controller",
        },
      ).response.dispatch?.status).toBe(DispatchStatus.BLOCKED);
      expect(
        second.findBudget(BUDGET_UID)?.currentWindow?.reserved
          ?.estimatedCompletionTokenCount,
      ).toBe(80n);
      second.updateBudget(
        create(UpdateBudgetRequestSchema, {
          budgetUid: BUDGET_UID,
          budget: rollingTokenDraft(50n),
          expectedRevisionCount: 1,
          idempotencyKey: "rolling-global-replan",
        }),
        "prn_owner",
      );
      expect(
        first.findBudget(BUDGET_UID)?.currentWindow?.reserved
          ?.estimatedCompletionTokenCount,
      ).toBe(50n);
    } finally {
      second.close();
      first.close();
    }
    const reopened = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(now),
      { budgetAdmissionRuntimePolicy: policy },
    );
    try {
      expect(
        reopened.findBudget(BUDGET_UID)?.currentWindow?.remainingCaps
          ?.maximumTokenCount,
      ).toBe(0n);
      const raw = new Database(databasePath);
      try {
        expect(
          (raw.query(
            `SELECT COUNT(*) AS count FROM budget_cap_replans
             WHERE policy_revision_sha256 != zeroblob(32)`,
          ).get() as { count: number }).count,
        ).toBe(1);
      } finally {
        raw.close(false);
      }
    } finally {
      reopened.close();
    }
  });
});
