import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
  fromBinary,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  AskRaisedEventSchema,
  AskSchema,
  AskState,
  DispatchStatus,
  DispatchStatusChangedSchema,
  DispatchTargetSchema,
  SpaceLedgerEventSchema,
  TurnCompletedSchema,
  TurnSchema,
  TurnStartedSchema,
  TurnStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  CommandResultSchema,
  CommandSpecSchema,
  WorkAttemptState,
  WorkItemState,
  WorkSkipReason,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  StartWorkItemRequestSchema,
  ReportWorkEffectResultRequestSchema,
  WorkEffectInvocationSchema,
  WorkEffectPhase,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  ConsumeExecutionLeaseRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  workEffectOperationInputSha256,
} from "./work-effect-kernel.ts";
import {
  FIXED_DATE,
  completeBoundManualWorkDispatch,
  createBoundManualWorkScenario,
  createTypedWorkFoundation,
  databasePath,
  ledger,
  manualWorkRequest,
  open,
  pendingBudgetWorkAsk,
  timestamp,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("atomically completes a leased Work precheck as typed skip without a Dispatch", () => {
    const repository = new DurableSpaceLedgerRepository(
      databasePath(),
      () => FIXED_DATE,
    );
    const foundation = createTypedWorkFoundation(repository, 834);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    const request = manualWorkRequest(
      foundation,
      transportTestUid("idem", 835),
    );
    request.workItem!.precheck = create(CommandSpecSchema, {
      command: "exit 1",
      workingDirectoryPath: "/tmp",
      timeoutMs: 1_000n,
    });
    const workItem = repository.createWorkItemFoundationIdempotent(
      request,
      transportTestUid("wrk", 836),
      actor,
      actor,
      FIXED_DATE,
    ).response.workItem!;
    const workAttemptUid = transportTestUid("run", 837);
    repository.beginInitialWorkAttemptFoundationIdempotent(
      create(StartWorkItemRequestSchema, {
        workItemUid: workItem.workItemUid,
        idempotencyKey: transportTestUid("idem", 838),
        expectedRevisionCount: workItem.revisionCount,
      }),
      workAttemptUid,
      actor,
      FIXED_DATE,
    );
    const invocation = create(WorkEffectInvocationSchema, {
      phase: WorkEffectPhase.PRECHECK,
      command: workItem.precheck,
    });
    const operationInputSha256 = workEffectOperationInputSha256(
      invocation,
      repository.workStorageLimits(),
    );
    const executionLeaseUid = transportTestUid("exl", 839);
    const lease = create(ExecutionLeaseSchema, {
      executionLeaseUid,
      workerRef: "fixture-worker",
      principalUid: actor.principalUid,
      participantUid: actor.participantUid,
      workItemUid: workItem.workItemUid,
      workAttemptUid,
      purpose: ExecutionLeasePurpose.WORK_PRECHECK,
      operationInputSha256,
      nonce: new Uint8Array(32).fill(0x41),
      hostSignature: new Uint8Array([1]),
      issuedAt: create(TimestampSchema, {
        seconds: BigInt(Math.floor(FIXED_DATE.getTime() / 1_000)),
      }),
      expiresAt: create(TimestampSchema, {
        seconds: BigInt(Math.floor(FIXED_DATE.getTime() / 1_000) + 10),
      }),
    });
    const frame = repository.issueWorkEffectExecutionLease(lease, invocation);
    expect(fromBinary(ExecutionLeaseSchema, frame)).toEqual(lease);
    expect(repository.findWorkAttempt(workAttemptUid)?.state)
      .toBe(WorkAttemptState.PRECHECKING);
    const consumed = repository.consumeWorkEffectExecutionLease(
      create(ConsumeExecutionLeaseRequestSchema, {
        executionLeaseUid,
        workerRef: lease.workerRef,
        nonce: lease.nonce,
        hostSignature: lease.hostSignature,
      }),
    );
    expect(consumed.state).toBe(ExecutionLeaseState.CONSUMED);
    const response = repository.reportWorkEffectResult(
      create(ReportWorkEffectResultRequestSchema, {
        executionLeaseUid,
        workAttemptUid,
        phase: WorkEffectPhase.PRECHECK,
        result: create(CommandResultSchema, {
          exitCode: 1,
          stderrTail: new TextEncoder().encode("not eligible\n"),
          durationMs: 4n,
        }),
        idempotencyKey: `complete:${executionLeaseUid}`,
      }),
    );
    expect(response.attempt).toMatchObject({
      state: WorkAttemptState.SKIPPED,
      skipReason: WorkSkipReason.PRECHECK_NONZERO,
    });
    expect(response.attempt!.dispatchUid).toBeUndefined();
    expect(repository.findWorkItem(workItem.workItemUid)?.state)
      .toBe(WorkItemState.ACTIVE);
    expect(repository.findWorkEffectLease(executionLeaseUid)?.state)
      .toBe(ExecutionLeaseState.COMPLETED);
    repository.close();
  });

test("holds Work Dispatch completion in VERIFYING and durably rejects nonzero verification", () => {
    let trustedNow = FIXED_DATE;
    const path = databasePath();
    const scenario = createBoundManualWorkScenario(
      path,
      840,
      () => trustedNow,
      true,
    );
    const targetTurnUid = scenario.allocation.targetTurnUids[0]!;
    const terminalDate = new Date(FIXED_DATE.getTime() + 1_000);
    const terminalAt = create(TimestampSchema, {
      seconds: BigInt(Math.floor(terminalDate.getTime() / 1_000)),
    });
    const running = clone(
      TurnSchema,
      scenario.repository.findTurnView(targetTurnUid)!.turn!,
    );
    running.status = TurnStatus.RUNNING;
    running.startedAt = clone(TimestampSchema, terminalAt);
    scenario.repository.append(scenario.values.spaceUid, {
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "turnStarted",
          value: create(TurnStartedSchema, { turn: running }),
        },
      }),
      participantUid: scenario.values.targetParticipantUid,
      emittedAt: terminalDate,
    });
    trustedNow = terminalDate;
    scenario.repository.append(scenario.values.spaceUid, {
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "turnCompleted",
          value: create(TurnCompletedSchema, {
            turnUid: targetTurnUid,
            completedAt: terminalAt,
            dispatchStatusChanged: create(DispatchStatusChangedSchema, {
              dispatchUid: scenario.allocation.dispatchUid,
              status: DispatchStatus.COMPLETED,
              targets: [create(DispatchTargetSchema, {
                participantUid: scenario.values.targetParticipantUid,
                turnUid: targetTurnUid,
                turnStatus: TurnStatus.COMPLETED,
              })],
              completedAt: terminalAt,
            }),
          }),
        },
      }),
      participantUid: scenario.values.targetParticipantUid,
      emittedAt: terminalDate,
    });
    expect(scenario.repository.findWorkAttempt(scenario.workAttemptUid)?.state)
      .toBe(WorkAttemptState.VERIFYING);
    expect(scenario.repository.findWorkItem(scenario.workItemUid)?.state)
      .toBe(WorkItemState.RUNNING);

    const item = scenario.repository.findWorkItem(scenario.workItemUid)!;
    const attempt = scenario.repository.findWorkAttempt(scenario.workAttemptUid)!;
    const invocation = create(WorkEffectInvocationSchema, {
      phase: WorkEffectPhase.VERIFICATION,
      verificationCommandIndex: 0,
      command: item.verification!.commands[0],
    });
    const executionLeaseUid = transportTestUid("exl", 850);
    const operationInputSha256 = workEffectOperationInputSha256(
      invocation,
      scenario.repository.workStorageLimits(),
    );
    const lease = create(ExecutionLeaseSchema, {
      executionLeaseUid,
      workerRef: "fixture-worker",
      principalUid: item.executionPrincipalUid,
      participantUid: item.executionParticipantUid,
      workItemUid: item.workItemUid,
      workAttemptUid: attempt.workAttemptUid,
      purpose: ExecutionLeasePurpose.WORK_VERIFICATION,
      operationInputSha256,
      nonce: new Uint8Array(32).fill(0x52),
      hostSignature: new Uint8Array([1]),
      issuedAt: terminalAt,
      expiresAt: create(TimestampSchema, { seconds: terminalAt.seconds + 10n }),
    });
    scenario.repository.issueWorkEffectExecutionLease(lease, invocation);
    scenario.repository.consumeWorkEffectExecutionLease(
      create(ConsumeExecutionLeaseRequestSchema, {
        executionLeaseUid,
        workerRef: lease.workerRef,
        nonce: lease.nonce,
        hostSignature: lease.hostSignature,
      }),
    );
    trustedNow = new Date(terminalDate.getTime() + 1_000);
    const rejected = scenario.repository.reportWorkEffectResult(
      create(ReportWorkEffectResultRequestSchema, {
        executionLeaseUid,
        workAttemptUid: attempt.workAttemptUid,
        phase: WorkEffectPhase.VERIFICATION,
        result: create(CommandResultSchema, {
          exitCode: 2,
          stdoutTail: new TextEncoder().encode("verification failed\n"),
          durationMs: 7n,
        }),
        idempotencyKey: `complete:${executionLeaseUid}`,
      }),
    ).attempt!;
    expect(rejected.state).toBe(WorkAttemptState.FAILED);
    expect(rejected.verificationResult).toMatchObject({ passed: false });
    expect(rejected.terminalError).toMatchObject({
      code: ErrorCode.FAILED_PRECONDITION,
      retryable: false,
    });
    expect(scenario.repository.findWorkItem(item.workItemUid)?.state)
      .toBe(WorkItemState.ACTIVE);
    scenario.repository.close();
    const reopened = new DurableSpaceLedgerRepository(path, () => trustedNow, {
      workDispatchAuthorityPolicy: scenario.authorityPolicy,
    });
    expect(reopened.findWorkAttempt(attempt.workAttemptUid)?.state)
      .toBe(WorkAttemptState.FAILED);
    expect(reopened.findWorkItem(item.workItemUid)?.state)
      .toBe(WorkItemState.ACTIVE);
    reopened.close();
  });

test("durably accepts Work only after its leased verification exits zero", () => {
    let trustedNow = FIXED_DATE;
    const path = databasePath();
    const scenario = createBoundManualWorkScenario(
      path,
      852,
      () => trustedNow,
      true,
    );
    trustedNow = new Date(FIXED_DATE.getTime() + 1_000);
    completeBoundManualWorkDispatch(scenario, trustedNow);
    const item = scenario.repository.findWorkItem(scenario.workItemUid)!;
    const attempt = scenario.repository.findWorkAttempt(scenario.workAttemptUid)!;
    expect(attempt.state).toBe(WorkAttemptState.VERIFYING);
    const invocation = create(WorkEffectInvocationSchema, {
      phase: WorkEffectPhase.VERIFICATION,
      verificationCommandIndex: 0,
      command: item.verification!.commands[0],
    });
    const executionLeaseUid = transportTestUid("exl", 862);
    const operationInputSha256 = workEffectOperationInputSha256(
      invocation,
      scenario.repository.workStorageLimits(),
    );
    const issuedAt = create(TimestampSchema, {
      seconds: BigInt(Math.floor(trustedNow.getTime() / 1_000)),
    });
    const lease = create(ExecutionLeaseSchema, {
      executionLeaseUid,
      workerRef: "fixture-worker",
      principalUid: item.executionPrincipalUid,
      participantUid: item.executionParticipantUid,
      workItemUid: item.workItemUid,
      workAttemptUid: attempt.workAttemptUid,
      purpose: ExecutionLeasePurpose.WORK_VERIFICATION,
      operationInputSha256,
      nonce: new Uint8Array(32).fill(0x63),
      hostSignature: new Uint8Array([1]),
      issuedAt,
      expiresAt: create(TimestampSchema, { seconds: issuedAt.seconds + 10n }),
    });
    scenario.repository.issueWorkEffectExecutionLease(lease, invocation);
    scenario.repository.consumeWorkEffectExecutionLease(
      create(ConsumeExecutionLeaseRequestSchema, {
        executionLeaseUid,
        workerRef: lease.workerRef,
        nonce: lease.nonce,
        hostSignature: lease.hostSignature,
      }),
    );
    trustedNow = new Date(trustedNow.getTime() + 1_000);
    const accepted = scenario.repository.reportWorkEffectResult(
      create(ReportWorkEffectResultRequestSchema, {
        executionLeaseUid,
        workAttemptUid: attempt.workAttemptUid,
        phase: WorkEffectPhase.VERIFICATION,
        result: create(CommandResultSchema, {
          exitCode: 0,
          stdoutTail: new TextEncoder().encode("verified\n"),
          durationMs: 5n,
        }),
        idempotencyKey: `complete:${executionLeaseUid}`,
      }),
    ).attempt!;
    expect(accepted.state).toBe(WorkAttemptState.SUCCEEDED);
    expect(accepted.verificationResult).toMatchObject({ passed: true });
    expect(scenario.repository.findWorkItem(item.workItemUid)?.state)
      .toBe(WorkItemState.COMPLETED);
    scenario.repository.close();
    const reopened = new DurableSpaceLedgerRepository(path, () => trustedNow, {
      workDispatchAuthorityPolicy: scenario.authorityPolicy,
    });
    expect(reopened.findWorkAttempt(attempt.workAttemptUid)?.verificationResult)
      .toMatchObject({ passed: true });
    expect(reopened.findWorkItem(item.workItemUid)?.state)
      .toBe(WorkItemState.COMPLETED);
    reopened.close();
  });

test("atomically succeeds a linked Work Dispatch and completes its owner", () => {
    const path = databasePath();
    let trustedNow = FIXED_DATE;
    const scenario = createBoundManualWorkScenario(
      path,
      840,
      () => trustedNow,
    );
    let { repository } = scenario;
    const terminalDate = new Date(FIXED_DATE.getTime() + 1_000);
    const terminalAt = create(TimestampSchema, {
      seconds: BigInt(Math.floor(terminalDate.getTime() / 1_000)),
    });
    const targetTurnUid = scenario.allocation.targetTurnUids[0]!;
    const running = clone(
      TurnSchema,
      repository.findTurnView(targetTurnUid)!.turn!,
    );
    running.status = TurnStatus.RUNNING;
    running.startedAt = clone(TimestampSchema, terminalAt);
    repository.append(scenario.values.spaceUid, {
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "turnStarted",
          value: create(TurnStartedSchema, { turn: running }),
        },
      }),
      participantUid: scenario.values.targetParticipantUid,
      emittedAt: terminalDate,
    });
    trustedNow = new Date(terminalDate.getTime() + 1_000);
    expect(
      repository.beginBoundWorkDispatchCancellationIntent(
        scenario.allocation.dispatchUid,
        scenario.actor.participantUid,
        scenario.allocation.targetTurnUids,
      ),
    ).toBe(true);
    const conversationBefore = repository.streamBoundary(
      scenario.values.spaceUid,
    ).lastSequence;
    const boardBefore = repository.boardStreamBoundary(
      scenario.values.spaceUid,
    ).lastSequence;
    const conversationCommits: unknown[] = [];
    const boardCommits: unknown[] = [];
    repository.observeCommits((commit) => conversationCommits.push(commit));
    repository.observeBoardCommits((commit) => boardCommits.push(commit));
    repository.observeCommits(() => {
      throw new Error("terminal conversation listener failure");
    });
    repository.observeBoardCommits(() => {
      throw new Error("terminal Board listener failure");
    });
    repository.append(scenario.values.spaceUid, {
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "turnCompleted",
          value: create(TurnCompletedSchema, {
            turnUid: targetTurnUid,
            completedAt: terminalAt,
            dispatchStatusChanged: create(DispatchStatusChangedSchema, {
              dispatchUid: scenario.allocation.dispatchUid,
              status: DispatchStatus.COMPLETED,
              targets: [
                create(DispatchTargetSchema, {
                  participantUid: scenario.values.targetParticipantUid,
                  turnUid: targetTurnUid,
                  turnStatus: TurnStatus.COMPLETED,
                }),
              ],
              completedAt: terminalAt,
            }),
          }),
        },
      }),
      participantUid: scenario.values.targetParticipantUid,
      emittedAt: terminalDate,
    });
    expect(repository.findWorkAttempt(scenario.workAttemptUid)).toMatchObject({
      state: WorkAttemptState.SUCCEEDED,
      dispatchUid: scenario.allocation.dispatchUid,
      terminalAt,
    });
    expect(repository.findWorkItem(scenario.workItemUid)).toMatchObject({
      state: WorkItemState.COMPLETED,
      revisionCount: 3n,
      lastAttemptUid: scenario.workAttemptUid,
      terminalAt,
    });
    expect(repository.streamBoundary(scenario.values.spaceUid).lastSequence)
      .toBe(conversationBefore + 1n);
    expect(repository.boardStreamBoundary(scenario.values.spaceUid).lastSequence)
      .toBe(boardBefore + 2n);
    expect(() =>
      repository.listWorkSnapshotPage({
        spaceUid: scenario.values.spaceUid,
        limit: 10,
        snapshotSequence: boardBefore + 1n,
      })
    ).toThrow("atomic attempt/owner transition");
    expect(conversationCommits).toHaveLength(1);
    expect(boardCommits).toHaveLength(1);
    repository.close();

    repository = open(path);
    try {
      expect(repository.findWorkAttempt(scenario.workAttemptUid)?.state)
        .toBe(WorkAttemptState.SUCCEEDED);
      expect(repository.findWorkItem(scenario.workItemUid)?.state)
        .toBe(WorkItemState.COMPLETED);
      expect(
        repository.bindPendingWorkAttemptDispatchIdempotent(
          scenario.workAttemptUid,
          scenario.allocation,
          scenario.actor,
        ).workAttempt.state,
      ).toBe(WorkAttemptState.SUCCEEDED);
    } finally {
      repository.close();
    }

    const tampered = new Database(path, { strict: true });
    tampered.exec("DROP TRIGGER work_dispatch_terminal_bindings_update");
    tampered.query(
      `UPDATE work_dispatch_terminal_bindings SET outcome = ?
       WHERE work_attempt_uid = ?`,
    ).run(WorkAttemptState.FAILED, scenario.workAttemptUid);
    tampered.exec(`
      CREATE TRIGGER work_dispatch_terminal_bindings_update
      BEFORE UPDATE ON work_dispatch_terminal_bindings BEGIN
        SELECT RAISE(ABORT, 'Work Dispatch terminal binding is immutable');
      END;
    `);
    tampered.close(false);
    expect(() => open(path)).toThrow(
      "Work Dispatch terminal cross-ledger evidence is invalid",
    );
  });

test("atomically blocks a linked Work Dispatch and preserves its owner across restart", () => {
    const path = databasePath();
    const scenario = createBoundManualWorkScenario(path, 865);
    const askUid = transportTestUid("ask", 882);
    const dispatch = scenario.repository.findDispatch(
      scenario.allocation.dispatchUid,
    )!;
    const boardBefore = scenario.repository.boardStreamBoundary(
      scenario.values.spaceUid,
    ).lastSequence;
    const conversationBefore = scenario.repository.streamBoundary(
      scenario.values.spaceUid,
    ).lastSequence;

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
            createdAtSeconds: 20n,
          }),
        }),
      }),
    });
    const blockedEnvelope = scenario.repository.append(
      scenario.values.spaceUid,
      {
        event: ledger({
          case: "dispatchStatusChanged",
          value: create(DispatchStatusChangedSchema, {
            dispatchUid: dispatch.dispatchUid,
            status: DispatchStatus.BLOCKED,
            targets: dispatch.targets,
            askUid,
          }),
        }),
      },
    );

    expect(blockedEnvelope.seq).toBe(conversationBefore + 2n);
    expect(
      scenario.repository.boardStreamBoundary(
        scenario.values.spaceUid,
      ).lastSequence,
    ).toBe(boardBefore + 2n);
    expect(scenario.repository.findWorkAttempt(scenario.workAttemptUid))
      .toMatchObject({
        state: WorkAttemptState.BLOCKED,
        dispatchUid: dispatch.dispatchUid,
      });
    expect(scenario.repository.findWorkItem(scenario.workItemUid))
      .toMatchObject({
        state: WorkItemState.BLOCKED,
        revisionCount: 3n,
        lastAttemptUid: scenario.workAttemptUid,
      });
    scenario.repository.close();

    const reopened = new DurableSpaceLedgerRepository(path, () => FIXED_DATE, {
      workDispatchAuthorityPolicy: scenario.authorityPolicy,
    });
    try {
      expect(reopened.findDispatch(dispatch.dispatchUid)).toMatchObject({
        status: DispatchStatus.BLOCKED,
        askUid,
      });
      expect(reopened.findWorkAttempt(scenario.workAttemptUid)?.state)
        .toBe(WorkAttemptState.BLOCKED);
      expect(reopened.findWorkItem(scenario.workItemUid)?.state)
        .toBe(WorkItemState.BLOCKED);
    } finally {
      reopened.close();
    }
    const tampered = new Database(path, { strict: true });
    tampered.exec(`
      DROP TRIGGER work_dispatch_state_transitions_delete;
      DELETE FROM work_dispatch_state_transitions;
      CREATE TRIGGER work_dispatch_state_transitions_delete
      BEFORE DELETE ON work_dispatch_state_transitions BEGIN
        SELECT RAISE(ABORT, 'Work Dispatch state transition is append-only');
      END;
    `);
    tampered.close(false);
    expect(() =>
      new DurableSpaceLedgerRepository(path, () => FIXED_DATE, {
        workDispatchAuthorityPolicy: scenario.authorityPolicy,
      })
    ).toThrow("state transition coverage is incomplete");
  });

test("rejects a Work Dispatch block that has no resumable Budget Ask", () => {
    const scenario = createBoundManualWorkScenario(databasePath(), 866);
    const askUid = transportTestUid("ask", 883);
    const dispatch = scenario.repository.findDispatch(
      scenario.allocation.dispatchUid,
    )!;
    scenario.repository.append(scenario.values.spaceUid, {
      event: ledger({
        case: "askRaised",
        value: create(AskRaisedEventSchema, {
          ask: create(AskSchema, {
            askUid,
            spaceUid: scenario.values.spaceUid,
            askingParticipantUid: scenario.values.targetParticipantUid,
            threadUid: scenario.values.threadUid,
            dispatchUid: dispatch.dispatchUid,
            state: AskState.PENDING,
            prompt: "Can this work continue?",
            allowsFreeText: true,
            raisedSeq: 0n,
            createdAt: timestamp(20n),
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
    ).toThrow("resumable pending Budget Ask");
    expect(
      scenario.repository.streamBoundary(scenario.values.spaceUid)
        .lastSequence,
    ).toBe(conversationBefore);
    expect(
      scenario.repository.boardStreamBoundary(scenario.values.spaceUid)
        .lastSequence,
    ).toBe(boardBefore);
    expect(scenario.repository.findDispatch(dispatch.dispatchUid)?.status)
      .toBe(DispatchStatus.RUNNING);
    expect(scenario.repository.findWorkAttempt(scenario.workAttemptUid)?.state)
      .toBe(WorkAttemptState.DISPATCHED);
    scenario.repository.close();
  });
});
