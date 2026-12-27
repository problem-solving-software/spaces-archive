import { create } from "@bufbuild/protobuf";
import { expect, test } from "bun:test";
import { DispatchStatus, UsageCapsSchema } from
  "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import { ParticipantKind, ParticipantSchema } from
  "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import { WorkAttemptState } from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import {
  FIXED_DATE,
  createPendingManualWorkScenario,
  databasePath,
  timestamp,
} from "./durable-space-ledger-helpers.ts";
import { DurableSpaceLedgerRepository } from "./durable-space-ledger.ts";
import { transportTestUid } from "./transport-test-fixture.ts";

function pendingScenarioWithMalformedActor(offset: number) {
  const path = databasePath();
  const scenario = createPendingManualWorkScenario(path, offset);
  const participantUid = transportTestUid("prt", offset + 17);
  scenario.repository.admitParticipant(scenario.values.spaceUid, create(ParticipantSchema, {
    participantUid,
    kind: ParticipantKind.HUMAN,
    displayName: "Malformed actor fixture",
    principalUid: "",
    createdAt: timestamp(),
  }));
  return {
    ...scenario,
    path,
    malformedActor: {
      principalUid: "",
      participantUid,
    },
  };
}

test("ordinary Work Dispatch rejects a malformed actor principal UID", () => {
  const scenario = pendingScenarioWithMalformedActor(30_000);
  try {
    let thrown: unknown;
    try {
      scenario.repository.bindPendingWorkAttemptDispatchIdempotent(
        scenario.workAttemptUid,
        scenario.allocation,
        scenario.malformedActor,
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DurableLedgerInvariantError);
    expect((thrown as Error).message).toBe("Work Dispatch actor principal_uid must not be empty");
    expect(scenario.repository.findWorkAttempt(scenario.workAttemptUid)).toMatchObject({
      state: WorkAttemptState.PENDING,
    });
    expect(scenario.repository.findDispatch(scenario.allocation.dispatchUid)).toBeUndefined();
  } finally {
    scenario.repository.close();
  }
});

test("Budget-admitted Work Dispatch accepts the same malformed actor principal UID", () => {
  const scenario = pendingScenarioWithMalformedActor(30_100);
  scenario.repository.close();
  const repository = new DurableSpaceLedgerRepository(
    scenario.path,
    () => FIXED_DATE,
    {
      budgetAdmissionRuntimePolicy: {
        revisionSha256: new Uint8Array(32).fill(0x45),
        resolveTarget: () => ({
          harnessRef: "harness.test",
          providerRef: "provider.test",
          modelRef: "model.test",
          finiteReservationCaps: create(UsageCapsSchema, {
            maximumTokenCount: 80n,
          }),
        }),
      },
      workDispatchAuthorityPolicy: scenario.authorityPolicy,
    },
  );
  try {
    const result = repository.bindPendingWorkAttemptDispatchIdempotent(
      scenario.workAttemptUid,
      {
        ...scenario.allocation,
        budgetAskUid: transportTestUid("ask", 30_117),
        budgetControllerParticipantUid: scenario.values.targetParticipantUid,
      },
      scenario.malformedActor,
    );
    expect(result.replayed).toBe(false);
    expect(result.response.dispatch?.status).toBe(DispatchStatus.RUNNING);
    expect(result.workAttempt.state).toBe(WorkAttemptState.DISPATCHED);
    expect(result.boardEnvelope?.event.case).toBe("board");
    expect(repository.findDispatch(scenario.allocation.dispatchUid)?.status).toBe(DispatchStatus.RUNNING);
  } finally {
    repository.close();
  }
});
