import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  DispatchStatus,
  SpaceLedgerEventSchema,
  TurnSchema,
  TurnStartedSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  WorkAttemptState,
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
  createPendingManualWorkScenario,
  createTypedWorkFoundation,
  databasePath,
  manualWorkRequest,
  open,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("atomically binds one PENDING WorkAttempt to one ordinary Dispatch", () => {
    const path = databasePath();
    const authorityCalls: string[] = [];
    const authorityPolicy = {
      revisionSha256: new Uint8Array(32).fill(0x47),
      authorize(input: {
        readonly request: { readonly idempotencyKey: string };
        readonly workAttempt: { readonly workAttemptUid: string };
      }) {
        authorityCalls.push(input.request.idempotencyKey);
        expect(input.request.idempotencyKey).toBe(
          `work/${input.workAttempt.workAttemptUid}/dispatch`,
        );
        return {
          authorityBindingSha256: new Uint8Array(32).fill(0xa7),
        };
      },
    };
    let repository = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      { workDispatchAuthorityPolicy: authorityPolicy },
    );
    const foundation = createTypedWorkFoundation(repository, 760);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    const created = repository.createWorkItemFoundationIdempotent(
      manualWorkRequest(foundation, transportTestUid("idem", 767)),
      transportTestUid("wrk", 768),
      actor,
      actor,
      FIXED_DATE,
    );
    const workItemUid = created.response.workItem!.workItemUid;
    const workAttemptUid = transportTestUid("run", 769);
    repository.beginInitialWorkAttemptFoundationIdempotent(
      create(StartWorkItemRequestSchema, {
        workItemUid,
        idempotencyKey: transportTestUid("idem", 770),
        expectedRevisionCount: 1n,
      }),
      workAttemptUid,
      actor,
      FIXED_DATE,
    );
    const conversationBefore = repository.streamBoundary(
      foundation.spaceUid,
    ).lastSequence;
    const boardBefore = repository.boardStreamBoundary(
      foundation.spaceUid,
    ).lastSequence;
    const conversationCommits: unknown[] = [];
    const boardCommits: unknown[] = [];
    repository.observeCommits((commit) => conversationCommits.push(commit));
    repository.observeBoardCommits((commit) => boardCommits.push(commit));
    repository.observeCommits(() => {
      throw new Error("listener failure");
    });
    repository.observeBoardCommits(() => {
      throw new Error("listener failure");
    });
    const allocation = {
      dispatchUid: transportTestUid("dsp", 771),
      inputTurnUid: transportTestUid("trn", 772),
      targetTurnUids: [transportTestUid("trn", 773)],
    };
    const result = repository.bindPendingWorkAttemptDispatchIdempotent(
      workAttemptUid,
      allocation,
      actor,
    );
    expect(result.replayed).toBe(false);
    expect(result.workAttempt).toMatchObject({
      workAttemptUid,
      state: WorkAttemptState.DISPATCHED,
      dispatchUid: allocation.dispatchUid,
    });
    const dispatch = result.response.dispatch!;
    expect(dispatch).toMatchObject({
      dispatchUid: allocation.dispatchUid,
      spaceUid: foundation.spaceUid,
      threadUid: foundation.threadUid,
      inputTurnUid: allocation.inputTurnUid,
      status: DispatchStatus.RUNNING,
    });
    expect(dispatch.targets).toEqual([
      expect.objectContaining({
        participantUid: foundation.targetParticipantUid,
        turnUid: allocation.targetTurnUids[0],
        turnStatus: TurnStatus.QUEUED,
      }),
    ]);
    const ledgerEvent = result.ledgerEnvelope!.event;
    expect(ledgerEvent.case).toBe("ledger");
    if (ledgerEvent.case !== "ledger") throw new Error("missing ledger event");
    const dispatchCreated = ledgerEvent.value.event;
    expect(dispatchCreated.case).toBe("dispatchCreated");
    if (dispatchCreated.case !== "dispatchCreated") {
      throw new Error("missing DispatchCreated");
    }
    expect(dispatchCreated.value.inputTurn).toMatchObject({
      participantUid: foundation.participantUid,
      status: TurnStatus.COMPLETED,
      parts: created.response.workItem!.promptParts,
    });
    expect(result.ledgerEnvelope!.participantUid).toBe(
      foundation.participantUid,
    );
    const boardEvent = result.boardEnvelope!.event;
    expect(boardEvent.case).toBe("board");
    if (boardEvent.case !== "board") throw new Error("missing Board event");
    expect(boardEvent.value.event.case).toBe("workAttemptUpdated");
    if (boardEvent.value.event.case !== "workAttemptUpdated") {
      throw new Error("missing WorkAttemptUpdated");
    }
    expect(boardEvent.value.event.value.actor).toMatchObject({
      principalUid: actor.principalUid,
      participantUid: actor.participantUid,
    });
    expect(result.boardEnvelope!.participantUid).toBe(actor.participantUid);
    expect(repository.findWorkItem(workItemUid)).toMatchObject({
      state: WorkItemState.RUNNING,
      revisionCount: 2n,
      lastAttemptUid: workAttemptUid,
    });
    expect(repository.streamBoundary(foundation.spaceUid).lastSequence)
      .toBe(conversationBefore + 1n);
    expect(repository.boardStreamBoundary(foundation.spaceUid).lastSequence)
      .toBe(boardBefore + 1n);
    const beforeBindingSnapshot = repository.listWorkSnapshotPage({
      spaceUid: foundation.spaceUid,
      limit: 10,
      snapshotSequence: boardBefore,
    });
    const afterBindingSnapshot = repository.listWorkSnapshotPage({
      spaceUid: foundation.spaceUid,
      limit: 10,
      snapshotSequence: boardBefore + 1n,
    });
    const beforeAttemptRow = beforeBindingSnapshot.rows.find((row) =>
      row.row.case === "workAttempt" &&
      row.row.value.workAttemptUid === workAttemptUid
    );
    const afterAttemptRow = afterBindingSnapshot.rows.find((row) =>
      row.row.case === "workAttempt" &&
      row.row.value.workAttemptUid === workAttemptUid
    );
    expect(beforeAttemptRow?.row.case).toBe("workAttempt");
    expect(afterAttemptRow?.row.case).toBe("workAttempt");
    if (
      beforeAttemptRow?.row.case !== "workAttempt" ||
      afterAttemptRow?.row.case !== "workAttempt"
    ) {
      throw new Error("WorkAttempt snapshot rows are missing");
    }
    expect(beforeAttemptRow.row.value.state).toBe(WorkAttemptState.PENDING);
    expect(afterAttemptRow.row.value.state).toBe(
      WorkAttemptState.DISPATCHED,
    );
    expect(authorityCalls).toEqual([
      `work/${workAttemptUid}/dispatch`,
    ]);
    expect(conversationCommits).toHaveLength(1);
    expect(boardCommits).toHaveLength(1);

    const competitor = new DurableSpaceLedgerRepository(
      path,
      () => new Date(FIXED_DATE.getTime() + 5_000),
      { workDispatchAuthorityPolicy: authorityPolicy },
    );
    const competingReplay =
      competitor.bindPendingWorkAttemptDispatchIdempotent(
        workAttemptUid,
        {
          dispatchUid: transportTestUid("dsp", 774),
          inputTurnUid: transportTestUid("trn", 775),
          targetTurnUids: [transportTestUid("trn", 776)],
        },
        actor,
      );
    expect(competingReplay.replayed).toBe(true);
    expect(competingReplay.response).toEqual(result.response);
    competitor.close();

    const replay = repository.bindPendingWorkAttemptDispatchIdempotent(
      workAttemptUid,
      {
        dispatchUid: transportTestUid("dsp", 777),
        inputTurnUid: transportTestUid("trn", 778),
        targetTurnUids: [transportTestUid("trn", 779)],
      },
      actor,
    );
    expect(replay.replayed).toBe(true);
    expect(replay.response).toEqual(result.response);
    expect(replay.workAttempt).toEqual(result.workAttempt);
    expect(authorityCalls).toHaveLength(1);
    expect(conversationCommits).toHaveLength(1);
    expect(boardCommits).toHaveLength(1);
    expect(repository.streamBoundary(foundation.spaceUid).lastSequence)
      .toBe(conversationBefore + 1n);
    expect(repository.boardStreamBoundary(foundation.spaceUid).lastSequence)
      .toBe(boardBefore + 1n);
    const progressingTurn = clone(
      TurnSchema,
      repository.findTurnView(allocation.targetTurnUids[0]!)!.turn!,
    );
    progressingTurn.status = TurnStatus.RUNNING;
    progressingTurn.startedAt = clone(
      TimestampSchema,
      dispatch.createdAt!,
    );
    repository.append(foundation.spaceUid, {
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "turnStarted",
          value: create(TurnStartedSchema, {
            turn: progressingTurn,
          }),
        },
      }),
      participantUid: foundation.targetParticipantUid,
      emittedAt: FIXED_DATE,
    });
    const progressedReplay =
      repository.bindPendingWorkAttemptDispatchIdempotent(
        workAttemptUid,
        allocation,
        actor,
      );
    expect(progressedReplay.replayed).toBe(true);
    expect(progressedReplay.response).toEqual(result.response);
    expect(
      repository.findDispatch(allocation.dispatchUid)?.targets[0]?.turnStatus,
    ).toBe(TurnStatus.RUNNING);
    repository.close();

    repository = open(path);
    try {
      expect(repository.findWorkAttempt(workAttemptUid)).toEqual(
        result.workAttempt,
      );
      const restartedReplay =
        repository.bindPendingWorkAttemptDispatchIdempotent(
          workAttemptUid,
          allocation,
          actor,
        );
      expect(restartedReplay.replayed).toBe(true);
      expect(restartedReplay.response).toEqual(result.response);
      const snapshot = repository.listWorkSnapshotPage({
        spaceUid: foundation.spaceUid,
        limit: 10,
      });
      expect(
        snapshot.rows.find((row) =>
          row.row.case === "workAttempt" &&
          row.row.value.workAttemptUid === workAttemptUid
        )?.row.value,
      ).toEqual(result.workAttempt);
    } finally {
      repository.close();
    }
    const tampered = new Database(path, { strict: true });
    tampered.exec("DROP TRIGGER work_dispatch_bindings_update");
    tampered.query(
      `UPDATE work_dispatch_bindings
       SET authority_policy_revision_sha256 = ? WHERE work_attempt_uid = ?`,
    ).run(new Uint8Array(32).fill(0xff), workAttemptUid);
    tampered.exec(`
      CREATE TRIGGER work_dispatch_bindings_update
      BEFORE UPDATE ON work_dispatch_bindings BEGIN
        SELECT RAISE(ABORT, 'Work Dispatch binding is immutable');
      END;
    `);
    tampered.close(false);
    expect(() => open(path)).toThrow(
      "Work Dispatch binding digest or request is invalid",
    );
  });

test("publishes a Work Dispatch binding Board fact before reentrant terminal facts", () => {
    const scenario = createPendingManualWorkScenario(databasePath(), 805);
    const publicationOrder: string[] = [];
    let cancelled = false;
    scenario.repository.observeBoardCommits((commit) => {
      publicationOrder.push(
        commit.firstSequence === commit.lastSequence
          ? "board-binding"
          : "board-terminal",
      );
    });
    scenario.repository.observeCommits(() => {
      publicationOrder.push(cancelled ? "conversation-terminal" : "conversation-binding");
      if (cancelled) return;
      cancelled = true;
      scenario.repository.cancelUnleasedQueuedAgentTurn(
        scenario.allocation.targetTurnUids[0]!,
        scenario.actor.participantUid,
        "turn_cancelled",
        new Date(FIXED_DATE.getTime() + 1_000),
      );
    });

    const result =
      scenario.repository.bindPendingWorkAttemptDispatchIdempotent(
        scenario.workAttemptUid,
        scenario.allocation,
        scenario.actor,
      );

    expect(result.replayed).toBe(false);
    expect(publicationOrder).toEqual([
      "board-binding",
      "conversation-binding",
      "board-terminal",
      "conversation-terminal",
    ]);
    expect(
      scenario.repository.findWorkAttempt(scenario.workAttemptUid)?.state,
    ).toBe(WorkAttemptState.FAILED);
    expect(scenario.repository.findWorkItem(scenario.workItemUid)?.state)
      .toBe(WorkItemState.ACTIVE);
    scenario.repository.close();
  });

test("publishes a Work Dispatch binding Board fact before a listener closes storage", () => {
    const path = databasePath();
    const scenario = createPendingManualWorkScenario(path, 825);
    const publicationOrder: string[] = [];
    scenario.repository.observeBoardCommits(() => {
      publicationOrder.push("board-binding");
    });
    scenario.repository.observeCommits(() => {
      publicationOrder.push("conversation-binding");
      scenario.repository.close();
    });

    expect(() =>
      scenario.repository.bindPendingWorkAttemptDispatchIdempotent(
        scenario.workAttemptUid,
        scenario.allocation,
        scenario.actor,
      )
    ).not.toThrow();
    expect(publicationOrder).toEqual([
      "board-binding",
      "conversation-binding",
    ]);

    const restarted = open(path);
    try {
      expect(restarted.findWorkAttempt(scenario.workAttemptUid)?.state)
        .toBe(WorkAttemptState.DISPATCHED);
    } finally {
      restarted.close();
    }
  });
});
