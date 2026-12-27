import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import {
  CreateDispatchResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_service_pb.ts";
import {
  WorkAttemptState,
  WorkCancelReason,
  WorkItemState,
  WorkMode,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  CancelWorkItemRequestSchema,
  PauseWorkItemRequestSchema,
  ResumeWorkItemRequestSchema,
  StartWorkItemRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  canonicalCreateDispatchRequestBytes,
  createWorkDispatchRequest,
  WORK_DISPATCH_METHOD,
} from "./work-dispatch-identity.ts";
import {
  FIXED_DATE,
  createTypedWorkFoundation,
  databasePath,
  manualWorkRequest,
  open,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("refuses to adopt a squatted ordinary Dispatch idempotency key", () => {
    const path = databasePath();
    const policy = {
      revisionSha256: new Uint8Array(32).fill(0x49),
      authorize() {
        return {
          authorityBindingSha256: new Uint8Array(32).fill(0xa9),
        };
      },
    };
    let repository = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      { workDispatchAuthorityPolicy: policy },
    );
    const foundation = createTypedWorkFoundation(repository, 840);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    const created = repository.createWorkItemFoundationIdempotent(
      manualWorkRequest(foundation, transportTestUid("idem", 847)),
      transportTestUid("wrk", 848),
      actor,
      actor,
      FIXED_DATE,
    );
    const workAttemptUid = transportTestUid("run", 849);
    repository.beginInitialWorkAttemptFoundationIdempotent(
      create(StartWorkItemRequestSchema, {
        workItemUid: created.response.workItem!.workItemUid,
        idempotencyKey: transportTestUid("idem", 850),
        expectedRevisionCount: 1n,
      }),
      workAttemptUid,
      actor,
      FIXED_DATE,
    );
    const runningItem = repository.findWorkItem(
      created.response.workItem!.workItemUid,
    )!;
    const request = createWorkDispatchRequest(runningItem, workAttemptUid);
    const conversationBefore = repository.streamBoundary(
      foundation.spaceUid,
    );
    const boardBefore = repository.boardStreamBoundary(
      foundation.spaceUid,
    );
    repository.close();

    const database = new Database(path, { strict: true });
    database.query(
      `INSERT INTO idempotency_results(
         principal_uid, method, idempotency_key, request, result_type, result
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      runningItem.executionPrincipalUid,
      WORK_DISPATCH_METHOD,
      request.idempotencyKey,
      canonicalCreateDispatchRequestBytes(request),
      CreateDispatchResponseSchema.typeName,
      new Uint8Array([0]),
    );
    database.close(false);

    repository = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      { workDispatchAuthorityPolicy: policy },
    );
    try {
      expect(() =>
        repository.bindPendingWorkAttemptDispatchIdempotent(
          workAttemptUid,
          {
            dispatchUid: transportTestUid("dsp", 851),
            inputTurnUid: transportTestUid("trn", 852),
            targetTurnUids: [transportTestUid("trn", 853)],
          },
          actor,
        )
      ).toThrow("not owned by this WorkAttempt");
      expect(repository.findWorkAttempt(workAttemptUid)?.state)
        .toBe(WorkAttemptState.PENDING);
      expect(repository.findDispatch(transportTestUid("dsp", 851)))
        .toBeUndefined();
      expect(repository.streamBoundary(foundation.spaceUid)).toEqual(
        conversationBefore,
      );
      expect(repository.boardStreamBoundary(foundation.spaceUid)).toEqual(
        boardBefore,
      );
    } finally {
      repository.close();
    }
  });

test("rejects unfrozen Work authority before durable mutation", () => {
    const repository = open();
    try {
      const foundation = createTypedWorkFoundation(repository, 740);
      const actor = {
        principalUid: foundation.principalUid,
        participantUid: foundation.participantUid,
      };
      const request = manualWorkRequest(
        foundation,
        transportTestUid("idem", 741),
      );
      request.workItem!.mode = WorkMode.AUTONOMOUS;
      request.workItem!.autonomySessionUid = transportTestUid("aut", 742);
      expect(() =>
        repository.createWorkItemFoundationIdempotent(
          request,
          transportTestUid("wrk", 743),
          actor,
          actor,
          FIXED_DATE,
        )
      ).toThrow("AutonomySession is inactive or outside its scope");
      expect(repository.boardStreamBoundary(foundation.spaceUid)).toEqual({
        lastSequence: 0n,
        retentionFloorSequence: 0n,
      });
      expect(
        repository.findWorkItem(transportTestUid("wrk", 743)),
      ).toBeUndefined();
    } finally {
      repository.close();
    }
  });

test("pauses and resumes manual Work with exact replay across restart", () => {
    const path = databasePath();
    let repository = open(path);
    const foundation = createTypedWorkFoundation(repository, 780);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    const created = repository.createWorkItemFoundationIdempotent(
      manualWorkRequest(foundation, transportTestUid("idem", 781)),
      transportTestUid("wrk", 782),
      actor,
      actor,
      FIXED_DATE,
    );
    const pauseRequest = create(PauseWorkItemRequestSchema, {
      workItemUid: created.response.workItem!.workItemUid,
      idempotencyKey: transportTestUid("idem", 783),
      expectedRevisionCount: 1n,
    });
    const paused = repository.pauseWorkItemFoundationIdempotent(
      pauseRequest,
      actor,
      new Date(FIXED_DATE.getTime() + 1_000),
    );
    expect(paused.response.workItem?.state).toBe(WorkItemState.PAUSED);
    expect(paused.response.workItem?.revisionCount).toBe(2n);
    expect(
      repository.pauseWorkItemFoundationIdempotent(
        pauseRequest,
        actor,
        FIXED_DATE,
      ),
    ).toEqual({
      response: paused.response,
      replayed: true,
      boardEnvelopes: [],
    });
    const conflict = clone(PauseWorkItemRequestSchema, pauseRequest);
    conflict.expectedRevisionCount = 2n;
    expect(() =>
      repository.pauseWorkItemFoundationIdempotent(conflict, actor, FIXED_DATE)
    ).toThrow("idempotency key conflicts");
    expect(() =>
      repository.pauseWorkItemFoundationIdempotent(
        create(PauseWorkItemRequestSchema, {
          workItemUid: pauseRequest.workItemUid,
          idempotencyKey: transportTestUid("idem", 785),
          expectedRevisionCount: 1n,
        }),
        actor,
        FIXED_DATE,
      )
    ).toThrow("transition conflicts");
    expect(repository.boardStreamBoundary(foundation.spaceUid).lastSequence)
      .toBe(2n);
    repository.close();

    repository = open(path);
    try {
      const resumed = repository.resumeWorkItemFoundationIdempotent(
        create(ResumeWorkItemRequestSchema, {
          workItemUid: pauseRequest.workItemUid,
          idempotencyKey: transportTestUid("idem", 784),
          expectedRevisionCount: 2n,
        }),
        actor,
        new Date(FIXED_DATE.getTime() + 2_000),
      );
      expect(resumed.response.workItem?.state).toBe(WorkItemState.ACTIVE);
      expect(resumed.response.workItem?.revisionCount).toBe(3n);
      expect(
        repository.pauseWorkItemFoundationIdempotent(
          pauseRequest,
          actor,
          FIXED_DATE,
        ).response,
      ).toEqual(paused.response);
      expect(
        repository.replayBoardPage(foundation.spaceUid, 1n, 10)
          .map((envelope) =>
            envelope.event.case === "board"
              ? envelope.event.value.event.case
              : envelope.event.case
          ),
      ).toEqual([
        "workItemCreated",
        "workItemUpdated",
        "workItemUpdated",
      ]);
    } finally {
      repository.close();
    }
  });

test("cancels ACTIVE and PAUSED manual Work without an attempt", () => {
    const repository = open();
    try {
      for (const [index, pauseFirst] of [false, true].entries()) {
        const foundation = createTypedWorkFoundation(repository, 800 + index * 20);
        const actor = {
          principalUid: foundation.principalUid,
          participantUid: foundation.participantUid,
        };
        const created = repository.createWorkItemFoundationIdempotent(
          manualWorkRequest(
            foundation,
            transportTestUid("idem", 801 + index * 20),
          ),
          transportTestUid("wrk", 802 + index * 20),
          actor,
          actor,
          FIXED_DATE,
        );
        let revision = 1n;
        if (pauseFirst) {
          repository.pauseWorkItemFoundationIdempotent(
            create(PauseWorkItemRequestSchema, {
              workItemUid: created.response.workItem!.workItemUid,
              idempotencyKey: transportTestUid("idem", 803 + index * 20),
              expectedRevisionCount: revision,
            }),
            actor,
            FIXED_DATE,
          );
          revision += 1n;
        }
        const cancelled = repository.cancelWorkItemFoundationIdempotent(
          create(CancelWorkItemRequestSchema, {
            workItemUid: created.response.workItem!.workItemUid,
            idempotencyKey: transportTestUid("idem", 804 + index * 20),
            expectedRevisionCount: revision,
          }),
          actor,
          new Date(FIXED_DATE.getTime() + 1_000),
        );
        expect(cancelled.workAttempt).toBeUndefined();
        expect(cancelled.response.workItem?.state)
          .toBe(WorkItemState.CANCELLED);
        expect(cancelled.response.workItem?.cancelReason)
          .toBe(WorkCancelReason.USER_REQUESTED);
        expect(cancelled.response.workItem?.terminalAt)
          .toEqual(cancelled.response.workItem?.updatedAt);
        expect(() =>
          repository.resumeWorkItemFoundationIdempotent(
            create(ResumeWorkItemRequestSchema, {
              workItemUid: created.response.workItem!.workItemUid,
              idempotencyKey: transportTestUid("idem", 805 + index * 20),
              expectedRevisionCount: revision + 1n,
            }),
            actor,
            FIXED_DATE,
          )
        ).toThrow("transition conflicts");
        expect(() =>
          repository.updateSpace(
            foundation.spaceUid,
            { archive: true },
            foundation.participantUid,
            FIXED_DATE,
          )
        ).not.toThrow();
      }
    } finally {
      repository.close();
    }
  });
});
