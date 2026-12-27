import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  create,
} from "@bufbuild/protobuf";
import {
  AskRaisedEventSchema,
  DispatchStatus,
  DispatchStatusChangedSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  WorkAttemptState,
  WorkCancelReason,
  WorkItemState,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  StartWorkItemRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  FIXED_DATE,
  createBoundManualWorkScenario,
  createTypedWorkFoundation,
  databasePath,
  ledger,
  manualWorkRequest,
  open,
  pendingBudgetWorkAsk,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("publishes a blocking owner pair before reentrant terminal cancellation", () => {
    const path = databasePath();
    const scenario = createBoundManualWorkScenario(path, 868);
    const askUid = transportTestUid("ask", 885);
    const dispatch = scenario.repository.findDispatch(
      scenario.allocation.dispatchUid,
    )!;
    scenario.repository.append(scenario.values.spaceUid, {
      event: ledger({
        case: "askRaised",
        value: create(AskRaisedEventSchema, {
          ask: pendingBudgetWorkAsk({
            askUid,
            spaceUid: scenario.values.spaceUid,
            askingParticipantUid: scenario.values.targetParticipantUid,
            threadUid: scenario.values.threadUid,
            dispatchUid: dispatch.dispatchUid,
            createdAtSeconds: 21n,
          }),
        }),
      }),
    });
    const publicationOrder: string[] = [];
    let boardPublication = 0;
    let conversationPublication = 0;
    scenario.repository.observeBoardCommits(() => {
      boardPublication += 1;
      publicationOrder.push(
        boardPublication === 1 ? "board-blocked" : "board-terminal",
      );
      if (boardPublication === 1) {
        scenario.repository.cancelBlockedDispatch(
          dispatch.dispatchUid,
          scenario.actor.participantUid,
        );
      }
    });
    scenario.repository.observeCommits(() => {
      conversationPublication += 1;
      publicationOrder.push(
        conversationPublication === 1
          ? "conversation-blocked"
          : "conversation-terminal",
      );
    });

    scenario.repository.append(scenario.values.spaceUid, {
      event: ledger({
        case: "dispatchStatusChanged",
        value: create(DispatchStatusChangedSchema, {
          dispatchUid: dispatch.dispatchUid,
          status: DispatchStatus.BLOCKED,
          targets: dispatch.targets,
          askUid,
        }),
      }),
    });

    expect(publicationOrder).toEqual([
      "board-blocked",
      "conversation-blocked",
      "board-terminal",
      "conversation-terminal",
    ]);
    expect(scenario.repository.findWorkAttempt(scenario.workAttemptUid)?.state)
      .toBe(WorkAttemptState.FAILED);
    expect(scenario.repository.findWorkItem(scenario.workItemUid)?.state)
      .toBe(WorkItemState.ACTIVE);
    scenario.repository.close();
  });

test("fails an independently cancelled Work Dispatch and permits a later attempt", () => {
    const path = databasePath();
    const scenario = createBoundManualWorkScenario(path, 870);
    const terminalDate = new Date(FIXED_DATE.getTime() + 2_000);
    const successorUid = transportTestUid("run", 889);
    const boardBefore = scenario.repository.boardStreamBoundary(
      scenario.values.spaceUid,
    ).lastSequence;
    const firstListenerCommits: Array<[bigint, bigint]> = [];
    const secondListenerCommits: Array<[bigint, bigint]> = [];
    let successorStarted = false;
    scenario.repository.observeBoardCommits((commit) => {
      firstListenerCommits.push([
        commit.firstSequence,
        commit.lastSequence,
      ]);
      if (!successorStarted && commit.firstSequence === boardBefore + 1n) {
        successorStarted = true;
        scenario.repository.beginInitialWorkAttemptFoundationIdempotent(
          create(StartWorkItemRequestSchema, {
            workItemUid: scenario.workItemUid,
            idempotencyKey: transportTestUid("idem", 888),
            expectedRevisionCount: 3n,
          }),
          successorUid,
          scenario.actor,
          terminalDate,
        );
      }
    });
    scenario.repository.observeBoardCommits((commit) => {
      secondListenerCommits.push([
        commit.firstSequence,
        commit.lastSequence,
      ]);
    });
    scenario.repository.cancelUnleasedQueuedAgentTurn(
      scenario.allocation.targetTurnUids[0]!,
      scenario.actor.participantUid,
      "turn_cancelled",
      terminalDate,
    );
    expect(
      scenario.repository.findWorkAttempt(scenario.workAttemptUid),
    ).toMatchObject({
      state: WorkAttemptState.FAILED,
      dispatchUid: scenario.allocation.dispatchUid,
    });
    expect(
      scenario.repository.findWorkAttempt(scenario.workAttemptUid)
        ?.terminalError,
    ).toBeUndefined();
    expect(scenario.repository.findWorkAttempt(successorUid)?.state)
      .toBe(WorkAttemptState.PENDING);
    expect(scenario.repository.findWorkItem(scenario.workItemUid)).toMatchObject({
      state: WorkItemState.RUNNING,
      revisionCount: 4n,
      lastAttemptUid: successorUid,
    });
    const expectedCommits: Array<[bigint, bigint]> = [
      [boardBefore + 1n, boardBefore + 2n],
      [boardBefore + 3n, boardBefore + 4n],
    ];
    expect(firstListenerCommits).toEqual(expectedCommits);
    expect(secondListenerCommits).toEqual(expectedCommits);
    scenario.repository.close();
    const restarted = open(path);
    try {
      expect(restarted.findWorkAttempt(scenario.workAttemptUid)?.state)
        .toBe(WorkAttemptState.FAILED);
      expect(restarted.findWorkAttempt(successorUid)?.state)
        .toBe(WorkAttemptState.PENDING);
      expect(restarted.integrityCheck()).toBe("ok");
    } finally {
      restarted.close();
    }
  });

test("resolves a terminal Board pair before a conversation listener closes storage", () => {
    const path = databasePath();
    const scenario = createBoundManualWorkScenario(path, 895);
    let boardPublished = false;
    scenario.repository.observeBoardCommits(() => {
      boardPublished = true;
    });
    scenario.repository.observeCommits(() => {
      scenario.repository.close();
    });
    expect(() =>
      scenario.repository.cancelUnleasedQueuedAgentTurn(
        scenario.allocation.targetTurnUids[0]!,
        scenario.actor.participantUid,
        "turn_cancelled",
        new Date(FIXED_DATE.getTime() + 2_500),
      )
    ).not.toThrow();
    expect(boardPublished).toBe(true);

    const restarted = open(path);
    try {
      expect(restarted.findWorkAttempt(scenario.workAttemptUid)?.state)
        .toBe(WorkAttemptState.FAILED);
      expect(restarted.findWorkItem(scenario.workItemUid)?.state)
        .toBe(WorkItemState.ACTIVE);
    } finally {
      restarted.close();
    }
  });

test("uses durable all-target intent to classify Dispatch cancellation", () => {
    const path = databasePath();
    const scenario = createBoundManualWorkScenario(path, 900);
    expect(() =>
      scenario.repository.beginBoundWorkDispatchCancellationIntent(
        scenario.allocation.dispatchUid,
        scenario.actor.participantUid,
        [],
      )
    ).toThrow(
      "Work Dispatch cancellation intent must cover every target in Dispatch order",
    );
    expect(
      scenario.repository.beginBoundWorkDispatchCancellationIntent(
        scenario.allocation.dispatchUid,
        scenario.actor.participantUid,
        scenario.allocation.targetTurnUids,
      ),
    ).toBe(true);
    const terminalDate = new Date(FIXED_DATE.getTime() + 3_000);
    scenario.repository.cancelUnleasedQueuedAgentTurn(
      scenario.allocation.targetTurnUids[0]!,
      scenario.actor.participantUid,
      "dispatch_cancelled",
      terminalDate,
    );
    expect(
      scenario.repository.findWorkAttempt(scenario.workAttemptUid),
    ).toMatchObject({
      state: WorkAttemptState.CANCELLED,
      cancelReason: WorkCancelReason.DISPATCH_CANCELLED,
      dispatchUid: scenario.allocation.dispatchUid,
    });
    expect(scenario.repository.findWorkItem(scenario.workItemUid)).toMatchObject({
      state: WorkItemState.ACTIVE,
      revisionCount: 3n,
      lastAttemptUid: scenario.workAttemptUid,
    });
    expect(
      scenario.repository.beginBoundWorkDispatchCancellationIntent(
        scenario.allocation.dispatchUid,
        scenario.actor.participantUid,
        scenario.allocation.targetTurnUids,
      ),
    ).toBe(true);
    scenario.repository.close();
    const restarted = open(path);
    try {
      expect(restarted.findWorkAttempt(scenario.workAttemptUid)).toMatchObject({
        state: WorkAttemptState.CANCELLED,
        cancelReason: WorkCancelReason.DISPATCH_CANCELLED,
      });
      expect(restarted.integrityCheck()).toBe("ok");
    } finally {
      restarted.close();
    }
  });

test("migrates a v47 terminal bound Dispatch into its atomic Board pair", () => {
    const path = databasePath();
    const scenario = createBoundManualWorkScenario(path, 915);
    const boardBefore = scenario.repository.boardStreamBoundary(
      scenario.values.spaceUid,
    ).lastSequence;
    const detached = new Database(path, { strict: true });
    detached.exec(`
      CREATE TABLE saved_work_dispatch_binding AS
        SELECT * FROM work_dispatch_bindings;
      DROP TRIGGER work_dispatch_bindings_update;
      DROP TRIGGER work_dispatch_bindings_delete;
      DELETE FROM work_dispatch_bindings;
      CREATE TRIGGER work_dispatch_bindings_update
      BEFORE UPDATE ON work_dispatch_bindings BEGIN
        SELECT RAISE(ABORT, 'Work Dispatch binding is immutable');
      END;
      CREATE TRIGGER work_dispatch_bindings_delete
      BEFORE DELETE ON work_dispatch_bindings BEGIN
        SELECT RAISE(ABORT, 'Work Dispatch binding is append-only');
      END;
    `);
    detached.close(false);

    scenario.repository.cancelUnleasedQueuedAgentTurn(
      scenario.allocation.targetTurnUids[0]!,
      scenario.actor.participantUid,
      "turn_cancelled",
      new Date(FIXED_DATE.getTime() + 1_000),
    );
    expect(scenario.repository.findWorkAttempt(scenario.workAttemptUid)?.state)
      .toBe(WorkAttemptState.DISPATCHED);
    scenario.repository.close();

    const downgraded = new Database(path, { strict: true });
    downgraded.exec(`
      DROP TRIGGER pending_ask_capacity_update;
      DROP TABLE pending_ask_capacity;
      INSERT INTO work_dispatch_bindings
        SELECT * FROM saved_work_dispatch_binding;
      DROP TABLE saved_work_dispatch_binding;
      DROP TRIGGER work_dispatch_state_transitions_update;
      DROP TRIGGER work_dispatch_state_transitions_delete;
      DROP TABLE work_dispatch_state_transitions;
      DROP TRIGGER work_dispatch_state_floors_update;
      DROP TRIGGER work_dispatch_state_floors_delete;
      DROP TABLE work_dispatch_state_floors;
      DROP TRIGGER work_dispatch_terminal_bindings_update;
      DROP TRIGGER work_dispatch_terminal_bindings_delete;
      DROP TABLE work_dispatch_terminal_bindings;
      DROP TRIGGER work_dispatch_cancellation_intents_update;
      DROP TRIGGER work_dispatch_cancellation_intents_delete;
      DROP TABLE work_dispatch_cancellation_intents;
      PRAGMA user_version = 47;
    `);
    downgraded.close(false);

    const migrated = open(path);
    try {
      expect(migrated.findWorkAttempt(scenario.workAttemptUid)).toMatchObject({
        state: WorkAttemptState.FAILED,
        dispatchUid: scenario.allocation.dispatchUid,
      });
      expect(migrated.findWorkItem(scenario.workItemUid)).toMatchObject({
        state: WorkItemState.ACTIVE,
        revisionCount: 3n,
        lastAttemptUid: scenario.workAttemptUid,
      });
      expect(
        migrated.boardStreamBoundary(scenario.values.spaceUid).lastSequence,
      ).toBe(boardBefore + 2n);
    } finally {
      migrated.close();
    }
    const versionCheck = new Database(path, { strict: true });
    expect(
      (versionCheck.query("PRAGMA user_version").get() as {
        user_version: number;
      }).user_version,
    ).toBe(87);
    versionCheck.close(false);
  });

test("rolls a terminal Dispatch fact back when its Board pair cannot append", () => {
    const path = databasePath();
    const scenario = createBoundManualWorkScenario(path, 930);
    scenario.repository.beginBoundWorkDispatchCancellationIntent(
      scenario.allocation.dispatchUid,
      scenario.actor.participantUid,
      scenario.allocation.targetTurnUids,
    );
    const conversationBefore = scenario.repository.streamBoundary(
      scenario.values.spaceUid,
    ).lastSequence;
    const boardBefore = scenario.repository.boardStreamBoundary(
      scenario.values.spaceUid,
    ).lastSequence;
    const sequenceBytes = (value: bigint) => {
      const bytes = new Uint8Array(8);
      new DataView(bytes.buffer).setBigUint64(0, value);
      return bytes;
    };
    const tampered = new Database(path, { strict: true });
    tampered.query(
      "UPDATE board_stream_heads SET last_seq = ? WHERE space_uid = ?",
    ).run(
      sequenceBytes((1n << 64n) - 2n),
      scenario.values.spaceUid,
    );
    tampered.close(false);
    expect(() =>
      scenario.repository.cancelUnleasedQueuedAgentTurn(
        scenario.allocation.targetTurnUids[0]!,
        scenario.actor.participantUid,
        "dispatch_cancelled",
        new Date(FIXED_DATE.getTime() + 4_000),
      )
    ).toThrow("Board stream sequence is exhausted");
    expect(
      scenario.repository.streamBoundary(scenario.values.spaceUid)
        .lastSequence,
    ).toBe(conversationBefore);
    expect(
      scenario.repository.findTurnView(
        scenario.allocation.targetTurnUids[0]!,
      )?.turn?.status,
    ).toBe(TurnStatus.QUEUED);
    expect(
      scenario.repository.findDispatch(scenario.allocation.dispatchUid)
        ?.status,
    ).toBe(DispatchStatus.RUNNING);
    expect(
      scenario.repository.findWorkAttempt(scenario.workAttemptUid)?.state,
    ).toBe(WorkAttemptState.DISPATCHED);
    expect(scenario.repository.findWorkItem(scenario.workItemUid)?.state)
      .toBe(WorkItemState.RUNNING);

    const restored = new Database(path, { strict: true });
    restored.query(
      "UPDATE board_stream_heads SET last_seq = ? WHERE space_uid = ?",
    ).run(sequenceBytes(boardBefore), scenario.values.spaceUid);
    restored.close(false);
    scenario.repository.cancelUnleasedQueuedAgentTurn(
      scenario.allocation.targetTurnUids[0]!,
      scenario.actor.participantUid,
      "dispatch_cancelled",
      new Date(FIXED_DATE.getTime() + 4_000),
    );
    expect(
      scenario.repository.findWorkAttempt(scenario.workAttemptUid)?.state,
    ).toBe(WorkAttemptState.CANCELLED);
    scenario.repository.close();
    const restarted = open(path);
    restarted.close();
  });

test("rolls a blocking Dispatch fact back when its Board pair cannot append", () => {
    const path = databasePath();
    const scenario = createBoundManualWorkScenario(path, 932);
    const askUid = transportTestUid("ask", 949);
    const dispatch = scenario.repository.findDispatch(
      scenario.allocation.dispatchUid,
    )!;
    scenario.repository.append(scenario.values.spaceUid, {
      event: ledger({
        case: "askRaised",
        value: create(AskRaisedEventSchema, {
          ask: pendingBudgetWorkAsk({
            askUid,
            spaceUid: scenario.values.spaceUid,
            askingParticipantUid: scenario.values.targetParticipantUid,
            threadUid: scenario.values.threadUid,
            dispatchUid: dispatch.dispatchUid,
            createdAtSeconds: 22n,
          }),
        }),
      }),
    });
    const conversationBefore = scenario.repository.streamBoundary(
      scenario.values.spaceUid,
    ).lastSequence;
    const boardBefore = scenario.repository.boardStreamBoundary(
      scenario.values.spaceUid,
    ).lastSequence;
    const sequenceBytes = (value: bigint) => {
      const bytes = new Uint8Array(8);
      new DataView(bytes.buffer).setBigUint64(0, value);
      return bytes;
    };
    const tampered = new Database(path, { strict: true });
    tampered.query(
      "UPDATE board_stream_heads SET last_seq = ? WHERE space_uid = ?",
    ).run(
      sequenceBytes((1n << 64n) - 2n),
      scenario.values.spaceUid,
    );
    tampered.close(false);

    expect(() =>
      scenario.repository.append(scenario.values.spaceUid, {
        event: ledger({
          case: "dispatchStatusChanged",
          value: create(DispatchStatusChangedSchema, {
            dispatchUid: dispatch.dispatchUid,
            status: DispatchStatus.BLOCKED,
            targets: dispatch.targets,
            askUid,
          }),
        }),
      })
    ).toThrow("Board stream sequence is exhausted");
    expect(
      scenario.repository.streamBoundary(scenario.values.spaceUid)
        .lastSequence,
    ).toBe(conversationBefore);
    expect(scenario.repository.findDispatch(dispatch.dispatchUid)?.status)
      .toBe(DispatchStatus.RUNNING);
    expect(scenario.repository.findWorkAttempt(scenario.workAttemptUid)?.state)
      .toBe(WorkAttemptState.DISPATCHED);
    expect(scenario.repository.findWorkItem(scenario.workItemUid)?.state)
      .toBe(WorkItemState.RUNNING);

    const restored = new Database(path, { strict: true });
    restored.query(
      "UPDATE board_stream_heads SET last_seq = ? WHERE space_uid = ?",
    ).run(sequenceBytes(boardBefore), scenario.values.spaceUid);
    restored.close(false);
    scenario.repository.close();
  });

test("rolls authority failure back without orphaning a Work Dispatch", () => {
    const path = databasePath();
    let repository = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      {
        workDispatchAuthorityPolicy: {
          revisionSha256: new Uint8Array(32).fill(0x48),
          authorize() {
            throw new Error("grant denied");
          },
        },
      },
    );
    const foundation = createTypedWorkFoundation(repository, 820);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    const created = repository.createWorkItemFoundationIdempotent(
      manualWorkRequest(foundation, transportTestUid("idem", 827)),
      transportTestUid("wrk", 828),
      actor,
      actor,
      FIXED_DATE,
    );
    const workAttemptUid = transportTestUid("run", 829);
    repository.beginInitialWorkAttemptFoundationIdempotent(
      create(StartWorkItemRequestSchema, {
        workItemUid: created.response.workItem!.workItemUid,
        idempotencyKey: transportTestUid("idem", 830),
        expectedRevisionCount: 1n,
      }),
      workAttemptUid,
      actor,
      FIXED_DATE,
    );
    const conversationBefore = repository.streamBoundary(
      foundation.spaceUid,
    );
    const boardBefore = repository.boardStreamBoundary(
      foundation.spaceUid,
    );
    expect(() =>
      repository.bindPendingWorkAttemptDispatchIdempotent(
        workAttemptUid,
        {
          dispatchUid: transportTestUid("dsp", 831),
          inputTurnUid: transportTestUid("trn", 832),
          targetTurnUids: [transportTestUid("trn", 833)],
        },
        actor,
      )
    ).toThrow("grant denied");
    expect(repository.findWorkAttempt(workAttemptUid)).toMatchObject({
      state: WorkAttemptState.PENDING,
    });
    expect(repository.findWorkAttempt(workAttemptUid)?.dispatchUid)
      .toBeUndefined();
    expect(repository.findDispatch(
      transportTestUid("dsp", 831),
    )).toBeUndefined();
    expect(repository.streamBoundary(foundation.spaceUid)).toEqual(
      conversationBefore,
    );
    expect(repository.boardStreamBoundary(foundation.spaceUid)).toEqual(
      boardBefore,
    );
    repository.close();

    repository = open(path);
    try {
      expect(repository.findWorkAttempt(workAttemptUid)).toMatchObject({
        state: WorkAttemptState.PENDING,
      });
      expect(repository.findWorkAttempt(workAttemptUid)?.dispatchUid)
        .toBeUndefined();
      expect(repository.integrityCheck()).toBe("ok");
    } finally {
      repository.close();
    }
  });

test("rejects a missing Work Dispatch immutability trigger on startup", () => {
    const path = databasePath();
    const repository = open(path);
    repository.close();

    const triggerTamper = new Database(path, { strict: true });
    triggerTamper.exec("DROP TRIGGER work_dispatch_bindings_delete");
    triggerTamper.close(false);
    expect(() => open(path)).toThrow(
      "Work Dispatch binding immutability triggers are missing or invalid",
    );
  });

test("rejects same-name no-op Work Dispatch triggers on startup", () => {
    const path = databasePath();
    const repository = open(path);
    repository.close();

    const triggerTamper = new Database(path, { strict: true });
    triggerTamper.exec(`
      DROP TRIGGER work_dispatch_terminal_bindings_update;
      CREATE TRIGGER work_dispatch_terminal_bindings_update
      BEFORE UPDATE ON work_dispatch_terminal_bindings BEGIN
        SELECT 1;
      END;
    `);
    triggerTamper.close(false);
    expect(() => open(path)).toThrow(
      "Work Dispatch binding immutability triggers are missing or invalid",
    );
  });
});
