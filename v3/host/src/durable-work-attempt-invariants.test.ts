import {
  clone,
  create,
  toBinary,
} from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import {
  expect,
  test,
} from "bun:test";
import { Database } from "bun:sqlite";
import {
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  type StartWorkItemRequest,
  StartWorkItemRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import { DurableLedgerInvariantError } from "./durable-space-ledger-errors.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  FIXED_DATE,
  createExplicitWorkPromptFixture,
  createTypedWorkFoundation,
  databasePath,
  manualWorkRequest,
  principalAuthorizationChange,
  timestamp,
  workGrantAuthority,
} from "./durable-space-ledger-helpers.ts";
import { transportTestUid } from "./transport-test-fixture.ts";

type WorkScenario = {
  readonly path: string;
  readonly repository: DurableSpaceLedgerRepository;
  readonly spaceUid: string;
  readonly workItemUid: string;
  readonly workAttemptUid: string;
};

function normalizedDatabaseValue(value: unknown): unknown {
  if (typeof value === "bigint") return `bigint:${value}`;
  if (value instanceof Uint8Array) {
    return `bytes:${Array.from(value, (byte) =>
      byte.toString(16).padStart(2, "0")).join("")}`;
  }
  return value;
}

function storedRows(path: string): readonly (readonly [string, readonly string[]])[] {
  const database = new Database(path, { readonly: true, strict: true });
  try {
    const tables = database.query(
      `SELECT name FROM sqlite_schema
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
       ORDER BY name`,
    ).all() as readonly { readonly name: string }[];
    return tables.map(({ name }) => {
      if (!/^[a-z0-9_]+$/.test(name)) {
        throw new Error("invalid fixture table name");
      }
      const rows = database.query(`SELECT * FROM "${name}"`).all() as
        readonly Record<string, unknown>[];
      const normalized = rows.map((row) => JSON.stringify(
        Object.fromEntries(Object.entries(row).map(([key, value]) => [
          key,
          normalizedDatabaseValue(value),
        ])),
      )).sort();
      return [name, normalized] as const;
    });
  } finally {
    database.close(false);
  }
}

function expectInvariantRollback(
  scenario: WorkScenario,
  message: string,
  action: () => unknown,
): void {
  const beforeWorkItem = scenario.repository.findWorkItem(scenario.workItemUid);
  const beforeWorkAttempt = scenario.repository.findWorkAttempt(
    scenario.workAttemptUid,
  );
  const beforeBoundary = scenario.repository.boardStreamBoundary(
    scenario.spaceUid,
  );
  const beforeRows = storedRows(scenario.path);
  const publishedCommits: unknown[] = [];
  scenario.repository.observeBoardCommits((commit) => {
    publishedCommits.push(commit);
  });
  let thrown: unknown;
  try {
    action();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(DurableLedgerInvariantError);
  expect((thrown as Error).message).toBe(message);
  expect(scenario.repository.findWorkItem(scenario.workItemUid))
    .toEqual(beforeWorkItem);
  expect(scenario.repository.findWorkAttempt(scenario.workAttemptUid))
    .toEqual(beforeWorkAttempt);
  expect(storedRows(scenario.path)).toEqual(beforeRows);
  expect(scenario.repository.boardStreamBoundary(scenario.spaceUid))
    .toEqual(beforeBoundary);
  expect(publishedCommits).toEqual([]);
}

function createManualScenario(
  offset: number,
  separateExecutionIdentity = false,
): WorkScenario & {
  readonly actor: { readonly principalUid: string; readonly participantUid: string };
  readonly request: StartWorkItemRequest;
} {
  const path = databasePath();
  const repository = new DurableSpaceLedgerRepository(path, () => FIXED_DATE);
  const foundation = createTypedWorkFoundation(repository, offset);
  const actor = {
    principalUid: foundation.principalUid,
    participantUid: foundation.participantUid,
  };
  const executionActor = separateExecutionIdentity
    ? {
      principalUid: transportTestUid("pri", offset + 20),
      participantUid: transportTestUid("prt", offset + 21),
    }
    : actor;
  if (separateExecutionIdentity) {
    repository.admitParticipant(
      foundation.spaceUid,
      create(ParticipantSchema, {
        participantUid: executionActor.participantUid,
        kind: ParticipantKind.HUMAN,
        displayName: "Execution identity",
        principalUid: executionActor.principalUid,
        createdAt: timestamp(2n),
      }),
    );
  }
  const item = repository.createWorkItemFoundationIdempotent(
    manualWorkRequest(foundation, transportTestUid("idem", offset + 10)),
    transportTestUid("wrk", offset + 11),
    separateExecutionIdentity ? executionActor : actor,
    executionActor,
    FIXED_DATE,
  ).response.workItem!;
  const workAttemptUid = transportTestUid("run", offset + 12);
  const request = create(StartWorkItemRequestSchema, {
    workItemUid: item.workItemUid,
    idempotencyKey: transportTestUid("idem", offset + 13),
    expectedRevisionCount: item.revisionCount,
  });
  return {
    actor,
    path,
    repository,
    request,
    spaceUid: foundation.spaceUid,
    workAttemptUid,
    workItemUid: item.workItemUid,
  };
}

function createEligibleScenario(offset: number) {
  const path = databasePath();
  const principalUid = transportTestUid("pri", offset);
  const authority = workGrantAuthority(principalUid);
  const repository = new DurableSpaceLedgerRepository(
    path,
    () => FIXED_DATE,
    { grantEvaluatorAuthority: authority },
  );
  const authorization = principalAuthorizationChange({
    seq: 1,
    hostUid: transportTestUid("host", offset),
    principalUid,
    localOwner: true,
  });
  repository.activatePrincipalAuthorizationMirror(
    repository.applyPrincipalAuthorizationChanges([authorization])!,
  );
  const foundation = createTypedWorkFoundation(repository, offset);
  const actor = {
    principalUid: foundation.principalUid,
    participantUid: foundation.participantUid,
  };
  const item = repository.createWorkItemFoundationIdempotent(
    manualWorkRequest(foundation, transportTestUid("idem", offset + 10)),
    transportTestUid("wrk", offset + 11),
    actor,
    actor,
    FIXED_DATE,
  ).response.workItem!;
  const workAttemptUid = transportTestUid("run", offset + 12);
  const request = create(StartWorkItemRequestSchema, {
    workItemUid: item.workItemUid,
    idempotencyKey: transportTestUid("idem", offset + 13),
    expectedRevisionCount: item.revisionCount,
  });
  return {
    actor,
    authority,
    path,
    repository,
    request,
    spaceUid: foundation.spaceUid,
    workAttemptUid,
    workItemUid: item.workItemUid,
  };
}

function deactivateParticipant(
  scenario: WorkScenario,
  participantUid: string,
): void {
  const participant = clone(
    ParticipantSchema,
    scenario.repository.findParticipant(participantUid)!,
  );
  participant.deactivatedAt = create(TimestampSchema, {
    seconds: BigInt(FIXED_DATE.getTime() / 1_000),
  });
  const database = new Database(scenario.path, { strict: true });
  try {
    database.query(
      "UPDATE participants SET message = ? WHERE participant_uid = ?",
    ).run(toBinary(ParticipantSchema, participant), participantUid);
  } finally {
    database.close(false);
  }
}

test("rejects a lost Grant once authorization consumption CAS and rolls back", () => {
  const fixture = createExplicitWorkPromptFixture(40_000, "executionPrompt");
  try {
    fixture.repository.beginPromptableManualWorkAttemptIdempotent(
      fixture.request,
      fixture.candidateAttemptUid,
      fixture.candidateAskUid,
      fixture.challengeNonce,
      fixture.actor,
    );
    fixture.repository.answerGrantAskIdempotent(
      create(AnswerAskRequestSchema, {
        askUid: fixture.candidateAskUid,
        selectedOptionKey: "allow_once",
        idempotencyKey: transportTestUid("idem", 40_050),
      }),
      transportTestUid("grt", 40_051),
      fixture.ownerActor.principalUid,
      fixture.ownerActor.participantUid,
      undefined,
      undefined,
      FIXED_DATE,
    );
    const database = new Database(fixture.path, { strict: true });
    database.exec(`
      CREATE TRIGGER test_lose_grant_once_consumption_cas
      BEFORE UPDATE ON grant_once_authorizations
      WHEN OLD.state = 1 AND NEW.state = 2
      BEGIN
        SELECT RAISE(IGNORE);
      END
    `);
    database.close(false);
    expectInvariantRollback(
      {
        path: fixture.path,
        repository: fixture.repository,
        spaceUid: fixture.item.spaceUid,
        workAttemptUid: fixture.candidateAttemptUid,
        workItemUid: fixture.item.workItemUid,
      },
      "Grant once authorization consumption CAS lost",
      () => fixture.repository.beginPromptableManualWorkAttemptIdempotent(
        fixture.request,
        fixture.candidateAttemptUid,
        transportTestUid("ask", 40_052),
        new Uint8Array(32).fill(0xa5),
        fixture.actor,
      ),
    );
  } finally {
    fixture.repository.close();
  }
});

test("rejects eligible Work replay without its authority witness and rolls back", () => {
  const scenario = createEligibleScenario(40_100);
  try {
    scenario.repository.beginEligibleManualWorkAttemptIdempotent(
      scenario.request,
      scenario.workAttemptUid,
      scenario.actor,
    );
    const database = new Database(scenario.path, { strict: true });
    database.exec("DROP TRIGGER work_start_eligibility_delete");
    database.query(
      "DELETE FROM work_start_eligibility WHERE work_attempt_uid = ?",
    ).run(scenario.workAttemptUid);
    database.close(false);
    expectInvariantRollback(
      scenario,
      "eligible Work replay lacks its authority witness",
      () => scenario.repository.beginEligibleManualWorkAttemptIdempotent(
        scenario.request,
        transportTestUid("run", 40_199),
        scenario.actor,
      ),
    );
  } finally {
    scenario.repository.close();
  }
});

test("rejects a WorkItem target that is no longer an active hosted agent", () => {
  const scenario = createManualScenario(40_200);
  try {
    const targetParticipantUid = scenario.repository
      .findWorkItem(scenario.workItemUid)!.targetParticipantUids[0]!;
    deactivateParticipant(scenario, targetParticipantUid);
    expectInvariantRollback(
      scenario,
      "WorkItem target is no longer an active hosted agent",
      () => scenario.repository.beginInitialWorkAttemptFoundationIdempotent(
        scenario.request,
        scenario.workAttemptUid,
        scenario.actor,
        FIXED_DATE,
      ),
    );
  } finally {
    scenario.repository.close();
  }
});

test("rejects eligible Work when Grant evaluator authority is not configured", () => {
  const scenario = createManualScenario(40_300);
  try {
    expectInvariantRollback(
      scenario,
      "repository-owned Grant evaluator authority is not configured",
      () => scenario.repository.beginEligibleManualWorkAttemptIdempotent(
        scenario.request,
        scenario.workAttemptUid,
        scenario.actor,
      ),
    );
  } finally {
    scenario.repository.close();
  }
});

test("rejects a WorkItem execution identity that is not active and principal-bound", () => {
  const scenario = createManualScenario(40_400, true);
  try {
    const executionParticipantUid = scenario.repository
      .findWorkItem(scenario.workItemUid)!.executionParticipantUid;
    deactivateParticipant(scenario, executionParticipantUid);
    expectInvariantRollback(
      scenario,
      "WorkItem execution identity is not active and principal-bound",
      () => scenario.repository.beginInitialWorkAttemptFoundationIdempotent(
        scenario.request,
        scenario.workAttemptUid,
        scenario.actor,
        FIXED_DATE,
      ),
    );
  } finally {
    scenario.repository.close();
  }
});

test("rejects a stored WorkAttempt creation result with an invalid type", () => {
  const scenario = createManualScenario(40_500);
  try {
    scenario.repository.beginInitialWorkAttemptFoundationIdempotent(
      scenario.request,
      scenario.workAttemptUid,
      scenario.actor,
      FIXED_DATE,
    );
    const database = new Database(scenario.path, { strict: true });
    database.query(
      `UPDATE idempotency_results SET result_type = ?
       WHERE idempotency_key = ?`,
    ).run("spaces.v1.InvalidStartWorkItemResponse", scenario.request.idempotencyKey);
    database.close(false);
    expectInvariantRollback(
      scenario,
      "stored WorkAttempt creation result type is invalid",
      () => scenario.repository.beginInitialWorkAttemptFoundationIdempotent(
        scenario.request,
        transportTestUid("run", 40_599),
        scenario.actor,
        FIXED_DATE,
      ),
    );
  } finally {
    scenario.repository.close();
  }
});
