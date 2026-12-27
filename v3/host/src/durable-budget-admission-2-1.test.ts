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
  MonetaryAmountSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  BudgetDraftSchema,
  CreateBudgetRequestSchema,
  UpdateBudgetRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  ExecutionAuthoritySchema,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ConsumeExecutionLeaseRequestSchema,
  RevokeExecutionLeaseRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  HostUsagePricingCatalog,
} from "./host-usage-pricing.ts";
import {
  BUDGET_UID,
  NOW,
  decodeUint64,
  dispatchAdmission,
  draft,
  executionFor,
  path,
  prepareCapInvalidatedLease,
  seed,
  timestamp,
  tokenDraft,
} from "./durable-budget-admission-helpers.ts";

describe("durable Budget admission foundation", () => {
test("records cost-only replans and zero-child decreases across restart", () => {
    const costDatabasePath = path();
    const catalog = new HostUsagePricingCatalog({
      entries: [{
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        currencyRef: "USD",
        validFrom: timestamp(new Date(NOW.getTime() - 86_400_000)),
        validBefore: timestamp(new Date(NOW.getTime() + 86_400_000)),
        uncachedPromptMicrosPerMillionTokens: 1_000_000n,
        cachedPromptMicrosPerMillionTokens: 1_000_000n,
        completionMicrosPerMillionTokens: 1_000_000n,
        policyRef: "pricing.test/v1",
        policyRevisionSha256: new Uint8Array(32).fill(20),
      }],
    });
    const basis = catalog.resolve({
      harnessRef: "harness.test",
      providerRef: "provider.test",
      modelRef: "model.test",
      currencyRef: "USD",
      issuedAt: timestamp(NOW),
      expiresAt: timestamp(new Date(NOW.getTime() + 60 * 60 * 1_000)),
    })!;
    const costPolicy = {
      revisionSha256: new Uint8Array(32).fill(20),
      resolveTarget: () => ({
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        finiteReservationCaps: create(UsageCapsSchema, {
          maximumCost: create(MonetaryAmountSchema, {
            currencyRef: "USD",
            amountMicros: 80n,
          }),
        }),
        pricingBasis: basis,
        validBefore: basis.validBefore,
      }),
    };
    let value = new DurableSpaceLedgerRepository(
      costDatabasePath,
      () => new Date(NOW),
      {
        budgetAdmissionRuntimePolicy: costPolicy,
        usagePricingCatalog: catalog,
      },
    );
    seed(value);
    const costBudget = draft("Cost-only replan");
    costBudget.caps = create(UsageCapsSchema, {
      maximumCost: create(MonetaryAmountSchema, {
        currencyRef: "USD",
        amountMicros: 100n,
      }),
    });
    costBudget.warningThresholdPercents = [];
    value.createBudget(
      BUDGET_UID,
      create(CreateBudgetRequestSchema, {
        budget: costBudget,
        idempotencyKey: "cost-only-replan-budget",
      }),
      "prn_owner",
    );
    const admitted = dispatchAdmission(
      "dsp_cost_only_replan",
      "trn_input_cost_only_replan",
      "trn_target_cost_only_replan",
      "cost-admission",
    );
    value.createBudgetAdmittedDispatchIdempotent(
      "spc_alpha",
      admitted.append,
      admitted.response,
      admitted.idempotency,
      {
        askUid: "ask_00000000000070008000000000000020",
        controllerParticipantUid: "prt_budget_controller",
      },
    );
    const nextCost = clone(BudgetDraftSchema, costBudget);
    nextCost.caps!.maximumCost!.amountMicros = 50n;
    value.updateBudget(
      create(UpdateBudgetRequestSchema, {
        budgetUid: BUDGET_UID,
        budget: nextCost,
        expectedRevisionCount: 1,
        idempotencyKey: "cost-only-replan-update",
      }),
      "prn_owner",
    );
    const raw = new Database(costDatabasePath);
    try {
      const adjustment = raw.query(
        `SELECT old_remaining_token_count, new_remaining_token_count,
                released_token_count, old_remaining_cost_micros,
                new_remaining_cost_micros, released_cost_micros
         FROM budget_reservation_adjustments`,
      ).get() as {
        old_remaining_token_count: Uint8Array | null;
        new_remaining_token_count: Uint8Array | null;
        released_token_count: Uint8Array;
        old_remaining_cost_micros: Uint8Array;
        new_remaining_cost_micros: Uint8Array;
        released_cost_micros: Uint8Array;
      };
      expect(adjustment.old_remaining_token_count).toBeNull();
      expect(adjustment.new_remaining_token_count).toBeNull();
      expect(decodeUint64(adjustment.released_token_count)).toBe(0n);
      expect(decodeUint64(adjustment.old_remaining_cost_micros)).toBe(80n);
      expect(decodeUint64(adjustment.new_remaining_cost_micros)).toBe(50n);
      expect(decodeUint64(adjustment.released_cost_micros)).toBe(30n);
    } finally {
      raw.close(false);
    }
    value.close();
    value = new DurableSpaceLedgerRepository(
      costDatabasePath,
      () => new Date(NOW),
      {
        budgetAdmissionRuntimePolicy: costPolicy,
        usagePricingCatalog: catalog,
      },
    );
    value.close();

    const zeroDatabasePath = path();
    const tokenPolicy = {
      revisionSha256: new Uint8Array(32).fill(21),
      resolveTarget: () => ({
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        finiteReservationCaps: create(UsageCapsSchema, {
          maximumTokenCount: 80n,
        }),
      }),
    };
    value = new DurableSpaceLedgerRepository(
      zeroDatabasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: tokenPolicy },
    );
    seed(value);
    value.createBudget(
      BUDGET_UID,
      create(CreateBudgetRequestSchema, {
        budget: tokenDraft(200n),
        idempotencyKey: "zero-child-replan-budget",
      }),
      "prn_owner",
    );
    const zeroAdmitted = dispatchAdmission(
      "dsp_zero_child_replan",
      "trn_input_zero_child_replan",
      "trn_target_zero_child_replan",
      "zero-child-replan",
    );
    value.createBudgetAdmittedDispatchIdempotent(
      "spc_alpha",
      zeroAdmitted.append,
      zeroAdmitted.response,
      zeroAdmitted.idempotency,
      {
        askUid: "ask_00000000000070008000000000000021",
        controllerParticipantUid: "prt_budget_controller",
      },
    );
    value.updateBudget(
      create(UpdateBudgetRequestSchema, {
        budgetUid: BUDGET_UID,
        budget: tokenDraft(100n),
        expectedRevisionCount: 1,
        idempotencyKey: "zero-child-replan-update",
      }),
      "prn_owner",
    );
    const zeroRaw = new Database(zeroDatabasePath);
    try {
      expect(
        (zeroRaw.query(
          "SELECT COUNT(*) AS count FROM budget_cap_replans",
        ).get() as { count: number }).count,
      ).toBe(1);
      expect(
        (zeroRaw.query(
          "SELECT COUNT(*) AS count FROM budget_reservation_adjustments",
        ).get() as { count: number }).count,
      ).toBe(0);
    } finally {
      zeroRaw.close(false);
    }
    value.close();
    value = new DurableSpaceLedgerRepository(
      zeroDatabasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: tokenPolicy },
    );
    try {
      expect(
        value.findBudget(BUDGET_UID)?.currentWindow?.reserved
          ?.estimatedCompletionTokenCount,
      ).toBe(80n);
    } finally {
      value.close();
    }
  });

test("replans token and cost while preserving aggregate replacement identity", () => {
    const databasePath = path();
    const catalog = new HostUsagePricingCatalog({
      entries: [{
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        currencyRef: "USD",
        validFrom: timestamp(new Date(NOW.getTime() - 86_400_000)),
        validBefore: timestamp(new Date(NOW.getTime() + 86_400_000)),
        uncachedPromptMicrosPerMillionTokens: 1_000_000n,
        cachedPromptMicrosPerMillionTokens: 1_000_000n,
        completionMicrosPerMillionTokens: 1_000_000n,
        policyRef: "pricing.test/v1",
        policyRevisionSha256: new Uint8Array(32).fill(18),
      }],
    });
    const basis = catalog.resolve({
      harnessRef: "harness.test",
      providerRef: "provider.test",
      modelRef: "model.test",
      currencyRef: "USD",
      issuedAt: timestamp(NOW),
      expiresAt: timestamp(new Date(NOW.getTime() + 60 * 60 * 1_000)),
    })!;
    const policy = {
      revisionSha256: new Uint8Array(32).fill(18),
      resolveTarget: () => ({
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        finiteReservationCaps: create(UsageCapsSchema, {
          maximumTokenCount: 80n,
          maximumCost: create(MonetaryAmountSchema, {
            currencyRef: "USD",
            amountMicros: 80n,
          }),
        }),
        pricingBasis: basis,
        validBefore: basis.validBefore,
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
      {
        budgetAdmissionRuntimePolicy: policy,
        usagePricingCatalog: catalog,
      },
    );
    seed(value);
    const budget = draft("Combined replan budget");
    budget.caps = create(UsageCapsSchema, {
      maximumTokenCount: 100n,
      maximumCost: create(MonetaryAmountSchema, {
        currencyRef: "USD",
        amountMicros: 100n,
      }),
    });
    budget.warningThresholdPercents = [];
    value.createBudget(
      BUDGET_UID,
      create(CreateBudgetRequestSchema, {
        budget,
        idempotencyKey: "combined-replan-budget",
      }),
      "prn_owner",
    );
    const input = dispatchAdmission(
      "dsp_combined_replan",
      "trn_input_combined_replan",
      "trn_target_combined_replan",
      "cost-admission",
    );
    const created = input.append.event.event;
    if (created.case !== "dispatchCreated") throw new Error("bad fixture");
    const aggregateCaps = create(DispatchUsageCapsSchema, {
      aggregateCaps: create(UsageCapsSchema, {
        maximumTokenCount: 80n,
        maximumCost: create(MonetaryAmountSchema, {
          currencyRef: "USD",
          amountMicros: 80n,
        }),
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
        askUid: "ask_00000000000070008000000000000018",
        controllerParticipantUid: "prt_budget_controller",
      },
    );
    const execution = executionFor(
      "dsp_combined_replan",
      "trn_input_combined_replan",
      "trn_target_combined_replan",
    );
    execution.lease.authority!.resources!.maximumTokenCount = 80n;
    execution.lease.authority!.resources!.maximumCost =
      create(MonetaryAmountSchema, {
        currencyRef: "USD",
        amountMicros: 80n,
      });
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
    const next = draft("Combined replan budget");
    next.caps = create(UsageCapsSchema, {
      maximumTokenCount: 60n,
      maximumCost: create(MonetaryAmountSchema, {
        currencyRef: "USD",
        amountMicros: 50n,
      }),
    });
    next.warningThresholdPercents = [];
    value.updateBudget(
      create(UpdateBudgetRequestSchema, {
        budgetUid: BUDGET_UID,
        budget: next,
        expectedRevisionCount: 1,
        idempotencyKey: "combined-replan-update",
      }),
      "prn_owner",
    );
    expect(
      value.findBudget(BUDGET_UID)?.currentWindow?.reserved
        ?.estimatedCompletionTokenCount,
    ).toBe(60n);
    expect(
      value.findBudget(BUDGET_UID)?.currentWindow?.reserved
        ?.costs[0]?.estimatedAmountMicros,
    ).toBe(50n);
    const replacement = clone(ExecutionLeaseSchema, execution.lease);
    replacement.executionLeaseUid = "exl_combined_replan_replacement";
    replacement.nonce = new Uint8Array(32).fill(18);
    replacement.hostSignature = new Uint8Array(64).fill(19);
    replacement.predecessorExecutionLeaseUid =
      execution.lease.executionLeaseUid;
    replacement.authority!.resources!.maximumTokenCount = 60n;
    replacement.authority!.resources!.maximumCost =
      create(MonetaryAmountSchema, {
        currencyRef: "USD",
        amountMicros: 50n,
      });
    replacement.authoritySha256 = createHash("sha256")
      .update(canonicalProtoBytes(
        ExecutionAuthoritySchema,
        replacement.authority!,
      ))
      .digest();
    value.issueNarrowedAgentTurnReplacementLease(replacement);
    const raw = new Database(databasePath);
    try {
      const aggregate = raw.query(
        `SELECT limit_kind, remaining_amount
         FROM dispatch_target_aggregate_allocations
         WHERE dispatch_uid = ?
         ORDER BY limit_kind`,
      ).all("dsp_combined_replan") as Array<{
        limit_kind: number;
        remaining_amount: Uint8Array;
      }>;
      expect(aggregate.map((row) => [
        row.limit_kind,
        decodeUint64(row.remaining_amount),
      ])).toEqual([[1, 80n], [2, 80n]]);
      expect(
        (raw.query(
          `SELECT COUNT(*) AS count
           FROM execution_lease_aggregate_bindings
           WHERE execution_lease_uid = ?`,
        ).get(replacement.executionLeaseUid) as { count: number }).count,
      ).toBe(2);
    } finally {
      raw.close(false);
    }
    value.close();
    value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      {
        budgetAdmissionRuntimePolicy: policy,
        usagePricingCatalog: catalog,
      },
    );
    try {
      const sequenceBefore = value.lastSequence("spc_alpha");
      value.consumeExecutionLease(
        create(ConsumeExecutionLeaseRequestSchema, {
          executionLeaseUid: replacement.executionLeaseUid,
          workerRef: replacement.workerRef,
          nonce: replacement.nonce,
          hostSignature: replacement.hostSignature,
        }),
      );
      expect(value.lastSequence("spc_alpha")).toBe(sequenceBefore + 1n);
    } finally {
      value.close();
    }
    const tampered = new Database(databasePath);
    tampered.query(
      `DELETE FROM execution_lease_aggregate_bindings
       WHERE execution_lease_uid = ?`,
    ).run(replacement.executionLeaseUid);
    tampered.close(false);
    expect(() => new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      {
        budgetAdmissionRuntimePolicy: policy,
        usagePricingCatalog: catalog,
      },
    )).toThrow("changed immutable Budget bindings");
  });

test("cancels a queued cap-replan replacement durably across restart", () => {
    const databasePath = path();
    const prepared = prepareCapInvalidatedLease(databasePath);
    const request = create(RevokeExecutionLeaseRequestSchema, {
      executionLeaseUid: prepared.replacement.executionLeaseUid,
      reasonRef: "turn_cancelled",
    });
    try {
      prepared.value.issueNarrowedAgentTurnReplacementLease(
        prepared.replacement,
      );
      const sequenceBefore = prepared.value.lastSequence("spc_alpha");
      const cancelled = prepared.value.beginAgentTurnExecutionLeaseInterruption(
        request,
        ExecutionLeaseState.REVOKED,
      );
      expect(cancelled.issuedBeforeConsume).toBe(true);
      expect(cancelled.replayed).toBe(false);
      expect(prepared.value.lastSequence("spc_alpha")).toBe(
        sequenceBefore + 1n,
      );
      expect(
        prepared.value.findBudget(BUDGET_UID)?.currentWindow?.reserved
          ?.estimatedCompletionTokenCount,
      ).toBe(0n);
    } finally {
      prepared.value.close();
    }
    const reopened = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: prepared.policy },
    );
    try {
      const replay = reopened.beginAgentTurnExecutionLeaseInterruption(
        request,
        ExecutionLeaseState.REVOKED,
      );
      expect(replay.issuedBeforeConsume).toBe(true);
      expect(replay.replayed).toBe(true);
    } finally {
      reopened.close();
    }
    const tampered = new Database(databasePath);
    const changedSubject = clone(
      ExecutionLeaseSchema,
      prepared.replacement,
    );
    changedSubject.workerRef = "worker.tampered";
    tampered.query(
      `UPDATE execution_leases SET message = ?
       WHERE execution_lease_uid = ?`,
    ).run(
      canonicalProtoBytes(ExecutionLeaseSchema, changedSubject),
      prepared.replacement.executionLeaseUid,
    );
    tampered.close(false);
    expect(() => new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: prepared.policy },
    )).toThrow("changed signed authority or subject");
  });
});
