import { create } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  ExecutionLeasePurpose,
  ExecutionLeaseSchema,
  ExecutionLeaseState,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  CommandSpecSchema,
  WorkAttemptState,
  WorkItemState,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  CancelWorkItemRequestSchema,
  StartWorkItemRequestSchema,
  WorkEffectInvocationSchema,
  WorkEffectPhase,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import { ConsumeExecutionLeaseRequestSchema } from
  "../../sdk/ts/src/gen/spaces/v1/worker_lease_service_pb.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import {
  FIXED_DATE,
  createTypedWorkFoundation,
  databasePath,
  manualWorkRequest,
} from "./durable-space-ledger-helpers.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { transportTestUid } from "./transport-test-fixture.ts";
import { workEffectOperationInputSha256 } from "./work-effect-kernel.ts";

function createPrecheckingScenario(
  offset: number,
  leaseState: ExecutionLeaseState.ISSUED | ExecutionLeaseState.CONSUMED,
) {
  const path = databasePath();
  const repository = new DurableSpaceLedgerRepository(path, () => FIXED_DATE);
  const foundation = createTypedWorkFoundation(repository, offset);
  const actor = {
    principalUid: foundation.principalUid,
    participantUid: foundation.participantUid,
  };
  const createRequest = manualWorkRequest(
    foundation,
    transportTestUid("idem", offset + 10),
  );
  createRequest.workItem!.precheck = create(CommandSpecSchema, {
    command: "exit 0",
    workingDirectoryPath: "/tmp",
    timeoutMs: 1_000n,
  });
  const workItem = repository.createWorkItemFoundationIdempotent(
    createRequest,
    transportTestUid("wrk", offset + 11),
    actor,
    actor,
    FIXED_DATE,
  ).response.workItem!;
  const workAttemptUid = transportTestUid("run", offset + 12);
  repository.beginInitialWorkAttemptFoundationIdempotent(
    create(StartWorkItemRequestSchema, {
      workItemUid: workItem.workItemUid,
      idempotencyKey: transportTestUid("idem", offset + 13),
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
  const executionLeaseUid = transportTestUid("exl", offset + 14);
  const issuedAt = create(TimestampSchema, {
    seconds: BigInt(Math.floor(FIXED_DATE.getTime() / 1_000)),
  });
  const lease = create(ExecutionLeaseSchema, {
    executionLeaseUid,
    workerRef: "fixture-worker",
    principalUid: actor.principalUid,
    participantUid: actor.participantUid,
    workItemUid: workItem.workItemUid,
    workAttemptUid,
    purpose: ExecutionLeasePurpose.WORK_PRECHECK,
    operationInputSha256: workEffectOperationInputSha256(
      invocation,
      repository.workStorageLimits(),
    ),
    nonce: new Uint8Array(32).fill(offset & 0xff),
    hostSignature: new Uint8Array([1]),
    issuedAt,
    expiresAt: create(TimestampSchema, { seconds: issuedAt.seconds + 10n }),
  });
  repository.issueWorkEffectExecutionLease(lease, invocation);
  if (leaseState === ExecutionLeaseState.CONSUMED) {
    repository.consumeWorkEffectExecutionLease(
      create(ConsumeExecutionLeaseRequestSchema, {
        executionLeaseUid,
        workerRef: lease.workerRef,
        nonce: lease.nonce,
        hostSignature: lease.hostSignature,
      }),
    );
  }
  return {
    actor,
    executionLeaseUid,
    path,
    repository,
    workAttemptUid,
    workItemUid: workItem.workItemUid,
  };
}

function cancelScenario(
  scenario: ReturnType<typeof createPrecheckingScenario>,
  offset: number,
) {
  const workItem = scenario.repository.findWorkItem(scenario.workItemUid)!;
  return scenario.repository.cancelWorkItemFoundationIdempotent(
    create(CancelWorkItemRequestSchema, {
      workItemUid: scenario.workItemUid,
      idempotencyKey: transportTestUid("idem", offset),
      expectedRevisionCount: workItem.revisionCount,
    }),
    scenario.actor,
    FIXED_DATE,
  );
}

function expectFailedCancelRolledBack(
  scenario: ReturnType<typeof createPrecheckingScenario>,
  cancelOffset: number,
  expectedLeaseStates: ReadonlyMap<string, ExecutionLeaseState>,
) {
  const boardBoundary = scenario.repository.boardStreamBoundary(
    scenario.repository.findWorkItem(scenario.workItemUid)!.spaceUid,
  );
  const publishedCommits: unknown[] = [];
  scenario.repository.observeBoardCommits((commit) => {
    publishedCommits.push(commit);
  });
  let thrown: unknown;
  try {
    cancelScenario(scenario, cancelOffset);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(DurableLedgerInvariantError);
  expect((thrown as Error).message).toBe(
    "active Work effect cancellation lost its lease",
  );
  expect(scenario.repository.findWorkItem(scenario.workItemUid)?.state)
    .toBe(WorkItemState.RUNNING);
  expect(scenario.repository.findWorkAttempt(scenario.workAttemptUid)?.state)
    .toBe(WorkAttemptState.PRECHECKING);
  for (const [executionLeaseUid, state] of expectedLeaseStates) {
    expect(scenario.repository.findWorkEffectLease(executionLeaseUid)?.state)
      .toBe(state);
  }
  expect(scenario.repository.boardStreamBoundary(
    scenario.repository.findWorkItem(scenario.workItemUid)!.spaceUid,
  )).toEqual(boardBoundary);
  expect(publishedCommits).toEqual([]);
}

for (const [name, leaseState, offset] of [
  ["ISSUED", ExecutionLeaseState.ISSUED, 32_000],
  ["CONSUMED", ExecutionLeaseState.CONSUMED, 32_100],
] as const) {
  test(`cancelling PRECHECKING Work revokes exactly one ${name} lease`, () => {
    const scenario = createPrecheckingScenario(offset, leaseState);
    try {
      expect(scenario.repository.findWorkEffectLease(
        scenario.executionLeaseUid,
      )?.state).toBe(leaseState);
      const cancelled = cancelScenario(scenario, offset + 20);
      expect(cancelled.response.workItem?.state).toBe(WorkItemState.CANCELLED);
      expect(cancelled.workAttempt?.state).toBe(WorkAttemptState.CANCELLED);
      expect(scenario.repository.findWorkEffectLease(
        scenario.executionLeaseUid,
      )?.state).toBe(ExecutionLeaseState.REVOKED);
    } finally {
      scenario.repository.close();
    }
  });
}

test("rejects PRECHECKING cancellation with zero matching leases and rolls back", () => {
  const scenario = createPrecheckingScenario(32_200, ExecutionLeaseState.ISSUED);
  try {
    const database = new Database(scenario.path, { strict: true });
    database.query(
      "UPDATE work_effect_leases SET state = ? WHERE execution_lease_uid = ?",
    ).run(ExecutionLeaseState.REVOKED, scenario.executionLeaseUid);
    database.close(false);
    expectFailedCancelRolledBack(
      scenario,
      32_220,
      new Map([[scenario.executionLeaseUid, ExecutionLeaseState.REVOKED]]),
    );
  } finally {
    scenario.repository.close();
  }
});

test("rejects PRECHECKING cancellation with two matching leases and rolls back", () => {
  const scenario = createPrecheckingScenario(32_300, ExecutionLeaseState.ISSUED);
  const secondExecutionLeaseUid = transportTestUid("exl", 32_315);
  try {
    const database = new Database(scenario.path, { strict: true });
    database.exec("DROP INDEX work_effect_leases_one_live_attempt");
    database.query(
      `INSERT INTO work_effect_leases(
         execution_lease_uid, work_attempt_uid, work_item_uid, phase,
         verification_command_index, state, lease, invocation, consumed_at,
         completed_at, completion_request, completion_response, worker_generation
       )
       SELECT ?, work_attempt_uid, work_item_uid, phase,
         verification_command_index, state, lease, invocation, consumed_at,
         completed_at, completion_request, completion_response, worker_generation
       FROM work_effect_leases WHERE execution_lease_uid = ?`,
    ).run(secondExecutionLeaseUid, scenario.executionLeaseUid);
    database.close(false);
    expectFailedCancelRolledBack(
      scenario,
      32_320,
      new Map([
        [scenario.executionLeaseUid, ExecutionLeaseState.ISSUED],
        [secondExecutionLeaseUid, ExecutionLeaseState.ISSUED],
      ]),
    );
  } finally {
    scenario.repository.close();
  }
});
