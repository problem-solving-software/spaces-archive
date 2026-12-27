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
  TurnStatus,
  TurnUsageSchema,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateBudgetRequestSchema,
  ReportUsageRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BudgetWindowKind,
  BudgetWindowSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  AgentProviderSessionPersistence,
  AgentTurnCompletionSchema,
  ExecutionAuthoritySchema,
  ExecutionLeaseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  BindAgentSessionProviderRequestSchema,
  BindAgentTurnProviderRequestSchema,
  CompleteExecutionLeaseRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
  AgentTurnProviderBindingSchema,
  RecordAgentTurnProviderUsageRequestSchema,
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
  ProviderUsageEvidenceValidatorRegistry,
} from "./provider-usage-evidence.ts";
import {
  HostProviderUsageReconciliationService,
} from "./provider-usage-reconciliation-service.ts";
import {
  BUDGET_UID,
  NOW,
  decodeUint64,
  dispatchAdmission,
  draft,
  executionFor,
  path,
  seed,
  timestamp,
} from "./durable-budget-admission-helpers.ts";

describe("durable Budget admission foundation", () => {
test("binds lease caps, charges reports once, emits thresholds, and releases terminal holds", () => {
    const databasePath = path();
    let now = new Date(NOW);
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
        policyRevisionSha256: new Uint8Array(32).fill(3),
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
      revisionSha256: new Uint8Array(32).fill(8),
      resolveTarget: () => ({
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        finiteReservationCaps: create(UsageCapsSchema, {
          maximumTokenCount: 100n,
          maximumCost: create(MonetaryAmountSchema, {
            currencyRef: "USD",
            amountMicros: 100n,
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
    const value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(now),
      {
        budgetAdmissionRuntimePolicy: policy,
        usagePricingCatalog: catalog,
      },
    );
    seed(value);
    const budget = draft("Cost threshold budget");
    budget.window = create(BudgetWindowSchema, {
      kind: BudgetWindowKind.ROLLING,
      rollingWindowMs: 60_000n,
    });
    budget.caps = create(UsageCapsSchema, {
      maximumTokenCount: 1_000n,
      maximumCost: create(MonetaryAmountSchema, {
        currencyRef: "USD",
        amountMicros: 100n,
      }),
    });
    budget.warningThresholdPercents = [50, 80];
    value.createBudget(
      BUDGET_UID,
      create(CreateBudgetRequestSchema, {
        budget,
        idempotencyKey: "cost-budget",
      }),
      "prn_owner",
    );
    const admittedInput = dispatchAdmission(
      "dsp_cost",
      "trn_input_cost",
      "trn_target_cost",
      "cost-admission",
    );
    const aggregateCaps = create(DispatchUsageCapsSchema, {
      aggregateCaps: create(UsageCapsSchema, {
        maximumTokenCount: 100n,
        maximumCost: create(MonetaryAmountSchema, {
          currencyRef: "USD",
          amountMicros: 100n,
        }),
      }),
    });
    const admittedEvent = admittedInput.append.event.event;
    if (admittedEvent.case !== "dispatchCreated") {
      throw new Error("bad fixture");
    }
    admittedEvent.value.dispatch!.requestedUsageCaps = aggregateCaps;
    admittedInput.response.dispatch!.requestedUsageCaps = clone(
      DispatchUsageCapsSchema,
      aggregateCaps,
    );
    value.createBudgetAdmittedDispatchIdempotent(
      "spc_alpha",
      admittedInput.append,
      admittedInput.response,
      admittedInput.idempotency,
      {
        askUid: "ask_00000000000070008000000000000003",
        controllerParticipantUid: "prt_budget_controller",
      },
    );
    expect(
      value.findBudget(BUDGET_UID)?.currentWindow?.reserved
        ?.estimatedCompletionTokenCount,
    ).toBe(100n);
    expect(
      value.findBudget(BUDGET_UID)?.currentWindow?.remainingCaps
        ?.maximumTokenCount,
    ).toBe(900n);
    const execution = executionFor(
      "dsp_cost",
      "trn_input_cost",
      "trn_target_cost",
    );
    execution.session.providerSessionPersistence =
      AgentProviderSessionPersistence.PERSISTENT;
    execution.session.providerStateRef = "spaces.test.provider-usage-state.v1";
    try {
      const withoutReporting = clone(ExecutionLeaseSchema, execution.lease);
      withoutReporting.executionLeaseUid = "exl_budget_no_reporting";
      withoutReporting.authority!.obligations!.reportUsage = false;
      withoutReporting.authoritySha256 = createHash("sha256")
        .update(canonicalProtoBytes(
          ExecutionAuthoritySchema,
          withoutReporting.authority!,
        ))
        .digest();
      expect(() => value.issueAgentTurnExecutionLease(
        withoutReporting,
        execution.session,
        execution.context,
      )).toThrow("structured usage reporting");
      value.issueAgentTurnExecutionLease(
        execution.lease,
        execution.session,
        execution.context,
      );
      const rawBinding = new Database(databasePath);
      const binding = rawBinding.query(
        `SELECT budget_uid, turn_uid, budget_revision_count, window_key,
                reservation_sha256
         FROM execution_lease_budget_bindings
         WHERE execution_lease_uid = ?`,
      ).get(execution.lease.executionLeaseUid) as {
        budget_uid: string;
        turn_uid: string;
        budget_revision_count: number;
        window_key: Uint8Array;
        reservation_sha256: Uint8Array;
      };
      rawBinding.query(
        `DELETE FROM execution_lease_budget_bindings
         WHERE execution_lease_uid = ?`,
      ).run(execution.lease.executionLeaseUid);
      expect(() => value.consumeExecutionLease(
        create(ConsumeExecutionLeaseRequestSchema, {
          executionLeaseUid: execution.lease.executionLeaseUid,
          workerRef: execution.lease.workerRef,
          nonce: execution.lease.nonce,
          hostSignature: execution.lease.hostSignature,
        }),
      )).toThrow("binding set is incomplete");
      rawBinding.query(
        `INSERT INTO execution_lease_budget_bindings(
           execution_lease_uid, budget_uid, turn_uid,
           budget_revision_count, window_key, reservation_sha256
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        execution.lease.executionLeaseUid,
        binding.budget_uid,
        binding.turn_uid,
        binding.budget_revision_count,
        binding.window_key,
        binding.reservation_sha256,
      );
      const aggregateBindings = rawBinding.query(
        `SELECT limit_kind, dispatch_uid, turn_uid,
                aggregate_reservation_sha256, allocation_sha256,
                binding_sha256
         FROM execution_lease_aggregate_bindings
         WHERE execution_lease_uid = ? ORDER BY limit_kind`,
      ).all(execution.lease.executionLeaseUid) as Array<{
        limit_kind: number;
        dispatch_uid: string;
        turn_uid: string;
        aggregate_reservation_sha256: Uint8Array;
        allocation_sha256: Uint8Array;
        binding_sha256: Uint8Array;
      }>;
      rawBinding.query(
        `DELETE FROM execution_lease_aggregate_bindings
         WHERE execution_lease_uid = ? AND limit_kind = 1`,
      ).run(execution.lease.executionLeaseUid);
      expect(() => value.consumeExecutionLease(
        create(ConsumeExecutionLeaseRequestSchema, {
          executionLeaseUid: execution.lease.executionLeaseUid,
          workerRef: execution.lease.workerRef,
          nonce: execution.lease.nonce,
          hostSignature: execution.lease.hostSignature,
        }),
      )).toThrow("aggregate binding set is incomplete");
      for (const aggregateBinding of aggregateBindings) {
        rawBinding.query(
          `INSERT OR IGNORE INTO execution_lease_aggregate_bindings(
             execution_lease_uid, limit_kind, dispatch_uid, turn_uid,
             aggregate_reservation_sha256, allocation_sha256,
             binding_sha256
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          execution.lease.executionLeaseUid,
          aggregateBinding.limit_kind,
          aggregateBinding.dispatch_uid,
          aggregateBinding.turn_uid,
          aggregateBinding.aggregate_reservation_sha256,
          aggregateBinding.allocation_sha256,
          aggregateBinding.binding_sha256,
        );
      }
      rawBinding.close(false);
      value.consumeExecutionLease(create(ConsumeExecutionLeaseRequestSchema, {
        executionLeaseUid: execution.lease.executionLeaseUid,
        workerRef: execution.lease.workerRef,
        nonce: execution.lease.nonce,
        hostSignature: execution.lease.hostSignature,
      }));
      value.bindAgentSessionProvider(create(
        BindAgentSessionProviderRequestSchema,
        {
          executionLeaseUid: execution.lease.executionLeaseUid,
          providerSessionRef: "provider-session-cost",
          providerSessionPersistence:
            AgentProviderSessionPersistence.PERSISTENT,
          idempotencyKey: "bind-cost-session",
        },
      ));
      value.bindAgentTurnProvider(create(
        BindAgentTurnProviderRequestSchema,
        {
          executionLeaseUid: execution.lease.executionLeaseUid,
          providerTurnRef: "provider-turn-cost",
          idempotencyKey: "bind-cost-turn",
        },
      ));
      now = new Date(NOW.getTime() + 1_000);
      const report = create(ReportUsageRequestSchema, {
        executionLeaseUid: execution.lease.executionLeaseUid,
        leaseCumulativeUsage: create(TurnUsageSchema, {
          promptTokenCount: 60n,
          completionTokenCount: 0n,
        }),
        sourceEvidenceSha256: new Uint8Array(32).fill(9),
        idempotencyKey: "usage-60",
      });
      const reported = value.reportAgentTurnLeaseUsage(
        execution.lease.workerRef,
        report,
      );
      expect(reported.attribution?.cumulativeUsage?.cost?.amountMicros).toBe(60n);
      expect(reported.stopRequired).toBe(false);
      expect(
        value.findBudget(BUDGET_UID)?.currentWindow?.spent?.promptTokenCount,
      ).toBe(60n);
      expect(
        value.findBudget(BUDGET_UID)?.currentWindow?.reserved
          ?.estimatedCompletionTokenCount,
      ).toBe(40n);
      expect(
        value.replay("spc_alpha").filter((envelope) =>
          envelope.event.case === "ledger" &&
          envelope.event.value.event.case === "budgetThresholdReached"
        ).map((envelope) =>
          envelope.event.case === "ledger" &&
              envelope.event.value.event.case === "budgetThresholdReached"
            ? envelope.event.value.event.value.thresholdPercent
            : 0
        ),
      ).toEqual([50]);
      expect(value.reportAgentTurnLeaseUsage(
        execution.lease.workerRef,
        report,
      )).toEqual(reported);

      const completion = create(AgentTurnCompletionSchema, {
        terminalStatus: TurnStatus.COMPLETED,
      });
      value.completeExecutionLease(
        create(CompleteExecutionLeaseRequestSchema, {
          executionLeaseUid: execution.lease.executionLeaseUid,
          resultSha256: createHash("sha256")
            .update(canonicalProtoBytes(
              AgentTurnCompletionSchema,
              completion,
            ))
            .digest(),
          agentTurn: completion,
          finalLeaseCumulativeUsage: clone(
            TurnUsageSchema,
            report.leaseCumulativeUsage!,
          ),
          idempotencyKey: "complete-cost",
          finalProgressSeq: 0n,
        }),
      );
      const providerBinding = value.findAgentTurnProviderBinding(
        execution.lease.turnUid!,
      )!;
      const providerBase = value.latestUsageAttribution(
        execution.lease.turnUid!,
      )!;
      const providerEvidenceSchemaSha256 = createHash("sha256")
        .update("spaces.test/budget-provider-usage/v1")
        .digest();
      const providerEvidence = new TextEncoder().encode(
        "budget-provider-usage-85",
      );
      const providerUsageService = new HostProviderUsageReconciliationService(
        value,
        new ProviderUsageEvidenceValidatorRegistry([{
          validatorRef: "spaces.test.budget-provider-usage.v1",
          evidenceSchemaSha256: providerEvidenceSchemaSha256,
          validate: ({ evidence, observedAt }) => {
            const amount = BigInt(
              new TextDecoder().decode(evidence).split("-").at(-1)!,
            );
            return {
              correctedCumulativeUsage: create(TurnUsageSchema, {
                promptTokenCount: amount,
                cost: create(MonetaryAmountSchema, {
                  currencyRef: "USD",
                  amountMicros: amount,
                }),
              }),
              providerOccurredAt: observedAt,
            };
          },
        }]),
      );
      providerUsageService.recordAgentTurnProviderUsage(create(
        RecordAgentTurnProviderUsageRequestSchema,
        {
          turnUid: execution.lease.turnUid!,
          providerTurnBindingSha256: createHash("sha256")
            .update(canonicalProtoBytes(
              AgentTurnProviderBindingSchema,
              providerBinding,
            ))
            .digest(),
          baseUsageRevisionCount: providerBase.usageRevisionCount,
          correctedCumulativeUsage: create(TurnUsageSchema, {
            promptTokenCount: 85n,
            cost: create(MonetaryAmountSchema, {
              currencyRef: "USD",
              amountMicros: 85n,
            }),
          }),
          providerOccurredAt: providerBase.occurredAt!,
          validatorRef: "spaces.test.budget-provider-usage.v1",
          evidenceSchemaSha256: providerEvidenceSchemaSha256,
          evidenceSha256: createHash("sha256")
            .update(providerEvidence)
            .digest(),
          evidence: providerEvidence,
          idempotencyKey: "budget-provider-usage-85",
        },
      ));
      const downwardBase = value.latestUsageAttribution(
        execution.lease.turnUid!,
      )!;
      const downwardEvidence = new TextEncoder().encode(
        "budget-provider-usage-55",
      );
      providerUsageService.recordAgentTurnProviderUsage(create(
        RecordAgentTurnProviderUsageRequestSchema,
        {
          turnUid: execution.lease.turnUid!,
          providerTurnBindingSha256: createHash("sha256")
            .update(canonicalProtoBytes(
              AgentTurnProviderBindingSchema,
              providerBinding,
            ))
            .digest(),
          baseUsageRevisionCount: downwardBase.usageRevisionCount,
          correctedCumulativeUsage: create(TurnUsageSchema, {
            promptTokenCount: 55n,
            cost: create(MonetaryAmountSchema, {
              currencyRef: "USD",
              amountMicros: 55n,
            }),
          }),
          providerOccurredAt: downwardBase.occurredAt!,
          validatorRef: "spaces.test.budget-provider-usage.v1",
          evidenceSchemaSha256: providerEvidenceSchemaSha256,
          evidenceSha256: createHash("sha256")
            .update(downwardEvidence)
            .digest(),
          evidence: downwardEvidence,
          idempotencyKey: "budget-provider-usage-55",
        },
      ));
      expect(
        value.findBudget(BUDGET_UID)?.currentWindow?.reserved
          ?.estimatedCompletionTokenCount,
      ).toBe(0n);
      expect(
        value.findBudget(BUDGET_UID)?.currentWindow?.remainingCaps
          ?.maximumTokenCount,
      ).toBe(945n);
      const raw = new Database(databasePath);
      try {
        const reservation = raw.query(
          `SELECT remaining_token_count, remaining_cost_micros, released_at
           FROM budget_reservations WHERE budget_uid = ?`,
        ).get(BUDGET_UID) as {
          remaining_token_count: Uint8Array;
          remaining_cost_micros: Uint8Array;
          released_at: Uint8Array | null;
        };
        expect(decodeUint64(reservation.remaining_token_count)).toBe(0n);
        expect(decodeUint64(reservation.remaining_cost_micros)).toBe(0n);
        expect(reservation.released_at).not.toBeNull();
        expect(
          (raw.query(
            "SELECT COUNT(*) AS count FROM budget_charge_entries",
          ).get() as { count: number }).count,
        ).toBe(4);
        expect(
          (raw.query(
            "SELECT COUNT(*) AS count FROM budget_threshold_markers",
          ).get() as { count: number }).count,
        ).toBe(2);
        const marker = raw.query(
          `SELECT marker.window_key, marker.window_kind,
                  marker.window_ends_seconds,
                  marker.crossing_spent_cost_micros,
                  reservation.window_key AS admission_window_key
           FROM budget_threshold_markers AS marker
           JOIN budget_reservations AS reservation
             ON reservation.budget_uid = marker.budget_uid
            AND reservation.turn_uid = marker.first_turn_uid`,
        ).get() as {
          window_key: Uint8Array;
          window_kind: number;
          window_ends_seconds: number;
          crossing_spent_cost_micros: Uint8Array;
          admission_window_key: Uint8Array;
        };
        expect(marker.window_kind).toBe(BudgetWindowKind.ROLLING);
        expect(marker.window_ends_seconds).toBe(
          Math.floor(now.getTime() / 1_000),
        );
        expect(decodeUint64(marker.crossing_spent_cost_micros)).toBe(60n);
        expect(marker.window_key).not.toEqual(marker.admission_window_key);
        const aggregate = raw.query(
          `SELECT limit_kind, spent_amount, reserved_amount
           FROM dispatch_aggregate_reservations
           WHERE dispatch_uid = ? ORDER BY limit_kind`,
        ).all("dsp_cost") as Array<{
          limit_kind: number;
          spent_amount: Uint8Array;
          reserved_amount: Uint8Array;
        }>;
        expect(aggregate.map((row) => ({
          kind: row.limit_kind,
          spent: decodeUint64(row.spent_amount),
          reserved: decodeUint64(row.reserved_amount),
        }))).toEqual([
          { kind: 1, spent: 55n, reserved: 0n },
          { kind: 2, spent: 55n, reserved: 0n },
        ]);
        expect(
          (raw.query(
            `SELECT COUNT(*) AS count
             FROM dispatch_aggregate_charge_entries`,
          ).get() as { count: number }).count,
        ).toBe(8);
        expect(
          (raw.query(
            `SELECT COUNT(*) AS count
             FROM dispatch_target_aggregate_allocations
             WHERE released_at IS NOT NULL AND remaining_amount = zeroblob(8)`,
          ).get() as { count: number }).count,
        ).toBe(2);
      } finally {
        raw.close(false);
      }
      new DurableSpaceLedgerRepository(
        databasePath,
        () => new Date(now),
        {
          budgetAdmissionRuntimePolicy: policy,
          usagePricingCatalog: catalog,
        },
      ).close();
      const tampered = new Database(databasePath);
      tampered.exec("DROP TRIGGER budget_threshold_marker_delete;");
      tampered.query(
        `DELETE FROM budget_threshold_markers
         WHERE budget_uid = ?`,
      ).run(BUDGET_UID);
      tampered.exec(`
        CREATE TRIGGER budget_threshold_marker_delete
        BEFORE DELETE ON budget_threshold_markers
        BEGIN
          SELECT RAISE(ABORT, 'Budget threshold marker is append-only');
        END;
      `);
      tampered.close(false);
      expect(() => new DurableSpaceLedgerRepository(
        databasePath,
        () => new Date(now),
        {
          budgetAdmissionRuntimePolicy: policy,
          usagePricingCatalog: catalog,
        },
      )).toThrow("lost its durable marker");
    } finally {
      value.close();
    }
  });
});
