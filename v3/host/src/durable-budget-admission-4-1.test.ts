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
  createHash,
} from "node:crypto";
import {
  DispatchUsageCapsSchema,
  TurnUsageSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateBudgetRequestSchema,
  ReportUsageRequestSchema,
  ReportUsageResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  ExecutionAuthoritySchema,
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
  seed,
  tokenDraft,
} from "./durable-budget-admission-helpers.ts";

describe("durable Budget admission foundation", () => {
test("charges aggregate-only overrun truthfully and stops without BudgetExceeded", () => {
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
      allocateAggregate: ({
        requestedAggregateCaps,
        targets,
      }: {
        requestedAggregateCaps: MessageShape<typeof UsageCapsSchema>;
        targets: readonly {
          participant: MessageShape<typeof ParticipantSchema>;
        }[];
      }) => targets.map((target) => ({
        participantUid: target.participant.participantUid,
        caps: clone(UsageCapsSchema, requestedAggregateCaps),
      })),
    };
    let value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    seed(value);
    const input = dispatchAdmission(
      "dsp_aggregate_overrun",
      "trn_input_aggregate_overrun",
      "trn_target_aggregate_overrun",
      "cost-admission",
    );
    const created = input.append.event.event;
    if (created.case !== "dispatchCreated") throw new Error("bad fixture");
    const aggregateCaps = create(DispatchUsageCapsSchema, {
      aggregateCaps: create(UsageCapsSchema, {
        maximumTokenCount: 50n,
      }),
    });
    created.value.dispatch!.requestedUsageCaps = aggregateCaps;
    input.response.dispatch!.requestedUsageCaps = clone(
      DispatchUsageCapsSchema,
      aggregateCaps,
    );
    value.createBudgetAdmittedDispatchIdempotent(
      "spc_alpha",
      input.append,
      input.response,
      input.idempotency,
      {
        askUid: "ask_00000000000070008000000000000009",
        controllerParticipantUid: "prt_budget_controller",
      },
    );
    const execution = executionFor(
      "dsp_aggregate_overrun",
      "trn_input_aggregate_overrun",
      "trn_target_aggregate_overrun",
    );
    execution.lease.authority!.resources!.maximumTokenCount = 50n;
    execution.lease.authority!.resources!.maximumCost = undefined;
    execution.lease.authoritySha256 = createHash("sha256")
      .update(canonicalProtoBytes(
        ExecutionAuthoritySchema,
        execution.lease.authority!,
      ))
      .digest();
    try {
      value.issueAgentTurnExecutionLease(
        execution.lease,
        execution.session,
        execution.context,
      );
      value.consumeExecutionLease(create(ConsumeExecutionLeaseRequestSchema, {
        executionLeaseUid: execution.lease.executionLeaseUid,
        workerRef: execution.lease.workerRef,
        nonce: execution.lease.nonce,
        hostSignature: execution.lease.hostSignature,
      }));
      const report = create(ReportUsageRequestSchema, {
        executionLeaseUid: execution.lease.executionLeaseUid,
        leaseCumulativeUsage: create(TurnUsageSchema, {
          promptTokenCount: 60n,
        }),
        sourceEvidenceSha256: new Uint8Array(32).fill(10),
        idempotencyKey: "aggregate-overrun-60",
      });
      const response = value.reportAgentTurnLeaseUsage(
        execution.lease.workerRef,
        report,
      );
      expect(response.stopRequired).toBe(true);
      expect(response.exceeded).toBeUndefined();
      expect(response.dispatchAggregateUsageCapExceeded).toMatchObject({
        dispatchUid: "dsp_aggregate_overrun",
        turnUid: "trn_target_aggregate_overrun",
      });
      expect(
        response.dispatchAggregateUsageCapExceeded?.violations,
      ).toHaveLength(1);
      expect(
        response.dispatchAggregateUsageCapExceeded?.violations[0]
          ?.charged?.quantity,
      ).toEqual({ case: "tokenCount", value: 60n });
      expect(
        response.dispatchAggregateUsageCapExceeded?.violations[0]
          ?.allocationRemaining?.quantity,
      ).toEqual({ case: "tokenCount", value: 50n });
      expect(
        response.dispatchAggregateUsageCapExceeded?.violations[0]
          ?.limit?.quantity,
      ).toEqual({ case: "tokenCount", value: 50n });
      expect(value.reportAgentTurnLeaseUsage(
        execution.lease.workerRef,
        report,
      )).toEqual(response);
      const raw = new Database(databasePath);
      try {
        const reservation = raw.query(
          `SELECT spent_amount, reserved_amount
           FROM dispatch_aggregate_reservations
           WHERE dispatch_uid = ? AND limit_kind = 1`,
        ).get("dsp_aggregate_overrun") as {
          spent_amount: Uint8Array;
          reserved_amount: Uint8Array;
        };
        expect(decodeUint64(reservation.spent_amount)).toBe(60n);
        expect(decodeUint64(reservation.reserved_amount)).toBe(0n);
        expect(
          (raw.query(
            "SELECT COUNT(*) AS count FROM budget_charge_entries",
          ).get() as { count: number }).count,
        ).toBe(0);
        expect(
          (raw.query(
            `SELECT COUNT(*) AS count
             FROM dispatch_aggregate_charge_entries`,
          ).get() as { count: number }).count,
        ).toBe(1);
      } finally {
        raw.close(false);
      }
      value.close();
      value = new DurableSpaceLedgerRepository(
        databasePath,
        () => new Date(NOW),
        { budgetAdmissionRuntimePolicy: policy },
      );
      const restartReplay = value.reportAgentTurnLeaseUsage(
        execution.lease.workerRef,
        report,
      );
      expect(canonicalProtoBytes(
        ReportUsageResponseSchema,
        restartReplay,
      )).toEqual(canonicalProtoBytes(ReportUsageResponseSchema, response));
      const afterRestart = new Database(databasePath);
      try {
        expect(
          (afterRestart.query(
            `SELECT COUNT(*) AS count
             FROM dispatch_aggregate_charge_entries`,
          ).get() as { count: number }).count,
        ).toBe(1);
      } finally {
        afterRestart.close(false);
      }
    } finally {
      value.close();
    }
  });

test("returns distinct Budget and aggregate violations for one accepted report", () => {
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
      allocateAggregate: ({
        requestedAggregateCaps,
        targets,
      }: {
        requestedAggregateCaps: MessageShape<typeof UsageCapsSchema>;
        targets: readonly {
          participant: MessageShape<typeof ParticipantSchema>;
        }[];
      }) => targets.map((target) => ({
        participantUid: target.participant.participantUid,
        caps: clone(UsageCapsSchema, requestedAggregateCaps),
      })),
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
        budget: tokenDraft(80n),
        idempotencyKey: "combined-overrun-budget",
      }),
      "prn_owner",
    );
    const input = dispatchAdmission(
      "dsp_combined_overrun",
      "trn_input_combined_overrun",
      "trn_target_combined_overrun",
      "cost-admission",
    );
    const created = input.append.event.event;
    if (created.case !== "dispatchCreated") throw new Error("bad fixture");
    const aggregateCaps = create(DispatchUsageCapsSchema, {
      aggregateCaps: create(UsageCapsSchema, {
        maximumTokenCount: 50n,
      }),
    });
    created.value.dispatch!.requestedUsageCaps = aggregateCaps;
    input.response.dispatch!.requestedUsageCaps = clone(
      DispatchUsageCapsSchema,
      aggregateCaps,
    );
    value.createBudgetAdmittedDispatchIdempotent(
      "spc_alpha",
      input.append,
      input.response,
      input.idempotency,
      {
        askUid: "ask_0000000000007000800000000000000a",
        controllerParticipantUid: "prt_budget_controller",
      },
    );
    const execution = executionFor(
      "dsp_combined_overrun",
      "trn_input_combined_overrun",
      "trn_target_combined_overrun",
    );
    execution.lease.authority!.resources!.maximumTokenCount = 50n;
    execution.lease.authority!.resources!.maximumCost = undefined;
    execution.lease.authoritySha256 = createHash("sha256")
      .update(canonicalProtoBytes(
        ExecutionAuthoritySchema,
        execution.lease.authority!,
      ))
      .digest();
    try {
      value.issueAgentTurnExecutionLease(
        execution.lease,
        execution.session,
        execution.context,
      );
      value.consumeExecutionLease(create(ConsumeExecutionLeaseRequestSchema, {
        executionLeaseUid: execution.lease.executionLeaseUid,
        workerRef: execution.lease.workerRef,
        nonce: execution.lease.nonce,
        hostSignature: execution.lease.hostSignature,
      }));
      const report = create(ReportUsageRequestSchema, {
        executionLeaseUid: execution.lease.executionLeaseUid,
        leaseCumulativeUsage: create(TurnUsageSchema, {
          promptTokenCount: 90n,
        }),
        sourceEvidenceSha256: new Uint8Array(32).fill(11),
        idempotencyKey: "combined-overrun-90",
      });
      const response = value.reportAgentTurnLeaseUsage(
        execution.lease.workerRef,
        report,
      );
      expect(response.stopRequired).toBe(true);
      expect(response.exceeded).toMatchObject({
        dispatchUid: "dsp_combined_overrun",
        turnUid: "trn_target_combined_overrun",
      });
      expect(response.exceeded?.violations).toHaveLength(1);
      expect(response.exceeded?.violations[0]?.budgetUid).toBe(BUDGET_UID);
      expect(response.dispatchAggregateUsageCapExceeded).toMatchObject({
        dispatchUid: "dsp_combined_overrun",
        turnUid: "trn_target_combined_overrun",
      });
      expect(
        response.dispatchAggregateUsageCapExceeded?.violations,
      ).toHaveLength(1);
      expect(
        response.dispatchAggregateUsageCapExceeded?.violations[0]
          ?.charged?.quantity,
      ).toEqual({ case: "tokenCount", value: 90n });
      expect(
        response.dispatchAggregateUsageCapExceeded?.violations[0]
          ?.allocationRemaining?.quantity,
      ).toEqual({ case: "tokenCount", value: 50n });
      expect(
        response.dispatchAggregateUsageCapExceeded?.violations[0]
          ?.limit?.quantity,
      ).toEqual({ case: "tokenCount", value: 50n });
      expect(value.reportAgentTurnLeaseUsage(
        execution.lease.workerRef,
        report,
      )).toEqual(response);
    } finally {
      value.close();
    }
  });
});
