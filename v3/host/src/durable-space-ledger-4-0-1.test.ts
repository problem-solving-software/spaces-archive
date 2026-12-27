import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  create,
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
  ParticipantKind,
  ParticipantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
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
  createExplicitWorkPromptFixture,
  manualWorkRequest,
  timestamp,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("retires ALLOW_ONCE when current authority becomes an explicit denial", () => {
    const fixture = createExplicitWorkPromptFixture(1575);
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
          idempotencyKey: transportTestUid("idem", 1595),
        }),
        transportTestUid("grt", 1596),
        fixture.ownerActor.principalUid,
        fixture.ownerActor.participantUid,
        undefined,
        undefined,
        FIXED_DATE,
      );
      fixture.repository.createGrantIdempotent(
        create(CreateGrantRequestSchema, {
          capability: "profile.work/1",
          level: GrantLevel.EXECUTE,
          decision: GrantDecision.DENY,
          principalUid: fixture.actor.principalUid,
          participantUid: fixture.actor.participantUid,
          scope: create(GrantScopeSchema, {
            scope: {
              case: "spaceUid",
              value: fixture.item.spaceUid,
            },
          }),
          reason: "Authority changed after one-time approval",
          idempotencyKey: transportTestUid("idem", 1597),
        }),
        transportTestUid("grt", 1598),
        fixture.ownerActor,
        FIXED_DATE,
      );
      expect(fixture.repository.beginPromptableManualWorkAttemptIdempotent(
        fixture.request,
        fixture.candidateAttemptUid,
        transportTestUid("ask", 1599),
        new Uint8Array(32).fill(0xba),
        fixture.actor,
      )).toMatchObject({
        case: "denied",
        replayed: false,
        denial: {
          decision: GrantDecision.DENY,
          denyCause: EvaluateGrantResponse_DenyCause.EXPLICIT,
        },
      });
      fixture.repository.close();
      const restarted = new DurableSpaceLedgerRepository(
        fixture.path,
        () => FIXED_DATE,
        {
          grantEvaluatorAuthority: fixture.authority,
          grantPromptPolicy: fixture.policy,
        },
      );
      const database = new Database(fixture.path, {
        readonly: true,
        strict: true,
      });
      try {
        expect(database.query(
          `SELECT state, retired_terminal_kind,
                  retired_terminal_sha256 IS NOT NULL AS has_terminal
           FROM grant_once_authorizations`,
        ).get()).toEqual({
          state: 3,
          retired_terminal_kind: 1,
          has_terminal: 1,
        });
        expect(database.query(
          `SELECT evidence_version,
                  prompt_action_sha256 IS NOT NULL AS has_action,
                  actor_once_authorization_sha256 IS NOT NULL AS actor_once
           FROM work_start_denials`,
        ).get()).toEqual({
          evidence_version: 2,
          has_action: 1,
          actor_once: 1,
        });
      } finally {
        database.close(false);
        restarted.close();
      }
    } finally {
      try {
        fixture.repository.close();
      } catch {
        // A successful restart closes the original connection first.
      }
    }
  });

test("retires an earlier ALLOW_ONCE when the later prompt is refused", () => {
    const fixture = createExplicitWorkPromptFixture(1600);
    let restarted: DurableSpaceLedgerRepository | undefined;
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
          idempotencyKey: transportTestUid("idem", 1620),
        }),
        transportTestUid("grt", 1621),
        fixture.ownerActor.principalUid,
        fixture.ownerActor.participantUid,
        undefined,
        undefined,
        FIXED_DATE,
      );
      const secondAskUid = transportTestUid("ask", 1622);
      expect(fixture.repository.beginPromptableManualWorkAttemptIdempotent(
        fixture.request,
        fixture.candidateAttemptUid,
        secondAskUid,
        new Uint8Array(32).fill(0xbc),
        fixture.actor,
      )).toMatchObject({
        case: "prompted",
        ask: { askUid: secondAskUid },
      });
      fixture.repository.answerGrantAskIdempotent(
        create(AnswerAskRequestSchema, {
          askUid: secondAskUid,
          selectedOptionKey: "deny_once",
          idempotencyKey: transportTestUid("idem", 1623),
        }),
        transportTestUid("grt", 1624),
        fixture.ownerActor.principalUid,
        fixture.ownerActor.participantUid,
        undefined,
        undefined,
        FIXED_DATE,
      );
      expect(fixture.repository.beginPromptableManualWorkAttemptIdempotent(
        fixture.request,
        fixture.candidateAttemptUid,
        transportTestUid("ask", 1625),
        new Uint8Array(32).fill(0xbd),
        fixture.actor,
      )).toMatchObject({
        case: "denied",
        replayed: true,
        denial: {
          decision: GrantDecision.DENY,
          denyCause: EvaluateGrantResponse_DenyCause.DEFAULT,
        },
      });
      fixture.repository.close();
      restarted = new DurableSpaceLedgerRepository(
        fixture.path,
        () => FIXED_DATE,
        {
          grantEvaluatorAuthority: fixture.authority,
          grantPromptPolicy: fixture.policy,
        },
      );
      const database = new Database(fixture.path, {
        readonly: true,
        strict: true,
      });
      try {
        expect(database.query(
          `SELECT state, retired_terminal_kind,
                  retired_terminal_sha256 IS NOT NULL AS has_terminal
           FROM grant_once_authorizations`,
        ).get()).toEqual({
          state: 3,
          retired_terminal_kind: 2,
          has_terminal: 1,
        });
        expect(database.query(
          `SELECT COUNT(*) AS count FROM work_start_prompt_refusals`,
        ).get()).toEqual({ count: 1 });
      } finally {
        database.close(false);
      }
    } finally {
      restarted?.close();
      try {
        fixture.repository.close();
      } catch {
        // The restart path closes the fixture repository first.
      }
    }
  });

test("reserves append-only evaluation epochs for later prompt retries", () => {
    const fixture = createExplicitWorkPromptFixture(925, "executionPrompt");
    fixture.repository.beginPromptableManualWorkAttemptIdempotent(
      fixture.request,
      fixture.candidateAttemptUid,
      fixture.candidateAskUid,
      fixture.challengeNonce,
      fixture.actor,
    );
    fixture.repository.close();

    const database = new Database(fixture.path, { strict: true });
    try {
      database.exec(`
        INSERT INTO work_start_prompt_evaluations(
          owner_principal_uid, method, idempotency_key,
          evaluation_index, ordinal, subject_kind, ask_uid,
          context, context_sha256, response, response_sha256,
          evaluated_at, evaluator_revision_sha256,
          grant_audit_as_of_seq, grant_set_sha256,
          principal_authorization_host_uid,
          principal_authorization_as_of_seq,
          principal_authorization_as_of_digest,
          subject_principal_source_seq,
          subject_principal_source_digest,
          evaluation_audit_seq, once_authorization_sha256,
          evaluation_sha256,
          denial, denial_sha256, error, error_sha256
        )
        SELECT
          owner_principal_uid, method, idempotency_key,
          2, ordinal, subject_kind, NULL,
          context, context_sha256, response, response_sha256,
          evaluated_at, evaluator_revision_sha256,
          grant_audit_as_of_seq, grant_set_sha256,
          principal_authorization_host_uid,
          principal_authorization_as_of_seq,
          principal_authorization_as_of_digest,
          subject_principal_source_seq,
          subject_principal_source_digest,
          NULL, zeroblob(32), randomblob(32),
          NULL, NULL, NULL, NULL
        FROM work_start_prompt_evaluations
        WHERE evaluation_index = 1 AND subject_kind = 2
      `);
      expect(database.query(
        `SELECT evaluation_index, ordinal, subject_kind,
                ask_uid, once_authorization_sha256 IS NOT NULL AS has_once
         FROM work_start_prompt_evaluations
         WHERE evaluation_index = 2`,
      ).get()).toEqual({
        evaluation_index: 2,
        ordinal: 2,
        subject_kind: 2,
        ask_uid: null,
        has_once: 1,
      });
      expect(() =>
        database.exec(`
          INSERT INTO work_start_prompt_evaluations(
            owner_principal_uid, method, idempotency_key,
            evaluation_index, ordinal, subject_kind, ask_uid,
            context, context_sha256, response, response_sha256,
            evaluated_at, evaluator_revision_sha256,
            grant_audit_as_of_seq, grant_set_sha256,
            principal_authorization_host_uid,
            principal_authorization_as_of_seq,
            principal_authorization_as_of_digest,
            subject_principal_source_seq,
            subject_principal_source_digest,
            evaluation_audit_seq, once_authorization_sha256,
            evaluation_sha256,
            denial, denial_sha256, error, error_sha256
          )
          SELECT
            owner_principal_uid, method, idempotency_key,
            2, ordinal, subject_kind, NULL,
            context, context_sha256, response, response_sha256,
            evaluated_at, evaluator_revision_sha256,
            grant_audit_as_of_seq, grant_set_sha256,
            principal_authorization_host_uid,
            principal_authorization_as_of_seq,
            principal_authorization_as_of_digest,
            subject_principal_source_seq,
            subject_principal_source_digest,
            NULL, zeroblob(32), randomblob(32),
            NULL, NULL, NULL, NULL
          FROM work_start_prompt_evaluations
          WHERE evaluation_index = 1 AND subject_kind = 2
        `)
      ).toThrow();
      database.exec(`
        DROP TRIGGER pending_ask_capacity_update;
        DROP TABLE pending_ask_capacity;
        PRAGMA user_version = 58;
      `);
    } finally {
      database.close(false);
    }
    expect(() =>
      new DurableSpaceLedgerRepository(
        fixture.path,
        () => FIXED_DATE,
        {
          grantEvaluatorAuthority: fixture.authority,
          grantPromptPolicy: fixture.policy,
        },
      )
    ).toThrow("stored Work prompt retry stage order is invalid");
    const migrated = new Database(fixture.path, {
      readonly: true,
      strict: true,
    });
    try {
      expect((migrated.query(
        `SELECT evaluation_index,
                once_authorization_sha256 IS NOT NULL AS has_once
         FROM work_start_prompt_evaluations
         WHERE evaluation_index = 2`,
      ).get())).toEqual({
        evaluation_index: 2,
        has_once: 1,
      });
      expect((migrated.query("PRAGMA user_version").get() as {
        user_version: number;
        }).user_version).toBe(87);
    } finally {
      migrated.close(false);
    }
  });

test("deduplicates pending prompt context across fresh Work Start keys", () => {
    const fixture = createExplicitWorkPromptFixture(950);
    try {
      const first =
        fixture.repository.beginPromptableManualWorkAttemptIdempotent(
          fixture.request,
          fixture.candidateAttemptUid,
          fixture.candidateAskUid,
          fixture.challengeNonce,
          fixture.actor,
        );
      const secondTargetUid = transportTestUid("prt", 998);
      fixture.repository.admitParticipant(
        fixture.item.spaceUid,
        create(ParticipantSchema, {
          participantUid: secondTargetUid,
          kind: ParticipantKind.HOSTED_AGENT,
          displayName: "Second Worker",
          principalUid: transportTestUid("pri", 998),
          agentUid: transportTestUid("agt", 998),
          createdAt: timestamp(1n),
        }),
      );
      const secondItem = fixture.repository
        .createWorkItemFoundationIdempotent(
          manualWorkRequest(
            {
              ...fixture.foundation,
              targetParticipantUid: secondTargetUid,
            },
            transportTestUid("idem", 997),
          ),
          transportTestUid("wrk", 997),
          fixture.actor,
          fixture.actor,
          FIXED_DATE,
        ).response.workItem!;
      const secondRequest = create(StartWorkItemRequestSchema, {
        workItemUid: secondItem.workItemUid,
        idempotencyKey: transportTestUid("idem", 999),
        expectedRevisionCount: secondItem.revisionCount,
      });
      const second =
        fixture.repository.beginPromptableManualWorkAttemptIdempotent(
          secondRequest,
          transportTestUid("run", 1000),
          transportTestUid("ask", 1001),
          new Uint8Array(32).fill(0xaa),
          fixture.actor,
        );
      expect(first).toMatchObject({
        case: "prompted",
        ask: { askUid: fixture.candidateAskUid },
        spaceLedgerEnvelopes: [{}],
      });
      expect(second).toMatchObject({
        case: "prompted",
        ask: { askUid: fixture.candidateAskUid },
        spaceLedgerEnvelopes: [],
      });
      const database = new Database(fixture.path, {
        readonly: true,
        strict: true,
      });
      try {
        expect(database.query(
          "SELECT COUNT(*) AS count FROM grant_prompt_asks",
        ).get()).toEqual({ count: 1 });
        expect(database.query(
          "SELECT COUNT(*) AS count FROM work_start_prompt_actions",
        ).get()).toEqual({ count: 2 });
        expect(database.query(
          "SELECT COUNT(*) AS count FROM work_start_prompt_evaluations",
        ).get()).toEqual({ count: 2 });
      } finally {
        database.close(false);
      }
      fixture.repository.answerGrantAskIdempotent(
        create(AnswerAskRequestSchema, {
          askUid: fixture.candidateAskUid,
          selectedOptionKey: "allow_once",
          idempotencyKey: transportTestUid("idem", 1002),
        }),
        transportTestUid("grt", 1002),
        fixture.ownerActor.principalUid,
        fixture.ownerActor.participantUid,
        undefined,
        undefined,
        FIXED_DATE,
      );
      const waiterAskUid = transportTestUid("ask", 1003);
      expect(fixture.repository.beginPromptableManualWorkAttemptIdempotent(
        secondRequest,
        transportTestUid("run", 1000),
        waiterAskUid,
        new Uint8Array(32).fill(0xab),
        fixture.actor,
      )).toMatchObject({
        case: "prompted",
        replayed: false,
        ask: { askUid: waiterAskUid },
      });
      const ownership = new Database(fixture.path, {
        readonly: true,
        strict: true,
      });
      try {
        expect(ownership.query(
          `SELECT owner_idempotency_key
           FROM grant_once_authorizations`,
        ).get()).toEqual({
          owner_idempotency_key: fixture.request.idempotencyKey,
        });
      } finally {
        ownership.close(false);
      }
      fixture.repository.close();
      const restarted = new DurableSpaceLedgerRepository(
        fixture.path,
        () => FIXED_DATE,
        {
          grantEvaluatorAuthority: fixture.authority,
          grantPromptPolicy: fixture.policy,
        },
      );
      restarted.close();
    } finally {
      try {
        fixture.repository.close();
      } catch {
        // The restart assertion closes the original repository first.
      }
    }
  });

test("recovers pending prompt dedup independently of action key order", () => {
    const fixture = createExplicitWorkPromptFixture(1020);
    try {
      const initialRequest = create(StartWorkItemRequestSchema, {
        ...fixture.request,
        idempotencyKey: transportTestUid("idem", 0xffe),
      });
      const dedupRequest = create(StartWorkItemRequestSchema, {
        ...fixture.request,
        idempotencyKey: transportTestUid("idem", 1),
      });
      expect(
        fixture.repository.beginPromptableManualWorkAttemptIdempotent(
          initialRequest,
          fixture.candidateAttemptUid,
          fixture.candidateAskUid,
          fixture.challengeNonce,
          fixture.actor,
        ),
      ).toMatchObject({
        case: "prompted",
        ask: { askUid: fixture.candidateAskUid },
        spaceLedgerEnvelopes: [{}],
      });
      expect(
        fixture.repository.beginPromptableManualWorkAttemptIdempotent(
          dedupRequest,
          transportTestUid("run", 2),
          transportTestUid("ask", 2),
          new Uint8Array(32).fill(0xa2),
          fixture.actor,
        ),
      ).toMatchObject({
        case: "prompted",
        ask: { askUid: fixture.candidateAskUid },
        spaceLedgerEnvelopes: [],
      });
      fixture.repository.close();
      const restarted = new DurableSpaceLedgerRepository(
        fixture.path,
        () => FIXED_DATE,
        {
          grantEvaluatorAuthority: fixture.authority,
          grantPromptPolicy: fixture.policy,
        },
      );
      restarted.close();
    } finally {
      try {
        fixture.repository.close();
      } catch {
        // The restart assertion closes the original repository first.
      }
    }
  });

test("keeps ordinary Work admission fenced after a pending prompt", () => {
    for (
      const [index, decision] of [
        GrantDecision.ALLOW,
        GrantDecision.DENY,
      ].entries()
    ) {
      const fixture = createExplicitWorkPromptFixture(1200 + index * 100);
      let originalOpen = true;
      try {
        fixture.repository.beginPromptableManualWorkAttemptIdempotent(
          fixture.request,
          fixture.candidateAttemptUid,
          fixture.candidateAskUid,
          fixture.challengeNonce,
          fixture.actor,
        );
        fixture.repository.createGrantIdempotent(
          create(CreateGrantRequestSchema, {
            capability: "profile.work/1",
            level: GrantLevel.EXECUTE,
            decision,
            principalUid: fixture.actor.principalUid,
            participantUid: fixture.actor.participantUid,
            scope: create(GrantScopeSchema, {
              scope: {
                case: "spaceUid",
                value: fixture.foundation.spaceUid,
              },
            }),
            reason: "Changed after pending Work prompt",
            idempotencyKey: transportTestUid("idem", 1400 + index * 2),
          }),
          transportTestUid("grt", 1401 + index * 2),
          fixture.ownerActor,
          FIXED_DATE,
        );
        const beforeBoard = fixture.repository.boardStreamBoundary(
          fixture.item.spaceUid,
        ).lastSequence;
        expect(() =>
          fixture.repository.beginEligibleManualWorkAttemptIdempotent(
            fixture.request,
            transportTestUid("run", 1450 + index),
            fixture.actor,
          )
        ).toThrow("pending Work prompt resolution is unavailable");
        expect(fixture.repository.boardStreamBoundary(
          fixture.item.spaceUid,
        ).lastSequence).toBe(beforeBoard);
        const database = new Database(fixture.path, {
          readonly: true,
          strict: true,
        });
        try {
          expect(database.query(
            "SELECT COUNT(*) AS count FROM work_attempts",
          ).get()).toEqual({ count: 0 });
          expect(database.query(
            "SELECT COUNT(*) AS count FROM work_start_eligibility",
          ).get()).toEqual({ count: 0 });
          expect(database.query(
            "SELECT COUNT(*) AS count FROM work_start_denials",
          ).get()).toEqual({ count: 0 });
          expect(database.query(
            "SELECT COUNT(*) AS count FROM work_start_prompt_actions",
          ).get()).toEqual({ count: 1 });
        } finally {
          database.close(false);
        }
        fixture.repository.close();
        originalOpen = false;
        const restarted = new DurableSpaceLedgerRepository(
          fixture.path,
          () => FIXED_DATE,
          {
            grantEvaluatorAuthority: fixture.authority,
            grantPromptPolicy: fixture.policy,
          },
        );
        restarted.close();
      } finally {
        if (originalOpen) fixture.repository.close();
      }
    }
  });
});
