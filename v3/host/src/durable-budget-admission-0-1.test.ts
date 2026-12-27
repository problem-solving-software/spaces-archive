import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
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
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ArchiveBudgetRequestSchema,
  CreateBudgetRequestSchema,
  ReportUsageRequestSchema,
  UpdateBudgetRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BudgetScopeSchema,
  BudgetState,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  AgentTurnCompletionSchema,
  ExecutionAuthoritySchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  CompleteExecutionLeaseRequestSchema,
  ConsumeExecutionLeaseRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  DurableBudgetCapacityError,
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  BUDGET_UID,
  NOW,
  createRequest,
  dispatchAdmission,
  draft,
  executionFor,
  path,
  repository,
  seed,
  seedBeta,
  tokenDraft,
} from "./durable-budget-admission-helpers.ts";

describe("durable Budget admission foundation", () => {
test("freezes Budget revisions and accounting across pages and restart", () => {
    const databasePath = path();
    const secondBudgetUid = "bgt_00000000000070008000000000000002";
    const policy = {
      revisionSha256: new Uint8Array(32).fill(3),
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
        idempotencyKey: "snapshot-first",
      }),
      "prn_owner",
    );
    const secondDraft = tokenDraft(100n);
    secondDraft.displayName = "Second snapshot budget";
    value.createBudget(
      secondBudgetUid,
      create(CreateBudgetRequestSchema, {
        budget: secondDraft,
        idempotencyKey: "snapshot-second",
      }),
      "prn_owner",
    );
    const input = dispatchAdmission(
      "dsp_snapshot",
      "trn_input_snapshot",
      "trn_target_snapshot",
      "cost-admission",
    );
    value.createBudgetAdmittedDispatchIdempotent(
      "spc_alpha",
      input.append,
      input.response,
      input.idempotency,
      {
        askUid: "ask_00000000000070008000000000000010",
        controllerParticipantUid: "prt_budget_controller",
      },
    );
    const firstPage = value.listBudgetPage({
      states: [BudgetState.ACTIVE],
      limit: 1,
    });
    expect(firstPage.budgets.map((view) => view.budget?.budgetUid))
      .toEqual([BUDGET_UID]);
    expect(firstPage.next).toBeDefined();
    expect(() => value.listBudgetPage({
      states: [BudgetState.ACTIVE],
      limit: 1_001,
    })).toThrow("page limit is invalid");
    value.createBudget(
      "bgt_00000000000070008000000000000003",
      create(CreateBudgetRequestSchema, {
        budget: tokenDraft(100n),
        idempotencyKey: "snapshot-later-create",
      }),
      "prn_owner",
    );

    const execution = executionFor(
      "dsp_snapshot",
      "trn_input_snapshot",
      "trn_target_snapshot",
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
    value.consumeExecutionLease(create(ConsumeExecutionLeaseRequestSchema, {
      executionLeaseUid: execution.lease.executionLeaseUid,
      workerRef: execution.lease.workerRef,
      nonce: execution.lease.nonce,
      hostSignature: execution.lease.hostSignature,
    }));
    const report = create(ReportUsageRequestSchema, {
      executionLeaseUid: execution.lease.executionLeaseUid,
      leaseCumulativeUsage: create(TurnUsageSchema, {
        promptTokenCount: 30n,
        completionTokenCount: 0n,
      }),
      sourceEvidenceSha256: new Uint8Array(32).fill(8),
      idempotencyKey: "snapshot-report",
    });
    value.reportAgentTurnLeaseUsage(execution.lease.workerRef, report);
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
        idempotencyKey: "snapshot-complete",
        finalProgressSeq: 0n,
      }),
    );
    const changed = tokenDraft(100n);
    changed.displayName = "Changed after snapshot";
    value.updateBudget(
      create(UpdateBudgetRequestSchema, {
        budgetUid: secondBudgetUid,
        budget: changed,
        expectedRevisionCount: 1,
        idempotencyKey: "snapshot-update",
      }),
      "prn_owner",
    );
    value.archiveBudget(
      create(ArchiveBudgetRequestSchema, {
        budgetUid: secondBudgetUid,
        expectedRevisionCount: 2,
        idempotencyKey: "snapshot-archive",
      }),
      "prn_owner",
    );
    expect(
      value.findBudget(secondBudgetUid)?.currentWindow?.reserved
        ?.estimatedCompletionTokenCount,
    ).toBe(0n);
    expect(
      value.findBudget(secondBudgetUid)?.currentWindow?.spent?.promptTokenCount,
    ).toBe(30n);
    value.close();

    const reopened = repository(databasePath);
    try {
      const secondPage = reopened.listBudgetPage({
        states: [BudgetState.ACTIVE],
        limit: 1,
        snapshotSequence: firstPage.snapshotSequence,
        asOf: firstPage.asOf,
        after: firstPage.next!,
      });
      expect(secondPage.next).toBeUndefined();
      expect(secondPage.budgets).toHaveLength(1);
      expect(secondPage.budgets[0]?.budget?.budgetUid).toBe(secondBudgetUid);
      expect(secondPage.budgets[0]?.budget?.revisionCount).toBe(1);
      expect(secondPage.budgets[0]?.budget?.displayName)
        .toBe("Second snapshot budget");
      expect(
        secondPage.budgets[0]?.currentWindow?.reserved
          ?.estimatedCompletionTokenCount,
      ).toBe(80n);
      expect(
        secondPage.budgets[0]?.currentWindow?.spent?.promptTokenCount,
      ).toBe(0n);
    } finally {
      reopened.close();
    }
    const tampered = new Database(databasePath);
    expect(() => tampered.query(
      `UPDATE budget_reservations
       SET created_change_seq = zeroblob(8)
       WHERE budget_uid = ?`,
    ).run(BUDGET_UID)).toThrow("creation sequence is immutable");
    tampered.exec(
      "DROP TRIGGER budget_reservation_snapshot_sequence_update;",
    );
    tampered.query(
      `UPDATE budget_reservations
       SET created_change_seq = NULL
       WHERE budget_uid = ?`,
    ).run(BUDGET_UID);
    tampered.close(false);
    expect(() => repository(databasePath))
      .toThrow("snapshot lifecycle sequences are invalid");
  });

test("enforces configured Budget storage limits transactionally", () => {
    const databasePath = path();
    const limits = {
      maxBudgetsPerHost: 4,
      maxBudgetsPerSpace: 1,
      maxWarningThresholdCount: 2,
      maxBudgetPageSize: 2,
    };
    const value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetStorageLimits: limits },
    );
    seed(value);
    seedBeta(value);
    const alphaRequest = createRequest("capacity-alpha");
    const alphaResponse = value.createBudget(
      BUDGET_UID,
      alphaRequest,
      "prn_owner",
    );
    const betaDraft = tokenDraft(100n);
    betaDraft.displayName = "Beta budget";
    betaDraft.scope = create(BudgetScopeSchema, {
      container: { case: "spaceUid", value: "spc_beta" },
    });
    value.createBudget(
      "bgt_00000000000070008000000000000002",
      create(CreateBudgetRequestSchema, {
        budget: betaDraft,
        idempotencyKey: "capacity-beta",
      }),
      "prn_owner",
    );
    const hostDraft = tokenDraft(100n);
    hostDraft.displayName = "Host budget";
    hostDraft.scope = create(BudgetScopeSchema, {
      container: { case: "hostWide", value: true },
    });
    const hostBudgetUid = "bgt_00000000000070008000000000000003";
    value.createBudget(
      hostBudgetUid,
      create(CreateBudgetRequestSchema, {
        budget: hostDraft,
        idempotencyKey: "capacity-host",
      }),
      "prn_owner",
    );

    expect(value.budgetStorageLimits()).toEqual(limits);
    expect(value.budgetStorageLimits()).not.toBe(limits);
    const authorizationScope = value.findBudgetAuthorizationScope(BUDGET_UID)!;
    authorizationScope.providerRef = "provider.mutated";
    expect(
      value.findBudgetAuthorizationScope(BUDGET_UID)?.providerRef,
    ).toBe("provider.test");
    expect(
      value.findBudgetAuthorizationScope(
        "bgt_00000000000070008000000000000009",
      ),
    ).toBeUndefined();
    expect(() => value.listBudgetPage({
      states: [BudgetState.ACTIVE],
      limit: 3,
    })).toThrow("page limit is invalid");

    const movedHostDraft = tokenDraft(100n);
    movedHostDraft.displayName = "Moved host budget";
    movedHostDraft.scope = create(BudgetScopeSchema, {
      container: { case: "spaceUid", value: "spc_alpha" },
    });
    try {
      value.updateBudget(
        create(UpdateBudgetRequestSchema, {
          budgetUid: hostBudgetUid,
          budget: movedHostDraft,
          expectedRevisionCount: 1,
          idempotencyKey: "capacity-move",
        }),
        "prn_owner",
      );
      throw new Error("expected Space Budget capacity failure");
    } catch (error) {
      expect(error).toBeInstanceOf(DurableBudgetCapacityError);
      expect((error as DurableBudgetCapacityError).limit)
        .toBe("max_budgets_per_space");
      expect((error as DurableBudgetCapacityError).spaceUid)
        .toBe("spc_alpha");
    }
    expect(
      value.findBudgetAuthorizationScope(hostBudgetUid)?.container.case,
    ).toBe("hostWide");

    value.archiveBudget(
      create(ArchiveBudgetRequestSchema, {
        budgetUid: BUDGET_UID,
        expectedRevisionCount: 1,
        idempotencyKey: "capacity-archive",
      }),
      "prn_owner",
    );
    try {
      value.createBudget(
        "bgt_00000000000070008000000000000004",
        create(CreateBudgetRequestSchema, {
          budget: tokenDraft(100n),
          idempotencyKey: "capacity-archived-space",
        }),
        "prn_owner",
      );
      throw new Error("expected retained Space Budget capacity failure");
    } catch (error) {
      expect(error).toBeInstanceOf(DurableBudgetCapacityError);
      expect((error as DurableBudgetCapacityError).limit)
        .toBe("max_budgets_per_space");
    }

    const excessiveThresholds = draft("Excessive thresholds");
    excessiveThresholds.warningThresholdPercents = [10, 20, 30];
    try {
      value.createBudget(
        "bgt_00000000000070008000000000000004",
        create(CreateBudgetRequestSchema, {
          budget: excessiveThresholds,
          idempotencyKey: "capacity-thresholds",
        }),
        "prn_owner",
      );
      throw new Error("expected warning threshold capacity failure");
    } catch (error) {
      expect(error).toBeInstanceOf(DurableBudgetCapacityError);
      expect((error as DurableBudgetCapacityError).limit)
        .toBe("max_warning_threshold_count");
    }

    const secondHostDraft = tokenDraft(100n);
    secondHostDraft.displayName = "Second host budget";
    secondHostDraft.scope = create(BudgetScopeSchema, {
      container: { case: "hostWide", value: true },
    });
    value.createBudget(
      "bgt_00000000000070008000000000000005",
      create(CreateBudgetRequestSchema, {
        budget: secondHostDraft,
        idempotencyKey: "capacity-second-host",
      }),
      "prn_owner",
    );

    const independent = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetStorageLimits: limits },
    );
    try {
      expect(
        independent.createBudget(BUDGET_UID, alphaRequest, "prn_owner"),
      ).toEqual(alphaResponse);
      try {
        independent.createBudget(
          "bgt_00000000000070008000000000000006",
          create(CreateBudgetRequestSchema, {
            budget: secondHostDraft,
            idempotencyKey: "capacity-host-exhausted",
          }),
          "prn_owner",
        );
        throw new Error("expected Host Budget capacity failure");
      } catch (error) {
        expect(error).toBeInstanceOf(DurableBudgetCapacityError);
        expect((error as DurableBudgetCapacityError).limit)
          .toBe("max_budgets_per_host");
      }
      expect(independent.listBudgets()).toHaveLength(4);
    } finally {
      independent.close();
      value.close();
    }
    try {
      new DurableSpaceLedgerRepository(
        databasePath,
        () => new Date(NOW),
        {
          budgetStorageLimits: {
            ...limits,
            maxBudgetsPerHost: 3,
          },
        },
      );
      throw new Error("expected persisted Host Budget capacity failure");
    } catch (error) {
      expect(error).toBeInstanceOf(DurableBudgetCapacityError);
      expect((error as DurableBudgetCapacityError).limit)
        .toBe("max_budgets_per_host");
    }
  });

test("rejects incoherent Budget storage limits before opening storage", () => {
    const valid = {
      maxBudgetsPerHost: 4,
      maxBudgetsPerSpace: 2,
      maxWarningThresholdCount: 2,
      maxBudgetPageSize: 2,
    };
    const invalid = [
      { ...valid, maxBudgetsPerHost: 0 },
      { ...valid, maxBudgetsPerSpace: 5 },
      { ...valid, maxWarningThresholdCount: 100 },
      { ...valid, maxBudgetPageSize: 1_001 },
    ];
    for (const budgetStorageLimits of invalid) {
      expect(() => new DurableSpaceLedgerRepository(
        path(),
        () => new Date(NOW),
        { budgetStorageLimits },
      )).toThrow("Budget storage limits are invalid");
    }
  });

test("replays exact create/update/archive responses across restart", () => {
    const databasePath = path();
    let firstResponse;
    const first = repository(databasePath);
    seed(first);
    try {
      const request = createRequest();
      firstResponse = first.createBudget(BUDGET_UID, request, "prn_owner");
      expect(first.createBudget(BUDGET_UID, request, "prn_owner"))
        .toEqual(firstResponse);
      const conflict = clone(CreateBudgetRequestSchema, request);
      conflict.budget!.displayName = "Changed";
      expect(() => first.createBudget(BUDGET_UID, conflict, "prn_owner"))
        .toThrow("replay conflicts");

      const update = create(UpdateBudgetRequestSchema, {
        budgetUid: BUDGET_UID,
        budget: draft("Updated budget"),
        expectedRevisionCount: 1,
        idempotencyKey: "update-budget",
      });
      const updated = first.updateBudget(update, "prn_owner");
      expect(updated.budget?.budget?.revisionCount).toBe(2);
      expect(updated.budget?.budget?.displayName).toBe("Updated budget");
      expect(first.createBudget(BUDGET_UID, request, "prn_owner"))
        .toEqual(firstResponse);
    } finally {
      first.close();
    }

    const reopened = repository(databasePath);
    try {
      expect(reopened.createBudget(
        BUDGET_UID,
        createRequest(),
        "prn_owner",
      )).toEqual(firstResponse);
      const archive = create(ArchiveBudgetRequestSchema, {
        budgetUid: BUDGET_UID,
        expectedRevisionCount: 2,
        idempotencyKey: "archive-budget",
      });
      const archived = reopened.archiveBudget(archive, "prn_owner");
      expect(archived.budget?.budget?.state).toBe(BudgetState.ARCHIVED);
      expect(archived.budget?.budget?.revisionCount).toBe(3);
      expect(reopened.archiveBudget(archive, "prn_owner")).toEqual(archived);
      expect(reopened.findBudget(BUDGET_UID)?.budget).toEqual(
        archived.budget?.budget,
      );
      expect(reopened.listBudgets()).toHaveLength(1);
    } finally {
      reopened.close();
    }
  });

test("serializes revision CAS across independent repositories", () => {
    const databasePath = path();
    const left = repository(databasePath);
    seed(left);
    left.createBudget(BUDGET_UID, createRequest(), "prn_owner");
    const right = repository(databasePath);
    try {
      const leftUpdate = create(UpdateBudgetRequestSchema, {
        budgetUid: BUDGET_UID,
        budget: draft("Left"),
        expectedRevisionCount: 1,
        idempotencyKey: "left",
      });
      const rightUpdate = create(UpdateBudgetRequestSchema, {
        budgetUid: BUDGET_UID,
        budget: draft("Right"),
        expectedRevisionCount: 1,
        idempotencyKey: "right",
      });
      expect(left.updateBudget(leftUpdate, "prn_owner").budget?.budget?.displayName)
        .toBe("Left");
      expect(() => right.updateBudget(rightUpdate, "prn_owner"))
        .toThrow("precondition");
      expect(right.findBudget(BUDGET_UID)?.budget?.displayName).toBe("Left");
    } finally {
      right.close();
      left.close();
    }
  });

test("fails invalid topology and tampered canonical mirrors closed", () => {
    const databasePath = path();
    const value = repository(databasePath);
    seed(value);
    seedBeta(value);
    try {
      expect(() => value.createBudget(
        "bgt_not-a-uuid",
        createRequest(),
        "prn_owner",
      )).toThrow("typed UUIDv7");

      const unknownSpace = createRequest("unknown-space");
      unknownSpace.budget!.scope!.container = {
        case: "spaceUid",
        value: "spc_missing",
      };
      expect(() => value.createBudget(
        "bgt_00000000000070008000000000000002",
        unknownSpace,
        "prn_owner",
      )).toThrow("active Space");

      const foreignParticipant = createRequest("foreign-participant");
      foreignParticipant.budget!.scope!.participantUid = "prt_beta_owner";
      expect(() => value.createBudget(
        "bgt_00000000000070008000000000000003",
        foreignParticipant,
        "prn_owner",
      )).toThrow("invalid for its scope");

      value.createBudget(BUDGET_UID, createRequest(), "prn_owner");
    } finally {
      value.close();
    }
    const raw = new Database(databasePath);
    expect(() => raw.query(
      `UPDATE budget_revisions SET message = message
       WHERE budget_uid = ?`,
    ).run(BUDGET_UID)).toThrow("Budget revision is immutable");
    raw.query(
      "UPDATE budgets SET maximum_token_count = ? WHERE budget_uid = ?",
    ).run(new Uint8Array(8).fill(9), BUDGET_UID);
    raw.close(false);
    expect(() => repository(databasePath)).toThrow("mirrors are invalid");
  });
});
