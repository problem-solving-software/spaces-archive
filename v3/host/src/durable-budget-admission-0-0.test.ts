import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  create,
} from "@bufbuild/protobuf";
import {
  ContentPartSchema,
  AskState,
  DispatchStatus,
  TextPartSchema,
  ThreadSchema,
  ThreadStatus,
  UsageCapsSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  CreateWorkItemRequestSchema,
  StartWorkItemRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  WorkAttemptState,
  WorkItemState,
  WorkMode,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  CreateBudgetRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_service_pb.ts";
import {
  BudgetState,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  BUDGET_UID,
  NOW,
  blockedWorkScenario,
  createRequest,
  dispatchAdmission,
  path,
  repository,
  seed,
  timestamp,
  tokenDraft,
} from "./durable-budget-admission-helpers.ts";

describe("durable Budget admission foundation", () => {
test("atomically blocks an ordinary Work Dispatch through Budget admission", () => {
    const databasePath = path();
    const policy = {
      revisionSha256: new Uint8Array(32).fill(0x45),
      resolveTarget: () => ({
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        finiteReservationCaps: create(UsageCapsSchema, {
          maximumTokenCount: 80n,
        }),
      }),
    };
    const authority = {
      revisionSha256: new Uint8Array(32).fill(0x46),
      authorize: () => ({
        authorityBindingSha256: new Uint8Array(32).fill(0x47),
      }),
    };
    let value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      {
        budgetAdmissionRuntimePolicy: policy,
        workDispatchAuthorityPolicy: authority,
      },
    );
    const spaceUid = transportTestUid("spc", 1210);
    const threadUid = transportTestUid("thr", 1211);
    const ownerParticipantUid = transportTestUid("prt", 1212);
    const ownerPrincipalUid = transportTestUid("pri", 1213);
    const targetParticipantUid = transportTestUid("prt", 1214);
    const controllerParticipantUid = transportTestUid("prt", 1215);
    const owner = create(ParticipantSchema, {
      participantUid: ownerParticipantUid,
      kind: ParticipantKind.HUMAN,
      displayName: "Owner",
      principalUid: ownerPrincipalUid,
      createdAt: timestamp(),
    });
    const thread = create(ThreadSchema, {
      threadUid,
      spaceUid,
      title: "Work",
      status: ThreadStatus.ACTIVE,
      createdByParticipantUid: ownerParticipantUid,
      createdAt: timestamp(),
      updatedAt: timestamp(),
    });
    value.createSpace({
      space: create(SpaceSchema, {
        spaceUid,
        name: "Work",
        status: SpaceStatus.ACTIVE,
        defaultThreadUid: threadUid,
        createdByParticipantUid: ownerParticipantUid,
        createdAt: timestamp(),
        updatedAt: timestamp(),
      }),
      creator: owner,
      defaultThread: thread,
      emittedAt: NOW,
    });
    value.admitParticipant(spaceUid, create(ParticipantSchema, {
      participantUid: targetParticipantUid,
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Worker",
      agentUid: transportTestUid("agt", 1216),
      principalUid: transportTestUid("pri", 1217),
      createdAt: timestamp(),
    }));
    value.admitParticipant(spaceUid, create(ParticipantSchema, {
      participantUid: controllerParticipantUid,
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Budget controller",
      agentUid: transportTestUid("agt", 1218),
      principalUid: transportTestUid("pri", 1219),
      createdAt: timestamp(),
    }));
    const workBudget = tokenDraft(10n);
    workBudget.scope!.container = { case: "spaceUid", value: spaceUid };
    workBudget.scope!.participantUid = targetParticipantUid;
    value.createBudget(
      BUDGET_UID,
      create(CreateBudgetRequestSchema, {
        budget: workBudget,
        idempotencyKey: "work-budget",
      }),
      ownerPrincipalUid,
    );
    const actor = {
      principalUid: ownerPrincipalUid,
      participantUid: ownerParticipantUid,
    };
    const item = value.createWorkItemFoundationIdempotent(
      create(CreateWorkItemRequestSchema, {
        idempotencyKey: "work-create",
        workItem: {
          spaceUid,
          threadUid,
          title: "Budgeted work",
          promptParts: [create(ContentPartSchema, {
            part: {
              case: "text",
              value: create(TextPartSchema, { text: "Run safely." }),
            },
          })],
          targetParticipantUids: [targetParticipantUid],
          mode: WorkMode.MANUAL,
        },
      }),
      transportTestUid("wrk", 1201),
      actor,
      actor,
      NOW,
    ).response.workItem!;
    value.beginInitialWorkAttemptFoundationIdempotent(
      create(StartWorkItemRequestSchema, {
        workItemUid: item.workItemUid,
        expectedRevisionCount: item.revisionCount,
        idempotencyKey: "work-start",
      }),
      transportTestUid("run", 1202),
      actor,
      NOW,
    );
    const bound = value.bindPendingWorkAttemptDispatchIdempotent(
      transportTestUid("run", 1202),
      {
        dispatchUid: transportTestUid("dsp", 1203),
        inputTurnUid: transportTestUid("trn", 1204),
        targetTurnUids: [transportTestUid("trn", 1205)],
        budgetAskUid: transportTestUid("ask", 1206),
        budgetControllerParticipantUid: controllerParticipantUid,
      },
      actor,
    );
    expect(bound.response.dispatch?.status).toBe(DispatchStatus.BLOCKED);
    expect(bound.workAttempt.state).toBe(WorkAttemptState.BLOCKED);
    expect(value.findWorkItem(item.workItemUid)?.state).toBe(
      WorkItemState.BLOCKED,
    );
    expect(value.findAsk(transportTestUid("ask", 1206))?.state).toBe(
      AskState.PENDING,
    );
    expect(
      value.boardStreamBoundary(spaceUid).lastSequence,
    ).toBe(5n);
    const bindingEvent = bound.boardEnvelope?.event;
    expect(bindingEvent?.case).toBe("board");
    if (bindingEvent?.case !== "board") {
      throw new Error("missing Work binding Board event");
    }
    expect(bindingEvent.value.event.case).toBe("workAttemptUpdated");
    if (bindingEvent.value.event.case !== "workAttemptUpdated") {
      throw new Error("missing WorkAttemptUpdated binding event");
    }
    expect(bindingEvent.value.event.value.workAttempt?.state).toBe(
      WorkAttemptState.BLOCKED,
    );
    value.close();

    value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      {
        budgetAdmissionRuntimePolicy: policy,
        workDispatchAuthorityPolicy: authority,
      },
    );
    try {
      expect(value.findWorkAttempt(transportTestUid("run", 1202))?.state).toBe(
        WorkAttemptState.BLOCKED,
      );
      expect(value.integrityCheck()).toBe("ok");
    } finally {
      value.close();
    }
  });

test("resumes budget-blocked Work from its final admitted state across restart", () => {
    const databasePath = path();
    const scenario = blockedWorkScenario(databasePath, 1240);
    expect(
      scenario.value.boardStreamBoundary(scenario.spaceUid).lastSequence,
    ).toBe(scenario.boardBeforeBinding + 2n);
    scenario.value.close();

    let value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      {
        budgetAdmissionRuntimePolicy: scenario.policy,
        workDispatchAuthorityPolicy: scenario.authority,
      },
    );
    expect(value.findWorkAttempt(scenario.workAttemptUid)?.state).toBe(
      WorkAttemptState.BLOCKED,
    );
    expect(value.findWorkItem(scenario.workItemUid)?.state).toBe(
      WorkItemState.BLOCKED,
    );
    value.answerBudgetAskIdempotent(
      create(AnswerAskRequestSchema, {
        askUid: scenario.askUid,
        selectedOptionKey: "approve_once",
        idempotencyKey: "resume-work-budget",
      }),
      scenario.actor.principalUid,
      scenario.actor.participantUid,
    );
    expect(value.findWorkAttempt(scenario.workAttemptUid)?.state).toBe(
      WorkAttemptState.DISPATCHED,
    );
    expect(value.findWorkItem(scenario.workItemUid)?.state).toBe(
      WorkItemState.RUNNING,
    );
    value.close();

    value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      {
        budgetAdmissionRuntimePolicy: scenario.policy,
        workDispatchAuthorityPolicy: scenario.authority,
      },
    );
    try {
      expect(value.findWorkAttempt(scenario.workAttemptUid)?.state).toBe(
        WorkAttemptState.DISPATCHED,
      );
      expect(value.findWorkItem(scenario.workItemUid)?.state).toBe(
        WorkItemState.RUNNING,
      );
      expect(value.integrityCheck()).toBe("ok");
    } finally {
      value.close();
    }
  });

test("terminalizes denied budget-blocked Work across restart", () => {
    const databasePath = path();
    const scenario = blockedWorkScenario(databasePath, 1280);
    scenario.value.close();

    let value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      {
        budgetAdmissionRuntimePolicy: scenario.policy,
        workDispatchAuthorityPolicy: scenario.authority,
      },
    );
    value.answerBudgetAskIdempotent(
      create(AnswerAskRequestSchema, {
        askUid: scenario.askUid,
        selectedOptionKey: "deny",
        idempotencyKey: "stop-work-budget",
      }),
      scenario.actor.principalUid,
      scenario.actor.participantUid,
    );
    expect(value.findDispatch(scenario.dispatchUid)?.status).toBe(
      DispatchStatus.FAILED,
    );
    expect(value.findWorkAttempt(scenario.workAttemptUid)?.state).toBe(
      WorkAttemptState.FAILED,
    );
    expect(value.findWorkItem(scenario.workItemUid)?.state).toBe(
      WorkItemState.ACTIVE,
    );
    value.close();

    value = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      {
        budgetAdmissionRuntimePolicy: scenario.policy,
        workDispatchAuthorityPolicy: scenario.authority,
      },
    );
    try {
      expect(value.findWorkAttempt(scenario.workAttemptUid)?.state).toBe(
        WorkAttemptState.FAILED,
      );
      expect(value.findWorkItem(scenario.workItemUid)?.state).toBe(
        WorkItemState.ACTIVE,
      );
      expect(value.integrityCheck()).toBe("ok");
    } finally {
      value.close();
    }
  });

test("migrates v27 additively and persists canonical Budget revisions", () => {
    const databasePath = path();
    const initial = repository(databasePath);
    seed(initial);
    initial.close();
    const raw = new Database(databasePath);
    raw.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TRIGGER pending_ask_capacity_update;
      DROP TABLE pending_ask_capacity;
      DROP TABLE dispatch_aggregate_charge_entries;
      DROP TABLE execution_lease_aggregate_bindings;
      DROP TABLE dispatch_target_aggregate_allocations;
      DROP TABLE dispatch_target_aggregate_plan_bindings;
      DROP TABLE dispatch_aggregate_reservations;
      DROP TABLE dispatch_aggregate_accounting_state;
      DROP TABLE budget_threshold_markers;
      DROP TABLE budget_charge_entries;
      DROP TABLE execution_lease_budget_bindings;
      DROP TABLE dispatch_target_admission_plans;
      DROP TABLE budget_reservations;
      DROP TABLE budget_windows;
      DROP TABLE budget_request_journal;
      DROP TABLE budget_snapshot_schema_state;
      DROP TABLE budget_revision_projection;
      DROP TABLE budget_revisions;
      DROP TABLE budgets;
      DROP TABLE budget_accounting_state;
      PRAGMA user_version = 27;
    `);
    raw.close(false);

    const migrated = repository(databasePath);
    try {
      expect(
        (new Database(databasePath).query("PRAGMA user_version").get() as {
          user_version: number;
        }).user_version,
      ).toBe(87);
      const response = migrated.createBudget(
        BUDGET_UID,
        createRequest(),
        "prn_owner",
      );
      expect(response.budget?.budget?.budgetUid).toBe(BUDGET_UID);
      expect(response.budget?.budget?.revisionCount).toBe(1);
      expect(response.budget?.budget?.state).toBe(BudgetState.ACTIVE);
      expect(response.budget?.currentWindow?.startsAt?.seconds).toBe(
        BigInt(Date.parse("2026-07-01T00:00:00.000Z") / 1_000),
      );
      expect(response.budget?.currentWindow?.endsAt?.seconds).toBe(
        BigInt(Date.parse("2026-08-01T00:00:00.000Z") / 1_000),
      );
      expect(response.budget?.currentWindow?.remainingCaps?.maximumTokenCount)
        .toBe(1_000n);
      expect(migrated.integrityCheck()).toBe("ok");
    } finally {
      migrated.close();
    }
  });

test("migrates v28 aggregate accounting additively without rewriting durable state", () => {
    const databasePath = path();
    const initial = repository(databasePath);
    seed(initial);
    initial.close();
    const raw = new Database(databasePath);
    raw.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TRIGGER pending_ask_capacity_update;
      DROP TABLE pending_ask_capacity;
      DROP TABLE dispatch_aggregate_charge_entries;
      DROP TABLE execution_lease_aggregate_bindings;
      DROP TABLE dispatch_target_aggregate_allocations;
      DROP TABLE dispatch_target_aggregate_plan_bindings;
      DROP TABLE dispatch_aggregate_reservations;
      DROP TABLE dispatch_aggregate_accounting_state;
      DROP INDEX dispatch_target_admission_plan_digest;
      PRAGMA user_version = 28;
    `);
    raw.close(false);

    const migrated = repository(databasePath);
    try {
      expect(migrated.findSpace("spc_alpha")?.name).toBe("Alpha");
      const verification = new Database(databasePath);
      try {
        expect(
          (verification.query("PRAGMA user_version").get() as {
            user_version: number;
          }).user_version,
        ).toBe(87);
        expect(
          (verification.query(
            `SELECT COUNT(*) AS count
             FROM dispatch_aggregate_accounting_state`,
          ).get() as { count: number }).count,
        ).toBe(1);
        expect(
          (verification.query(
            `SELECT COUNT(*) AS count
             FROM dispatch_aggregate_reservations`,
          ).get() as { count: number }).count,
        ).toBe(0);
      } finally {
        verification.close(false);
      }
    } finally {
      migrated.close();
    }
  });

test("migrates v29 Budget accounting sequences additively", () => {
    const databasePath = path();
    const policy = {
      revisionSha256: new Uint8Array(32).fill(2),
      resolveTarget: () => ({
        harnessRef: "harness.test",
        providerRef: "provider.test",
        modelRef: "model.test",
        finiteReservationCaps: create(UsageCapsSchema, {
          maximumTokenCount: 80n,
        }),
      }),
    };
    const initial = new DurableSpaceLedgerRepository(
      databasePath,
      () => new Date(NOW),
      { budgetAdmissionRuntimePolicy: policy },
    );
    seed(initial);
    initial.createBudget(
      BUDGET_UID,
      create(CreateBudgetRequestSchema, {
        budget: tokenDraft(100n),
        idempotencyKey: "migration-budget",
      }),
      "prn_owner",
    );
    const admitted = dispatchAdmission(
      "dsp_migration",
      "trn_input_migration",
      "trn_target_migration",
      "migration-dispatch",
    );
    initial.createBudgetAdmittedDispatchIdempotent(
      "spc_alpha",
      admitted.append,
      admitted.response,
      admitted.idempotency,
      {
        askUid: "ask_00000000000070008000000000000011",
        controllerParticipantUid: "prt_budget_controller",
      },
    );
    initial.close();
    const raw = new Database(databasePath);
    raw.exec(`
      DROP TRIGGER pending_ask_capacity_update;
      DROP TABLE pending_ask_capacity;
      DROP TABLE budget_snapshot_schema_state;
      DROP TABLE budget_revision_projection;
      DROP TRIGGER budget_revision_update;
      DROP TRIGGER budget_revision_delete;
      DROP TRIGGER budget_charge_snapshot_delete;
      DROP TRIGGER budget_charge_snapshot_update;
      DROP TRIGGER budget_charge_snapshot_insert;
      DROP TRIGGER budget_reservation_snapshot_delete;
      DROP TRIGGER budget_reservation_snapshot_sequence_update;
      DROP TRIGGER budget_reservation_snapshot_release;
      DROP TRIGGER budget_reservation_snapshot_insert;
      DROP INDEX budget_charge_entries_snapshot;
      DROP INDEX budget_reservations_snapshot;
      ALTER TABLE budget_charge_entries DROP COLUMN change_seq;
      ALTER TABLE budget_reservations DROP COLUMN released_change_seq;
      ALTER TABLE budget_reservations DROP COLUMN created_change_seq;
      PRAGMA user_version = 29;
    `);
    raw.close(false);

    const migrated = repository(databasePath);
    try {
      expect(migrated.findSpace("spc_alpha")?.name).toBe("Alpha");
      expect(
        migrated.findBudget(BUDGET_UID)?.currentWindow?.reserved
          ?.estimatedCompletionTokenCount,
      ).toBe(80n);
      expect(migrated.listBudgetPage({
        states: [BudgetState.ACTIVE],
        limit: 1,
      }).budgets[0]?.budget?.budgetUid).toBe(BUDGET_UID);
      expect(() => migrated.listBudgetPage({
        states: [BudgetState.ACTIVE],
        limit: 1,
        snapshotSequence: 0n,
        asOf: timestamp(),
      })).toThrow("outside the retained range");
      const verification = new Database(databasePath);
      try {
        expect(
          (verification.query("PRAGMA user_version").get() as {
            user_version: number;
          }).user_version,
        ).toBe(87);
        expect(
          (verification.query(
            `SELECT COUNT(*) AS count
             FROM pragma_table_info('budget_reservations')
             WHERE name IN ('created_change_seq', 'released_change_seq')`,
          ).get() as { count: number }).count,
        ).toBe(2);
        expect(
          (verification.query(
            `SELECT COUNT(*) AS count
             FROM sqlite_master
             WHERE type = 'trigger'
               AND name LIKE 'budget_%_snapshot_%'`,
          ).get() as { count: number }).count,
        ).toBe(7);
      } finally {
        verification.close(false);
      }
      expect(migrated.integrityCheck()).toBe("ok");
    } finally {
      migrated.close();
    }
  });

test("migrates schema v31 through immutable teardown and consumed-supersession journals", () => {
    const databasePath = path();
    repository(databasePath).close();
    const raw = new Database(databasePath);
    raw.exec(`
      DROP TRIGGER pending_ask_capacity_update;
      DROP TABLE pending_ask_capacity;
      DROP TABLE budget_consumed_lease_supersession_finalizations;
      DROP TABLE budget_consumed_lease_supersessions;
      DROP TABLE budget_preconsume_generation_teardown_receipts;
      DROP TABLE budget_preconsume_generation_teardown_requests;
      DROP INDEX execution_lease_worker_generation_identity_v32;
      DROP TABLE work_dispatch_bindings;
      PRAGMA user_version = 31;
    `);
    raw.close(false);

    const migrated = repository(databasePath);
    try {
      const verification = new Database(databasePath);
      try {
        expect(
          (verification.query("PRAGMA user_version").get() as {
            user_version: number;
          }).user_version,
        ).toBe(87);
        expect(
          (verification.query(
            `SELECT COUNT(*) AS count FROM sqlite_master
             WHERE type = 'table'
               AND name LIKE 'budget_preconsume_generation_teardown_%'`,
          ).get() as { count: number }).count,
        ).toBe(2);
        expect(
          (verification.query(
            `SELECT COUNT(*) AS count FROM sqlite_master
             WHERE type = 'trigger'
               AND name LIKE 'budget_preconsume_generation_teardown_%'`,
          ).get() as { count: number }).count,
        ).toBe(4);
        expect(
          (verification.query(
            `SELECT COUNT(*) AS count FROM sqlite_master
             WHERE type = 'table'
               AND name LIKE 'budget_consumed_lease_supersession%'`,
          ).get() as { count: number }).count,
        ).toBe(2);
        expect(
          (verification.query(
            `SELECT COUNT(*) AS count FROM sqlite_master
             WHERE type = 'trigger'
               AND name LIKE 'budget_consumed_lease_supersession%'`,
          ).get() as { count: number }).count,
        ).toBe(4);
        expect(
          (verification.query(
            `SELECT sql FROM sqlite_master
             WHERE type = 'table'
               AND name = 'execution_lease_interruptions'`,
          ).get() as { sql: string }).sql,
        ).toContain("budget_cap_decreased");
      } finally {
        verification.close(false);
      }
      expect(migrated.integrityCheck()).toBe("ok");
    } finally {
      migrated.close();
    }
  });
});
