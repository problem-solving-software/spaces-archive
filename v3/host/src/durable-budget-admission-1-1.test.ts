import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
  type MessageShape,
} from "@bufbuild/protobuf";
import {
  DispatchSchema,
  DispatchStatus,
  DispatchTargetSchema,
  DispatchUsageCapsSchema,
  TargetUsageCapsSchema,
  TurnSchema,
  TurnStatus,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateDispatchRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  CreateBudgetRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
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
  path,
  seed,
  tokenDraft,
} from "./durable-budget-admission-helpers.ts";

describe("durable Budget admission foundation", () => {
test("counts provisional reservations across every target in one Dispatch", () => {
    const databasePath = path();
    const policy = {
      revisionSha256: new Uint8Array(32).fill(6),
      resolveTarget: () => ({
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        finiteReservationCaps: create(UsageCapsSchema, {
          maximumTokenCount: 80n,
        }),
      }),
    };
    const value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    seed(value);
    const budget = tokenDraft(100n);
    budget.scope!.participantUid = undefined;
    value.createBudget(
      BUDGET_UID,
      create(CreateBudgetRequestSchema, {
        budget,
        idempotencyKey: "shared-token-budget",
      }),
      "prn_owner",
    );
    const input = dispatchAdmission(
      "dsp_multi",
      "trn_input_multi",
      "trn_target_multi_one",
      "multi",
    );
    const created = input.append.event.event;
    if (created.case !== "dispatchCreated") throw new Error("bad fixture");
    const secondTurn = clone(TurnSchema, created.value.targetTurns[0]!);
    secondTurn.turnUid = "trn_target_multi_two";
    secondTurn.participantUid = "prt_agent_two";
    created.value.targetTurns.push(secondTurn);
    const changedDispatch = clone(
      DispatchSchema,
      created.value.dispatch!,
    );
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
    try {
      const result = value.createBudgetAdmittedDispatchIdempotent(
        "spc_alpha",
        input.append,
        input.response,
        input.idempotency,
        {
          askUid: "ask_00000000000070008000000000000004",
          controllerParticipantUid: "prt_budget_controller",
        },
      );
      expect(result.response.dispatch?.status).toBe(DispatchStatus.BLOCKED);
      const raw = new Database(databasePath);
      try {
        expect(
          (raw.query(
            "SELECT COUNT(*) AS count FROM budget_reservations",
          ).get() as { count: number }).count,
        ).toBe(0);
      } finally {
        raw.close(false);
      }
    } finally {
      value.close();
    }
  });

test("enforces caller target ceilings and durably allocates aggregate caps", () => {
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
      allocateAggregate: ({
        requestedAggregateCaps,
        targets,
      }: {
        requestedAggregateCaps: MessageShape<typeof UsageCapsSchema>;
        targets: readonly {
          participant: MessageShape<typeof ParticipantSchema>;
          finiteReservationCaps: MessageShape<typeof UsageCapsSchema>;
        }[];
      }) => targets.map((target) => ({
        participantUid: target.participant.participantUid,
        caps: create(UsageCapsSchema, {
          maximumTokenCount:
            requestedAggregateCaps.maximumTokenCount! <
                target.finiteReservationCaps.maximumTokenCount!
              ? requestedAggregateCaps.maximumTokenCount
              : target.finiteReservationCaps.maximumTokenCount,
        }),
      })),
    };
    const value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    seed(value);
    const input = dispatchAdmission(
      "dsp_target_cap",
      "trn_input_target_cap",
      "trn_target_cap",
      "target-cap",
    );
    const capped = create(DispatchUsageCapsSchema, {
      targetCaps: [create(TargetUsageCapsSchema, {
        participantUid: "prt_agent",
        caps: create(UsageCapsSchema, { maximumTokenCount: 50n }),
      })],
    });
    const created = input.append.event.event;
    if (created.case !== "dispatchCreated") throw new Error("bad fixture");
    created.value.dispatch!.requestedUsageCaps = capped;
    input.response.dispatch!.requestedUsageCaps = clone(
      DispatchUsageCapsSchema,
      capped,
    );
    try {
      const admitted = value.createBudgetAdmittedDispatchIdempotent(
        "spc_alpha",
        input.append,
        input.response,
        input.idempotency,
        {
          askUid: "ask_00000000000070008000000000000005",
          controllerParticipantUid: "prt_budget_controller",
        },
      );
      expect(
        admitted.response.dispatch?.effectiveUsageCaps?.targetCaps[0]?.caps
          ?.maximumTokenCount,
      ).toBe(50n);

      const aggregate = dispatchAdmission(
        "dsp_aggregate_cap",
        "trn_input_aggregate_cap",
        "trn_target_aggregate_cap",
        "aggregate-cap",
      );
      const aggregateCreated = aggregate.append.event.event;
      if (aggregateCreated.case !== "dispatchCreated") {
        throw new Error("bad fixture");
      }
      const aggregateCaps = create(DispatchUsageCapsSchema, {
        aggregateCaps: create(UsageCapsSchema, {
          maximumTokenCount: 50n,
        }),
      });
      aggregateCreated.value.dispatch!.requestedUsageCaps = aggregateCaps;
      aggregate.response.dispatch!.requestedUsageCaps = clone(
        DispatchUsageCapsSchema,
        aggregateCaps,
      );
      const aggregateAdmission =
        value.createBudgetAdmittedDispatchIdempotent(
        "spc_alpha",
        aggregate.append,
        aggregate.response,
        aggregate.idempotency,
        {
          askUid: "ask_00000000000070008000000000000006",
          controllerParticipantUid: "prt_budget_controller",
        },
      );
      expect(
        aggregateAdmission.response.dispatch?.effectiveUsageCaps
          ?.aggregateCaps?.maximumTokenCount,
      ).toBe(50n);
      expect(
        aggregateAdmission.response.dispatch?.effectiveUsageCaps
          ?.targetCaps[0]?.caps?.maximumTokenCount,
      ).toBe(50n);
      const raw = new Database(databasePath);
      try {
        expect(
          (raw.query(
            `SELECT maximum_amount, spent_amount, reserved_amount
             FROM dispatch_aggregate_reservations
             WHERE dispatch_uid = ? AND limit_kind = 1`,
          ).get("dsp_aggregate_cap") as {
            maximum_amount: Uint8Array;
            spent_amount: Uint8Array;
            reserved_amount: Uint8Array;
          }).reserved_amount,
        ).toEqual(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 50]));
        expect(
          (raw.query(
            `SELECT COUNT(*) AS count
             FROM dispatch_target_aggregate_allocations
             WHERE dispatch_uid = ?`,
          ).get("dsp_aggregate_cap") as { count: number }).count,
        ).toBe(1);
      } finally {
        raw.close(false);
      }
    } finally {
      value.close();
    }
  });

test("allocates one aggregate-only cap across ordered targets and survives restart", () => {
    const databasePath = path();
    const policy = {
      revisionSha256: new Uint8Array(32).fill(6),
      resolveTarget: () => ({
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        finiteReservationCaps: create(UsageCapsSchema, {
          maximumTokenCount: 80n,
        }),
      }),
      allocateAggregate: ({
        targets,
      }: {
        targets: readonly {
          participant: MessageShape<typeof ParticipantSchema>;
        }[];
      }) => targets.map((target, index) => ({
        participantUid: target.participant.participantUid,
        caps: create(UsageCapsSchema, {
          maximumTokenCount: index === 0 ? 80n : 20n,
        }),
      })),
    };
    const value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    seed(value);
    const input = dispatchAdmission(
      "dsp_aggregate_multi",
      "trn_input_aggregate_multi",
      "trn_target_aggregate_multi_one",
      "aggregate-multi",
    );
    const created = input.append.event.event;
    if (created.case !== "dispatchCreated") throw new Error("bad fixture");
    const secondTurn = clone(TurnSchema, created.value.targetTurns[0]!);
    secondTurn.turnUid = "trn_target_aggregate_multi_two";
    secondTurn.participantUid = "prt_agent_two";
    created.value.targetTurns.push(secondTurn);
    const changedDispatch = clone(DispatchSchema, created.value.dispatch!);
    changedDispatch.targets.push(create(DispatchTargetSchema, {
      participantUid: secondTurn.participantUid,
      turnUid: secondTurn.turnUid,
      turnStatus: TurnStatus.QUEUED,
    }));
    changedDispatch.requestedUsageCaps = create(DispatchUsageCapsSchema, {
      aggregateCaps: create(UsageCapsSchema, {
        maximumTokenCount: 100n,
      }),
    });
    created.value.dispatch = changedDispatch;
    input.response.dispatch = clone(DispatchSchema, changedDispatch);
    input.request.targetParticipantUids.push(secondTurn.participantUid);
    input.idempotency.requestBytes = canonicalProtoBytes(
      CreateDispatchRequestSchema,
      input.request,
    );
    try {
      const admitted = value.createBudgetAdmittedDispatchIdempotent(
        "spc_alpha",
        input.append,
        input.response,
        input.idempotency,
        {
          askUid: "ask_00000000000070008000000000000008",
          controllerParticipantUid: "prt_budget_controller",
        },
      );
      expect(
        admitted.response.dispatch?.effectiveUsageCaps?.targetCaps.map(
          (target) => target.caps?.maximumTokenCount,
        ),
      ).toEqual([80n, 20n]);
      const raw = new Database(databasePath);
      try {
        expect(
          (raw.query(
            "SELECT COUNT(*) AS count FROM budget_reservations",
          ).get() as { count: number }).count,
        ).toBe(0);
        expect(
          (raw.query(
            `SELECT reserved_amount FROM dispatch_aggregate_reservations
             WHERE dispatch_uid = ? AND limit_kind = 1`,
          ).get("dsp_aggregate_multi") as {
            reserved_amount: Uint8Array;
          }).reserved_amount,
        ).toEqual(new Uint8Array([0, 0, 0, 0, 0, 0, 0, 100]));
        expect(
          (raw.query(
            `SELECT total_amount
             FROM dispatch_target_aggregate_allocations
             WHERE dispatch_uid = ? ORDER BY turn_uid`,
          ).all("dsp_aggregate_multi") as Array<{
            total_amount: Uint8Array;
          }>).map((row) => decodeUint64(row.total_amount)),
        ).toEqual([80n, 20n]);
      } finally {
        raw.close(false);
      }
    } finally {
      value.close();
    }
    const reopened = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    try {
      expect(
        reopened.findDispatch("dsp_aggregate_multi")
          ?.effectiveUsageCaps?.aggregateCaps?.maximumTokenCount,
      ).toBe(100n);
    } finally {
      reopened.close();
    }
  });

test("releases an unleased cancelled target hold in the terminal transaction", () => {
    const databasePath = path();
    const policy = {
      revisionSha256: new Uint8Array(32).fill(4),
      resolveTarget: () => ({
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        finiteReservationCaps: create(UsageCapsSchema, {
          maximumTokenCount: 80n,
        }),
      }),
    };
    const value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    seed(value);
    value.createBudget(
      BUDGET_UID,
      create(CreateBudgetRequestSchema, {
        budget: tokenDraft(100n),
        idempotencyKey: "cancel-budget",
      }),
      "prn_owner",
    );
    const input = dispatchAdmission(
      "dsp_cancel_budget",
      "trn_input_cancel_budget",
      "trn_target_cancel_budget",
      "cancel-budget-dispatch",
    );
    input.append.emittedAt = new Date("2026-08-18T12:00:00.000Z");
    value.createBudgetAdmittedDispatchIdempotent(
      "spc_alpha",
      input.append,
      input.response,
      input.idempotency,
      {
        askUid: "ask_00000000000070008000000000000007",
        controllerParticipantUid: "prt_budget_controller",
      },
    );
    try {
      expect(
        value.findBudget(BUDGET_UID)?.currentWindow?.reserved
          ?.estimatedCompletionTokenCount,
      ).toBe(80n);
      const raw = new Database(databasePath);
      const projected = raw.query(
        `SELECT reserved_token_count FROM budget_windows
         WHERE budget_uid = ?`,
      ).get(BUDGET_UID) as { reserved_token_count: Uint8Array };
      raw.query(
        `UPDATE budget_windows SET reserved_token_count = zeroblob(8)
         WHERE budget_uid = ?`,
      ).run(BUDGET_UID);
      expect(() => value.findBudget(BUDGET_UID))
        .toThrow("counters are inconsistent");
      raw.query(
        `UPDATE budget_windows SET reserved_token_count = ?
         WHERE budget_uid = ?`,
      ).run(projected.reserved_token_count, BUDGET_UID);
      raw.close(false);
      value.cancelUnleasedQueuedAgentTurn(
        "trn_target_cancel_budget",
        "prt_owner",
        "turn_cancelled",
        NOW,
      );
      expect(
        value.findBudget(BUDGET_UID)?.currentWindow?.reserved
          ?.estimatedCompletionTokenCount,
      ).toBe(0n);
    } finally {
      value.close();
    }
  });
});
