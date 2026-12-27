import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  create,
} from "@bufbuild/protobuf";
import {
  AskState,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  FIXED_DATE,
  createExplicitWorkPromptFixture,
  tamperImmutableRow,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("keeps routed Work PROMPT fenced and rolls private raise back atomically", () => {
    const fixture = createExplicitWorkPromptFixture(1050);
    try {
      expect(() =>
        fixture.repository.beginEligibleManualWorkAttemptIdempotent(
          fixture.request,
          fixture.candidateAttemptUid,
          fixture.actor,
        )
      ).toThrow("Work eligibility PROMPT runtime is not implemented");
      const beforeSpace = fixture.repository.lastSequence(
        fixture.item.spaceUid,
      );
      const beforeAttention = fixture.repository.attentionSequence();
      const beforeAudit = new Database(fixture.path, {
        readonly: true,
        strict: true,
      });
      const auditCount = (beforeAudit.query(
        "SELECT COUNT(*) AS count FROM grant_audit_records",
      ).get() as { count: number }).count;
      beforeAudit.close(false);

      const failpoint = new Database(fixture.path, { strict: true });
      failpoint.exec(`
        CREATE TRIGGER test_abort_work_prompt_evaluation
        BEFORE INSERT ON work_start_prompt_evaluations
        BEGIN
          SELECT RAISE(ABORT, 'test Work prompt failpoint');
        END
      `);
      failpoint.close(false);
      expect(() =>
        fixture.repository.beginPromptableManualWorkAttemptIdempotent(
          fixture.request,
          fixture.candidateAttemptUid,
          fixture.candidateAskUid,
          fixture.challengeNonce,
          fixture.actor,
        )
      ).toThrow("test Work prompt failpoint");
      expect(fixture.repository.lastSequence(fixture.item.spaceUid))
        .toBe(beforeSpace);
      expect(fixture.repository.attentionSequence()).toBe(beforeAttention);
      const rolledBack = new Database(fixture.path, { strict: true });
      try {
        for (const table of [
          "grant_prompt_asks",
          "work_start_prompt_actions",
          "work_start_prompt_evaluations",
        ]) {
          expect(rolledBack.query(
            `SELECT COUNT(*) AS count FROM ${table}`,
          ).get()).toEqual({ count: 0 });
        }
        expect((rolledBack.query(
          "SELECT COUNT(*) AS count FROM grant_audit_records",
        ).get() as { count: number }).count).toBe(auditCount);
        rolledBack.exec("DROP TRIGGER test_abort_work_prompt_evaluation");
      } finally {
        rolledBack.close(false);
      }
      expect(
        fixture.repository.beginPromptableManualWorkAttemptIdempotent(
          fixture.request,
          fixture.candidateAttemptUid,
          fixture.candidateAskUid,
          fixture.challengeNonce,
          fixture.actor,
        ),
      ).toMatchObject({ case: "prompted", replayed: false });
    } finally {
      fixture.repository.close();
    }
  });

test("rolls a persistent Grant answer back after its late resolution failure", () => {
    const fixture = createExplicitWorkPromptFixture(1070);
    try {
      fixture.repository.beginPromptableManualWorkAttemptIdempotent(
        fixture.request,
        fixture.candidateAttemptUid,
        fixture.candidateAskUid,
        fixture.challengeNonce,
        fixture.actor,
      );
      const beforeSpace = fixture.repository.lastSequence(
        fixture.item.spaceUid,
      );
      const beforeAttention = fixture.repository.attentionSequence();
      const beforeDatabase = new Database(fixture.path, {
        readonly: true,
        strict: true,
      });
      const beforeAudit = (beforeDatabase.query(
        "SELECT COUNT(*) AS count FROM grant_audit_records",
      ).get() as { count: number }).count;
      const beforeGrants = (beforeDatabase.query(
        "SELECT COUNT(*) AS count FROM grants",
      ).get() as { count: number }).count;
      beforeDatabase.close(false);
      const failpoint = new Database(fixture.path, { strict: true });
      failpoint.exec(`
        CREATE TRIGGER test_abort_grant_prompt_resolution
        BEFORE INSERT ON grant_prompt_resolutions
        BEGIN
          SELECT RAISE(ABORT, 'test Grant answer failpoint');
        END
      `);
      failpoint.close(false);
      expect(() => fixture.repository.answerGrantAskIdempotent(
        create(AnswerAskRequestSchema, {
          askUid: fixture.candidateAskUid,
          selectedOptionKey: "allow_always",
          idempotencyKey: transportTestUid("idem", 1090),
        }),
        transportTestUid("grt", 1091),
        fixture.ownerActor.principalUid,
        fixture.ownerActor.participantUid,
        undefined,
        undefined,
        FIXED_DATE,
      )).toThrow("test Grant answer failpoint");
      expect(fixture.repository.lastSequence(fixture.item.spaceUid))
        .toBe(beforeSpace);
      expect(fixture.repository.attentionSequence()).toBe(beforeAttention);
      expect(fixture.repository.findAsk(fixture.candidateAskUid)?.state)
        .toBe(AskState.PENDING);
      const rolledBack = new Database(fixture.path, { strict: true });
      try {
        expect((rolledBack.query(
          "SELECT COUNT(*) AS count FROM grant_audit_records",
        ).get() as { count: number }).count).toBe(beforeAudit);
        expect((rolledBack.query(
          "SELECT COUNT(*) AS count FROM grants",
        ).get() as { count: number }).count).toBe(beforeGrants);
        expect(rolledBack.query(
          "SELECT COUNT(*) AS count FROM grant_prompt_resolutions",
        ).get()).toEqual({ count: 0 });
        rolledBack.exec("DROP TRIGGER test_abort_grant_prompt_resolution");
      } finally {
        rolledBack.close(false);
      }
      expect(fixture.repository.answerGrantAskIdempotent(
        create(AnswerAskRequestSchema, {
          askUid: fixture.candidateAskUid,
          selectedOptionKey: "allow_always",
          idempotencyKey: transportTestUid("idem", 1090),
        }),
        transportTestUid("grt", 1091),
        fixture.ownerActor.principalUid,
        fixture.ownerActor.participantUid,
        undefined,
        undefined,
        FIXED_DATE,
      )).toMatchObject({ replayed: false });
    } finally {
      fixture.repository.close();
    }
  });

test("rolls final Work success back before one-time consumption", () => {
    const fixture = createExplicitWorkPromptFixture(
      1100,
      "executionPrompt",
    );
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
          idempotencyKey: transportTestUid("idem", 1120),
        }),
        transportTestUid("grt", 1121),
        fixture.ownerActor.principalUid,
        fixture.ownerActor.participantUid,
        undefined,
        undefined,
        FIXED_DATE,
      );
      const beforeBoard = fixture.repository.boardStreamBoundary(
        fixture.item.spaceUid,
      ).lastSequence;
      const failpoint = new Database(fixture.path, { strict: true });
      failpoint.exec(`
        CREATE TRIGGER test_abort_grant_once_consumption
        BEFORE UPDATE ON grant_once_authorizations
        WHEN NEW.state = 2
        BEGIN
          SELECT RAISE(ABORT, 'test Grant consumption failpoint');
        END
      `);
      failpoint.close(false);
      expect(() =>
        fixture.repository.beginPromptableManualWorkAttemptIdempotent(
          fixture.request,
          fixture.candidateAttemptUid,
          transportTestUid("ask", 1122),
          new Uint8Array(32).fill(0xcf),
          fixture.actor,
        )
      ).toThrow("test Grant consumption failpoint");
      expect(fixture.repository.boardStreamBoundary(
        fixture.item.spaceUid,
      ).lastSequence).toBe(beforeBoard);
      const rolledBack = new Database(fixture.path, { strict: true });
      try {
        expect(rolledBack.query(
          "SELECT COUNT(*) AS count FROM work_attempts",
        ).get()).toEqual({ count: 0 });
        expect(rolledBack.query(
          "SELECT COUNT(*) AS count FROM work_start_eligibility",
        ).get()).toEqual({ count: 0 });
        expect(rolledBack.query(
          "SELECT state FROM grant_once_authorizations",
        ).get()).toEqual({ state: 1 });
        rolledBack.exec("DROP TRIGGER test_abort_grant_once_consumption");
      } finally {
        rolledBack.close(false);
      }
      expect(fixture.repository.beginPromptableManualWorkAttemptIdempotent(
        fixture.request,
        fixture.candidateAttemptUid,
        transportTestUid("ask", 1123),
        new Uint8Array(32).fill(0xd0),
        fixture.actor,
      )).toMatchObject({ case: "started", result: { replayed: false } });
    } finally {
      fixture.repository.close();
    }
  });

test("rejects a tampered terminal Grant prompt resolution on restart", () => {
    const fixture = createExplicitWorkPromptFixture(1130);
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
        selectedOptionKey: "allow_always",
        idempotencyKey: transportTestUid("idem", 1150),
      }),
      transportTestUid("grt", 1151),
      fixture.ownerActor.principalUid,
      fixture.ownerActor.participantUid,
      undefined,
      undefined,
      FIXED_DATE,
    );
    fixture.repository.close();
    tamperImmutableRow(
      fixture.path,
      "grant_prompt_resolutions_update",
      "UPDATE grant_prompt_resolutions SET resolution_sha256 = zeroblob(32)",
    );
    expect(() => new DurableSpaceLedgerRepository(
      fixture.path,
      () => FIXED_DATE,
      {
        grantEvaluatorAuthority: fixture.authority,
        grantPromptPolicy: fixture.policy,
      },
    )).toThrow("stored Grant prompt resolution is invalid");
  });

test("rejects a tampered prompt-refusal retirement backlink on restart", () => {
    const fixture = createExplicitWorkPromptFixture(1160);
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
        idempotencyKey: transportTestUid("idem", 1180),
      }),
      transportTestUid("grt", 1181),
      fixture.ownerActor.principalUid,
      fixture.ownerActor.participantUid,
      undefined,
      undefined,
      FIXED_DATE,
    );
    const secondAskUid = transportTestUid("ask", 1182);
    fixture.repository.beginPromptableManualWorkAttemptIdempotent(
      fixture.request,
      fixture.candidateAttemptUid,
      secondAskUid,
      new Uint8Array(32).fill(0xd1),
      fixture.actor,
    );
    fixture.repository.answerGrantAskIdempotent(
      create(AnswerAskRequestSchema, {
        askUid: secondAskUid,
        selectedOptionKey: "deny_once",
        idempotencyKey: transportTestUid("idem", 1183),
      }),
      transportTestUid("grt", 1184),
      fixture.ownerActor.principalUid,
      fixture.ownerActor.participantUid,
      undefined,
      undefined,
      FIXED_DATE,
    );
    fixture.repository.close();
    tamperImmutableRow(
      fixture.path,
      "grant_once_authorizations_state_update",
      `UPDATE grant_once_authorizations
       SET retired_terminal_sha256 = zeroblob(32)`,
    );
    expect(() => new DurableSpaceLedgerRepository(
      fixture.path,
      () => FIXED_DATE,
      {
        grantEvaluatorAuthority: fixture.authority,
        grantPromptPolicy: fixture.policy,
      },
    )).toThrow("stored Work prompt refusal is invalid");
  });
});
