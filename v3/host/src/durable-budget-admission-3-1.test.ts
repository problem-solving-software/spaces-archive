import { describe, expect, test } from "bun:test";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import {
  createHash,
} from "node:crypto";
import {
  TurnStatus,
  TurnUsageSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  BudgetDraftSchema,
  ReportUsageRequestSchema,
  UpdateBudgetRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  AgentSessionState,
  ExecutionAuthoritySchema,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  AcknowledgeExecutionLeaseInterruptionRequestSchema,
  ExecutionInterruptionCleanupDisposition,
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
  path,
  prepareConsumedBelowSpendCostLease,
  prepareConsumedBelowSpendLease,
  timestamp,
  tokenDraft,
} from "./durable-budget-admission-helpers.ts";

describe("durable Budget admission foundation", () => {
test("cuts off below-spend work and reports settlement against the current cap", () => {
    const databasePath = path();
    const prepared = prepareConsumedBelowSpendLease(databasePath, 65n);
    let value = prepared.value;
    const forceAt = timestamp(new Date(NOW.getTime() + 5_000));
    const update = create(UpdateBudgetRequestSchema, {
      budgetUid: BUDGET_UID,
      budget: tokenDraft(50n),
      expectedRevisionCount: 1,
      idempotencyKey: "below-spend-update",
    });
    const control = {
      consumedLeaseSupersessions: [{
        executionLeaseUid: prepared.execution.lease.executionLeaseUid,
        workerGeneration: prepared.workerGeneration,
        forceAt,
      }],
    };
    try {
      const sequenceAtCutoff = value.lastSequence("spc_alpha");
      const updated = value.updateBudget(update, "prn_owner", control);
      expect(updated.budget?.budget?.revisionCount).toBe(2);
      expect(value.lastSequence("spc_alpha")).toBe(sequenceAtCutoff);
      expect(
        value.findExecutionLease(
          prepared.execution.lease.executionLeaseUid,
        )?.state,
      ).toBe(ExecutionLeaseState.REVOKED);
      expect(value.findBudget(BUDGET_UID)?.currentWindow).toMatchObject({
        spent: { promptTokenCount: 60n },
        reserved: { estimatedCompletionTokenCount: 0n },
        remainingCaps: { maximumTokenCount: 0n },
        deficit: { maximumTokenCount: 10n },
      });
      const supersession = value.findBudgetConsumedLeaseSupersession(
        prepared.execution.lease.executionLeaseUid,
      );
      expect(supersession?.interruption.reasonRef)
        .toBe("budget_cap_decreased");
      const settlement = create(ReportUsageRequestSchema, {
        executionLeaseUid: prepared.execution.lease.executionLeaseUid,
        leaseCumulativeUsage: create(TurnUsageSchema, {
          promptTokenCount: 65n,
        }),
        sourceEvidenceSha256: new Uint8Array(32).fill(32),
        settlementAfterRevocation: true,
        idempotencyKey: "below-spend-settlement-65",
      });
      const settlementBinding = {
        workerGeneration: prepared.workerGeneration,
        interruptionSha256: supersession!.interruptionSha256,
      };
      const accepted = value.reportAgentTurnLeaseUsage(
        prepared.execution.lease.workerRef,
        settlement,
        settlementBinding,
      );
      expect(accepted).toMatchObject({
        stopRequired: true,
        exceeded: {
          dispatchUid: "dsp_below_spend",
          turnUid: "trn_target_below_spend",
          violations: [{
            budgetUid: BUDGET_UID,
            spent: {
              quantity: { case: "tokenCount", value: 60n },
            },
            reserved: {
              quantity: { case: "tokenCount", value: 0n },
            },
            requested: {
              quantity: { case: "tokenCount", value: 5n },
            },
            limit: {
              quantity: { case: "tokenCount", value: 50n },
            },
          }],
        },
      });
      expect(value.findBudget(BUDGET_UID)?.currentWindow).toMatchObject({
        spent: { promptTokenCount: 65n },
        reserved: { estimatedCompletionTokenCount: 0n },
        remainingCaps: { maximumTokenCount: 0n },
        deficit: { maximumTokenCount: 15n },
      });
      const acknowledgement = create(
        AcknowledgeExecutionLeaseInterruptionRequestSchema,
        {
          executionLeaseUid:
            prepared.execution.lease.executionLeaseUid,
          interruptionSha256: supersession!.interruptionSha256,
          cleanupDisposition:
            ExecutionInterruptionCleanupDisposition.CHILDREN_REAPED,
          idempotencyKey: "ack-below-spend",
        },
      );
      const finalized = value.acknowledgeBudgetConsumedLeaseSupersession(
        acknowledgement,
        prepared.workerGeneration,
        new Date(NOW.getTime() + 1_000),
      );
      expect(finalized).toMatchObject({
        state: ExecutionLeaseState.REVOKED,
        committedSpaceLedgerSeq: sequenceAtCutoff,
        turn: { status: TurnStatus.RUNNING },
        agentSession: { state: AgentSessionState.DISCONNECTED },
      });
      const successor = clone(
        ExecutionLeaseSchema,
        prepared.execution.lease,
      );
      successor.executionLeaseUid = "exl_below_spend_successor";
      successor.predecessorExecutionLeaseUid =
        prepared.execution.lease.executionLeaseUid;
      successor.nonce = new Uint8Array(32).fill(33);
      successor.hostSignature = new Uint8Array(64).fill(34);
      successor.authority!.resources!.maximumTokenCount = 1n;
      successor.authoritySha256 = createHash("sha256")
        .update(canonicalProtoBytes(
          ExecutionAuthoritySchema,
          successor.authority!,
        ))
        .digest();
      expect(() => value.issueNarrowedAgentTurnSuccessorLease(successor))
        .toThrow("Budget");
      expect(value.updateBudget(update, "prn_owner", control))
        .toEqual(updated);
      expect(value.lastSequence("spc_alpha")).toBe(sequenceAtCutoff);
      value.close();
      value = new DurableSpaceLedgerRepository(
        databasePath,
        () => new Date(NOW.getTime() + 1_000),
        { budgetAdmissionRuntimePolicy: prepared.policy },
      );
      expect(value.findBudget(BUDGET_UID)?.currentWindow).toMatchObject({
        spent: { promptTokenCount: 65n },
        reserved: { estimatedCompletionTokenCount: 0n },
        remainingCaps: { maximumTokenCount: 0n },
        deficit: { maximumTokenCount: 15n },
      });
      expect(
        value.snapshot("spc_alpha").turns.find(({ turnUid }) =>
          turnUid === prepared.execution.lease.turnUid
        )?.status,
      ).toBe(TurnStatus.RUNNING);
      expect(
        value.findBudgetConsumedLeaseSupersession(
          prepared.execution.lease.executionLeaseUid,
        )?.finalization,
      ).toEqual(finalized);
    } finally {
      value.close();
    }
  });

test("cuts off a consumed below-spend lease with exhausted signed authority", () => {
    const databasePath = path();
    const prepared = prepareConsumedBelowSpendLease(databasePath, 60n);
    let value = prepared.value;
    try {
      const sequenceAtCutoff = value.lastSequence("spc_alpha");
      value.updateBudget(
        create(UpdateBudgetRequestSchema, {
          budgetUid: BUDGET_UID,
          budget: tokenDraft(50n),
          expectedRevisionCount: 1,
          idempotencyKey: "below-spend-exhausted-update",
        }),
        "prn_owner",
        {
          consumedLeaseSupersessions: [{
            executionLeaseUid:
              prepared.execution.lease.executionLeaseUid,
            workerGeneration: prepared.workerGeneration,
            forceAt: timestamp(new Date(NOW.getTime() + 5_000)),
          }],
        },
      );
      expect(value.lastSequence("spc_alpha")).toBe(sequenceAtCutoff);
      expect(
        value.findExecutionLease(
          prepared.execution.lease.executionLeaseUid,
        )?.state,
      ).toBe(ExecutionLeaseState.REVOKED);
      expect(value.findBudget(BUDGET_UID)?.currentWindow).toMatchObject({
        spent: { promptTokenCount: 60n },
        reserved: { estimatedCompletionTokenCount: 0n },
        remainingCaps: { maximumTokenCount: 0n },
        deficit: { maximumTokenCount: 10n },
      });
      expect(
        value.findBudgetConsumedLeaseSupersession(
          prepared.execution.lease.executionLeaseUid,
        )?.interruption.reasonRef,
      ).toBe("budget_cap_decreased");
      value.close();
      value = new DurableSpaceLedgerRepository(
        databasePath,
        () => new Date(NOW),
        { budgetAdmissionRuntimePolicy: prepared.policy },
      );
      expect(
        value.listPendingBudgetConsumedLeaseSupersessions(),
      ).toHaveLength(1);
      expect(
        value.snapshot("spc_alpha").turns.find(({ turnUid }) =>
          turnUid === prepared.execution.lease.turnUid
        )?.status,
      ).toBe(TurnStatus.RUNNING);
    } finally {
      value.close();
    }
  });

test("clamps cost below spend and reports the revised monetary limit", () => {
    const databasePath = path();
    const prepared = prepareConsumedBelowSpendCostLease(databasePath);
    let value = prepared.value;
    try {
      const next = clone(BudgetDraftSchema, prepared.budget);
      next.caps!.maximumCost!.amountMicros = 50n;
      const sequenceAtCutoff = value.lastSequence("spc_alpha");
      value.updateBudget(
        create(UpdateBudgetRequestSchema, {
          budgetUid: BUDGET_UID,
          budget: next,
          expectedRevisionCount: 1,
          idempotencyKey: "below-spend-cost-update",
        }),
        "prn_owner",
        {
          consumedLeaseSupersessions: [{
            executionLeaseUid:
              prepared.execution.lease.executionLeaseUid,
            workerGeneration: prepared.workerGeneration,
            forceAt: timestamp(new Date(NOW.getTime() + 5_000)),
          }],
        },
      );
      expect(value.lastSequence("spc_alpha")).toBe(sequenceAtCutoff);
      expect(value.findBudget(BUDGET_UID)?.currentWindow).toMatchObject({
        spent: {
          costs: [{ currencyRef: "USD", amountMicros: 60n }],
        },
        reserved: {
          costs: [{
            currencyRef: "USD",
            estimatedAmountMicros: 0n,
          }],
        },
        remainingCaps: {
          maximumCost: { currencyRef: "USD", amountMicros: 0n },
        },
        deficit: {
          maximumCost: { currencyRef: "USD", amountMicros: 10n },
        },
      });
      const supersession = value.findBudgetConsumedLeaseSupersession(
        prepared.execution.lease.executionLeaseUid,
      )!;
      const accepted = value.reportAgentTurnLeaseUsage(
        prepared.execution.lease.workerRef,
        create(ReportUsageRequestSchema, {
          executionLeaseUid:
            prepared.execution.lease.executionLeaseUid,
          leaseCumulativeUsage: create(TurnUsageSchema, {
            promptTokenCount: 65n,
          }),
          sourceEvidenceSha256: new Uint8Array(32).fill(37),
          settlementAfterRevocation: true,
          idempotencyKey: "below-spend-cost-settlement-65",
        }),
        {
          workerGeneration: prepared.workerGeneration,
          interruptionSha256: supersession.interruptionSha256,
        },
      );
      expect(accepted).toMatchObject({
        stopRequired: true,
        exceeded: {
          violations: [{
            budgetUid: BUDGET_UID,
            spent: {
              quantity: {
                case: "cost",
                value: { currencyRef: "USD", amountMicros: 60n },
              },
            },
            reserved: {
              quantity: {
                case: "cost",
                value: { currencyRef: "USD", amountMicros: 0n },
              },
            },
            requested: {
              quantity: {
                case: "cost",
                value: { currencyRef: "USD", amountMicros: 5n },
              },
            },
            limit: {
              quantity: {
                case: "cost",
                value: { currencyRef: "USD", amountMicros: 50n },
              },
            },
          }],
        },
      });
      expect(value.findBudget(BUDGET_UID)?.currentWindow).toMatchObject({
        spent: {
          costs: [{ currencyRef: "USD", amountMicros: 65n }],
        },
        reserved: {
          costs: [{
            currencyRef: "USD",
            estimatedAmountMicros: 0n,
          }],
        },
        remainingCaps: {
          maximumCost: { currencyRef: "USD", amountMicros: 0n },
        },
        deficit: {
          maximumCost: { currencyRef: "USD", amountMicros: 15n },
        },
      });
      value.close();
      value = new DurableSpaceLedgerRepository(
        databasePath,
        () => new Date(NOW),
        {
          budgetAdmissionRuntimePolicy: prepared.policy,
          usagePricingCatalog: prepared.catalog,
        },
      );
      expect(value.findBudget(BUDGET_UID)?.currentWindow).toMatchObject({
        spent: {
          costs: [{ currencyRef: "USD", amountMicros: 65n }],
        },
        deficit: {
          maximumCost: { currencyRef: "USD", amountMicros: 15n },
        },
      });
      expect(value.listPendingBudgetConsumedLeaseSupersessions())
        .toHaveLength(1);
    } finally {
      value.close();
    }
  });
});
