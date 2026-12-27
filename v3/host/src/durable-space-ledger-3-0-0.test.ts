import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  create,
  toBinary,
} from "@bufbuild/protobuf";
import {
  EvaluateGrantResponse_DenyCause,
  GrantDecision,
  GrantLevel,
  GrantScopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  CreateGrantRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  WorkMode,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  protoJsonStreamEventFrameByteLength,
} from "./proto-json-frame-codec.ts";
import {
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  FIXED_DATE,
  createExplicitWorkPromptFixture,
  databasePath,
  principalAuthorizationChange,
  workGrantAuthority,
  workGrantPromptPolicy,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("rolls back a Principal mirror batch with a gap and pins append-only triggers", () => {
    const path = databasePath();
    const hostUid = transportTestUid("host", 750);
    const ownerUid = transportTestUid("pri", 751);
    const first = principalAuthorizationChange({
      seq: 1,
      hostUid,
      principalUid: ownerUid,
      localOwner: true,
    });
    const second = principalAuthorizationChange({
      seq: 2,
      hostUid,
      principalUid: transportTestUid("pri", 752),
      previousDigestSha256: first.rowDigestSha256,
    });
    const gap = principalAuthorizationChange({
      seq: 4,
      hostUid,
      principalUid: transportTestUid("pri", 753),
      previousDigestSha256: second.rowDigestSha256,
    });
    const repository = new DurableSpaceLedgerRepository(path);
    repository.applyPrincipalAuthorizationChanges([first]);
    expect(() =>
      repository.applyPrincipalAuthorizationChanges([second, gap])
    ).toThrow("not contiguous");
    expect(repository.principalAuthorizationMirrorHead()?.lastSeq).toBe(1);
    repository.close();

    const database = new Database(path, { strict: true });
    database.exec("DROP TRIGGER principal_authorization_mirror_changes_delete");
    database.close(false);
    expect(() => new DurableSpaceLedgerRepository(path)).toThrow(
      "Principal authorization mirror trigger is invalid",
    );
  });

test("rejects a missing Work Start denial immutability trigger on startup", () => {
    const path = databasePath();
    const repository = new DurableSpaceLedgerRepository(path);
    repository.close();

    const database = new Database(path, { strict: true });
    database.exec("DROP TRIGGER work_start_denials_delete");
    database.close(false);

    expect(() => new DurableSpaceLedgerRepository(path)).toThrow(
      "Work Start denial trigger is invalid",
    );
  });

test("rejects a missing prompt-aware Work Start denial shape trigger", () => {
    const path = databasePath();
    const repository = new DurableSpaceLedgerRepository(path);
    repository.close();

    const database = new Database(path, { strict: true });
    database.exec("DROP TRIGGER work_start_denials_v59_insert");
    database.close(false);

    expect(() => new DurableSpaceLedgerRepository(path)).toThrow(
      "Work Start denial trigger is invalid",
    );
  });

test("migrates the v60 typed Grant prompt retirement substrate losslessly", () => {
    const path = databasePath();
    const repository = new DurableSpaceLedgerRepository(path);
    repository.close();

    const database = new Database(path, { strict: true });
    try {
      expect((
        database.query("PRAGMA user_version").get() as {
          user_version: number;
        }
      ).user_version).toBe(87);
      const tables = new Set(
        (database.query(
          `SELECT name FROM sqlite_schema
           WHERE type = 'table' AND name LIKE '%prompt%'
              OR type = 'table' AND name = 'grant_once_authorizations'
           ORDER BY name`,
        ).all() as Array<{ name: string }>).map(({ name }) => name),
      );
      expect(tables).toEqual(new Set([
        "grant_prompt_asks",
        "grant_prompt_policy_authority",
        "grant_prompt_resolutions",
        "grant_once_authorizations",
        "work_start_prompt_actions",
        "work_start_prompt_evaluations",
        "work_start_prompt_refusals",
      ]));
      const eligibilityColumns = new Set(
        (database.query(
          "PRAGMA table_info(work_start_eligibility)",
        ).all() as Array<{ name: string }>).map(({ name }) => name),
      );
      for (const column of [
        "prompt_action_sha256",
        "actor_once_authorization_sha256",
        "execution_once_authorization_sha256",
      ]) {
        expect(eligibilityColumns.has(column)).toBe(true);
      }
      const evaluationColumns = new Set(
        (database.query(
          "PRAGMA table_info(work_start_prompt_evaluations)",
        ).all() as Array<{ name: string }>).map(({ name }) => name),
      );
      for (const column of [
        "evaluation_index",
        "once_authorization_sha256",
        "denial",
        "denial_sha256",
        "error",
        "error_sha256",
      ]) {
        expect(evaluationColumns.has(column)).toBe(true);
      }
      const evaluationNullability = new Map(
        (database.query(
          "PRAGMA table_info(work_start_prompt_evaluations)",
        ).all() as Array<{ name: string; notnull: number }>)
          .map(({ name, notnull }) => [name, notnull]),
      );
      expect(evaluationNullability.get("ask_uid")).toBe(0);
      expect(evaluationNullability.get("evaluation_audit_seq")).toBe(0);
      expect(evaluationNullability.get("evaluation_index")).toBe(1);
      const authorizationColumns = new Set(
        (database.query(
          "PRAGMA table_info(grant_once_authorizations)",
        ).all() as Array<{ name: string }>).map(({ name }) => name),
      );
      expect(authorizationColumns.has("retired_terminal_kind")).toBe(true);
      expect(authorizationColumns.has("retired_terminal_sha256")).toBe(true);
      expect(authorizationColumns.has("retired_denial_sha256")).toBe(false);
      const denialColumns = new Set(
        (database.query(
          "PRAGMA table_info(work_start_denials)",
        ).all() as Array<{ name: string }>).map(({ name }) => name),
      );
      for (const column of [
        "evidence_version",
        "prompt_action_sha256",
        "actor_once_authorization_sha256",
        "execution_once_authorization_sha256",
      ]) {
        expect(denialColumns.has(column)).toBe(true);
      }
      const resolutionColumns = new Set(
        (database.query(
          "PRAGMA table_info(grant_prompt_resolutions)",
        ).all() as Array<{ name: string }>).map(({ name }) => name),
      );
      for (const column of [
        "answer_response_sha256",
        "authorization_subject_sha256",
        "authorization_security_revision_sha256",
      ]) {
        expect(resolutionColumns.has(column)).toBe(true);
      }
      database.query(
        `INSERT INTO grant_prompt_policy_authority(
           singleton, policy, revision_sha256
         ) VALUES (1, ?, ?)`,
      ).run(new Uint8Array([1]), new Uint8Array(32));
      expect(() =>
        database.query(
          "UPDATE grant_prompt_policy_authority SET policy = ? WHERE singleton = 1",
        ).run(new Uint8Array([2]))
      ).toThrow("Grant prompt policy authority is immutable");
      expect(() =>
        database.query(
          "DELETE FROM grant_prompt_policy_authority WHERE singleton = 1",
        ).run()
      ).toThrow("Grant prompt policy authority is permanent");
    } finally {
      database.close(false);
    }
  });

test("rejects a missing Grant prompt substrate trigger on startup", () => {
    const path = databasePath();
    const repository = new DurableSpaceLedgerRepository(path);
    repository.close();

    const database = new Database(path, { strict: true });
    database.exec("DROP TRIGGER work_start_prompt_refusals_delete");
    database.close(false);

    expect(() => new DurableSpaceLedgerRepository(path)).toThrow(
      "Grant prompt substrate trigger is invalid",
    );
  });

test("rejects a missing repeatable prompt-evaluation shape trigger", () => {
    const path = databasePath();
    const repository = new DurableSpaceLedgerRepository(path);
    repository.close();

    const database = new Database(path, { strict: true });
    database.exec("DROP TRIGGER work_start_prompt_evaluations_v59_insert");
    database.close(false);

    expect(() => new DurableSpaceLedgerRepository(path)).toThrow(
      "Grant prompt substrate trigger is invalid",
    );
  });

test("rejects a missing pending-prompt uniqueness index on startup", () => {
    const path = databasePath();
    const repository = new DurableSpaceLedgerRepository(path);
    repository.close();

    const database = new Database(path, { strict: true });
    database.exec("DROP INDEX grant_prompt_asks_one_pending_context");
    database.close(false);

    expect(() => new DurableSpaceLedgerRepository(path)).toThrow(
      "Grant prompt substrate index is invalid",
    );
  });

test("rejects a missing prompt-answer idempotency index on startup", () => {
    const path = databasePath();
    const repository = new DurableSpaceLedgerRepository(path);
    repository.close();

    const database = new Database(path, { strict: true });
    database.exec("DROP INDEX grant_prompt_resolutions_answer_idempotency");
    database.close(false);

    expect(() => new DurableSpaceLedgerRepository(path)).toThrow(
      "Grant prompt substrate index is invalid",
    );
  });

test("pins one canonical Grant prompt policy independently of evaluator evidence", () => {
    const path = databasePath();
    const ownerPrincipalUid = transportTestUid("pri", 735);
    const authority = workGrantAuthority(ownerPrincipalUid);
    const policy = workGrantPromptPolicy();
    let repository = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      {
        grantEvaluatorAuthority: authority,
        grantPromptPolicy: policy,
      },
    );
    repository.close();

    const database = new Database(path, { strict: true });
    const row = database.query(
      `SELECT policy, revision_sha256
       FROM grant_prompt_policy_authority WHERE singleton = 1`,
    ).get() as {
      policy: Uint8Array;
      revision_sha256: Uint8Array;
    };
    expect(row.policy.byteLength).toBeGreaterThan(0);
    expect(row.revision_sha256).toEqual(policy.revisionSha256);
    database.close(false);

    repository = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      {
        grantEvaluatorAuthority: authority,
        grantPromptPolicy: workGrantPromptPolicy(),
      },
    );
    repository.close();

    expect(() =>
      new DurableSpaceLedgerRepository(
        path,
        () => FIXED_DATE,
        {
          grantEvaluatorAuthority: authority,
          grantPromptPolicy: workGrantPromptPolicy({
            description: "Changed prompt copy",
          }),
        },
      )
    ).toThrow(
      "Grant prompt runtime policy differs from durable authority",
    );
  });

test("rejects missing, incomplete, and incorrectly digested Grant prompt policy", () => {
    const ownerPrincipalUid = transportTestUid("pri", 736);
    const authority = workGrantAuthority(ownerPrincipalUid);
    const storedPath = databasePath();
    const stored = new DurableSpaceLedgerRepository(
      storedPath,
      () => FIXED_DATE,
      {
        grantEvaluatorAuthority: authority,
        grantPromptPolicy: workGrantPromptPolicy(),
      },
    );
    stored.close();
    expect(() =>
      new DurableSpaceLedgerRepository(
        storedPath,
        () => FIXED_DATE,
        { grantEvaluatorAuthority: authority },
      )
    ).toThrow(
      "stored Grant prompt policy requires exact runtime configuration",
    );

    const invalidDigest = workGrantPromptPolicy();
    invalidDigest.revisionSha256 = new Uint8Array(32);
    expect(() =>
      new DurableSpaceLedgerRepository(
        databasePath(),
        () => FIXED_DATE,
        {
          grantEvaluatorAuthority: authority,
          grantPromptPolicy: invalidDigest,
        },
      )
    ).toThrow("Grant prompt policy revision digest is invalid");

    const baseAuthority = workGrantAuthority(ownerPrincipalUid);
    const extraAuthority = {
      ...baseAuthority,
      capabilityRegistry: [
        ...baseAuthority.capabilityRegistry,
        {
          capability: "host.files/1",
          grantable: true,
          levels: [GrantLevel.READ],
          scopeKinds: ["hostWide"] as const,
          defaultDecision: GrantDecision.PROMPT as const,
        },
      ],
    };
    expect(() =>
      new DurableSpaceLedgerRepository(
        databasePath(),
        () => FIXED_DATE,
        {
          grantEvaluatorAuthority: extraAuthority,
          grantPromptPolicy: workGrantPromptPolicy(),
        },
      )
    ).toThrow(
      "Grant prompt policy must cover every grantable capability exactly",
    );
  });

test("surfaces a supervised Work checkpoint as a durable Ask across restart", () => {
    const fixture = createExplicitWorkPromptFixture(
      840,
      "actorPrompt",
      false,
      WorkMode.SUPERVISED,
    );
    const observed: Array<{
      hostUid: string;
      firstSequence: bigint;
      lastSequence: bigint;
    }> = [];
    let restarted: DurableSpaceLedgerRepository | undefined;
    try {
      expect(fixture.repository.grantAuditStreamBoundary(fixture.hostUid))
        .toEqual({
          lastSequence: 1n,
          retentionFloorSequence: 1n,
        });
      const initial = fixture.repository.replayGrantAuditPage(
        fixture.hostUid,
        1n,
        10,
      );
      expect(initial).toHaveLength(1);
      expect(initial[0]).toMatchObject({
        seq: 1n,
        stream: {
          kind: StreamKind.GRANT_AUDIT,
          scopeUid: fixture.hostUid,
        },
        event: {
          case: "grantAudit",
          value: {
            kind: { case: "grantCreated" },
          },
        },
      });

      fixture.repository.observeGrantAuditCommits(() => {
        throw new Error("faulty Grant-audit observer");
      });
      fixture.repository.observeGrantAuditCommits((commit) => {
        observed.push(commit);
      });
      const prompted =
        fixture.repository.beginPromptableManualWorkAttemptIdempotent(
          fixture.request,
          fixture.candidateAttemptUid,
          fixture.candidateAskUid,
          fixture.challengeNonce,
          fixture.actor,
        );
      if (prompted.case !== "prompted") {
        throw new Error("expected prompted Work Start");
      }
      expect(prompted.grantAuditEnvelopes).toHaveLength(1);
      expect(observed).toEqual([{
        hostUid: fixture.hostUid,
        firstSequence: 2n,
        lastSequence: 2n,
      }]);

      const answer = fixture.repository.answerGrantAskIdempotent(
        create(AnswerAskRequestSchema, {
          askUid: fixture.candidateAskUid,
          selectedOptionKey: "allow_once",
          idempotencyKey: transportTestUid("idem", 880),
        }),
        transportTestUid("grt", 881),
        fixture.ownerActor.principalUid,
        fixture.ownerActor.participantUid,
        undefined,
        undefined,
        FIXED_DATE,
      );
      expect(answer.grantAuditEnvelopes.length).toBeGreaterThan(0);
      const answerFirst = answer.grantAuditEnvelopes[0]!.seq;
      const answerLast = answer.grantAuditEnvelopes.at(-1)!.seq;
      expect(observed.at(-1)).toEqual({
        hostUid: fixture.hostUid,
        firstSequence: answerFirst,
        lastSequence: answerLast,
      });

      const beforeReplay = observed.slice();
      expect(fixture.repository.replayGrantAuditPage(
        fixture.hostUid,
        2n,
        1,
        answerLast,
      )).toEqual(prompted.grantAuditEnvelopes);
      expect(observed).toEqual(beforeReplay);
      expect(fixture.repository.replayGrantAuditPage(
        fixture.hostUid,
        answerLast + 1n,
        10,
      )).toEqual([]);
      expect(() => fixture.repository.replayGrantAuditPage(
        fixture.hostUid,
        0n,
        1,
      )).toThrow("outside uint64 event range");
      expect(() => fixture.repository.replayGrantAuditPage(
        fixture.hostUid,
        1n,
        0,
      )).toThrow("positive integer");
      expect(() => fixture.repository.grantAuditStreamBoundary(
        transportTestUid("host", 882),
      )).toThrow("unavailable or inconsistent");

      const maximumRetainedFrameBytes = Math.max(
        ...fixture.repository.replayGrantAuditPage(
          fixture.hostUid,
          1n,
          100,
        ).map(protoJsonStreamEventFrameByteLength),
      );
      fixture.repository.close();
      expect(() => new DurableSpaceLedgerRepository(
        fixture.path,
        () => FIXED_DATE,
        {
          grantEvaluatorAuthority: fixture.authority,
          grantPromptPolicy: fixture.policy,
          grantAuditEventMaxFrameBytes: maximumRetainedFrameBytes - 1,
        },
      )).toThrow(/Grant audit (event frame|query response)|ListGrantAuditResponse requires/);
      restarted = new DurableSpaceLedgerRepository(
        fixture.path,
        () => FIXED_DATE,
        {
          grantEvaluatorAuthority: fixture.authority,
          grantPromptPolicy: fixture.policy,
          grantAuditEventMaxFrameBytes: 1_048_576,
        },
      );
      expect(restarted.grantAuditStreamBoundary(fixture.hostUid)).toEqual({
        lastSequence: answerLast,
        retentionFloorSequence: 1n,
      });
      expect(restarted.replayGrantAuditPage(
        fixture.hostUid,
        1n,
        100,
      )).toEqual([
        ...initial,
        ...prompted.grantAuditEnvelopes,
        ...answer.grantAuditEnvelopes,
      ]);
    } finally {
      restarted?.close();
      try {
        fixture.repository.close();
      } catch {
        // The restart path closes the fixture repository first.
      }
    }
  });

test("persists typed CreateGrant DENY and replays it without allocation or audit writes", () => {
    const fixture = createExplicitWorkPromptFixture(2_100);
    const candidateGrantUid = transportTestUid("grt", 2_150);
    const request = create(CreateGrantRequestSchema, {
      capability: "profile.work/1",
      level: GrantLevel.EXECUTE,
      decision: GrantDecision.ALLOW,
      principalUid: fixture.actor.principalUid,
      participantUid: fixture.actor.participantUid,
      scope: create(GrantScopeSchema, {
        scope: {
          case: "spaceUid",
          value: fixture.foundation.spaceUid,
        },
      }),
      reason: "must be denied before target mutation",
      idempotencyKey: transportTestUid("idem", 2_151),
    });
    let allocations = 0;
    const denied = fixture.repository.createGrantEnforced(
      request,
      () => {
        allocations += 1;
        return candidateGrantUid;
      },
      fixture.actor,
      FIXED_DATE,
    );
    expect(denied.case).toBe("denied");
    if (denied.case !== "denied") throw new Error("expected denial");
    expect(allocations).toBe(0);
    expect(denied.error.code).toBe(ErrorCode.PERMISSION_DENIED);
    expect(denied.error.retryable).toBe(false);
    expect(denied.denial).toMatchObject({
      capability: "core.grants/1",
      requestedLevel: GrantLevel.WRITE,
      decision: GrantDecision.DENY,
      denyCause: EvaluateGrantResponse_DenyCause.DEFAULT,
    });
    expect(denied.grantAuditEnvelopes.map((envelope) =>
      envelope.event.case === "grantAudit"
        ? envelope.event.value.kind.case
        : envelope.event.case
    )).toEqual(["evaluationDenied"]);
    expect(fixture.repository.findGrant(candidateGrantUid)).toBeUndefined();
    const boundary = fixture.repository.grantAuditStreamBoundary(
      fixture.hostUid,
    );

    fixture.repository.close();
    const restarted = new DurableSpaceLedgerRepository(
      fixture.path,
      () => FIXED_DATE,
      {
        grantEvaluatorAuthority: fixture.authority,
        grantPromptPolicy: fixture.policy,
      },
    );
    const replay = restarted.createGrantEnforced(
      request,
      () => {
        allocations += 1;
        return candidateGrantUid;
      },
      fixture.actor,
      FIXED_DATE,
    );
    expect(replay.case).toBe("denied");
    if (replay.case !== "denied") throw new Error("expected denial replay");
    expect(replay.replayed).toBe(true);
    expect(toBinary(ErrorSchema, replay.error)).toEqual(
      toBinary(ErrorSchema, denied.error),
    );
    expect(replay.grantAuditEnvelopes).toEqual([]);
    expect(allocations).toBe(0);
    expect(
      restarted.grantAuditStreamBoundary(fixture.hostUid),
    ).toEqual(boundary);
    restarted.close();
  });
});
