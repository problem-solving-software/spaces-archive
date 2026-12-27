import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  create,
} from "@bufbuild/protobuf";
import {
  AskState,
  EvaluateGrantResponse_DenyCause,
  GrantDecision,
  UserPresenceAssertionSchema,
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
  grantApprovalSubjectSha256,
  type VerifiedGrantApprovalReceipt,
} from "./grant-approval.ts";
import {
  FIXED_DATE,
  createExplicitWorkPromptFixture,
  sha256,
  timestamp,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("expires a Work Grant prompt at equality and replays its owner refusal", () => {
    const fixture = createExplicitWorkPromptFixture(1475);
    try {
      const prompted =
        fixture.repository.beginPromptableManualWorkAttemptIdempotent(
          fixture.request,
          fixture.candidateAttemptUid,
          fixture.candidateAskUid,
          fixture.challengeNonce,
          fixture.actor,
        );
      if (prompted.case !== "prompted") {
        throw new Error("expected Work Grant prompt");
      }
      const expiresAt = prompted.ask.expiresAt!;
      const expiresAtDate = new Date(
        Number(expiresAt.seconds) * 1_000 +
          Math.floor(expiresAt.nanos / 1_000_000),
      );
      expect(fixture.repository.materializeExpiredGrantPrompts(
        new Date(expiresAtDate.getTime() - 1),
      ).envelopes).toEqual([]);
      const expired = fixture.repository.materializeExpiredGrantPrompts(
        expiresAtDate,
      );
      expect(expired.envelopes).toHaveLength(1);
      expect(fixture.repository.findAsk(fixture.candidateAskUid)).toMatchObject({
        state: AskState.EXPIRED,
        resolution: {
          outcome: {
            case: "expiry",
            value: { reason: "timeout" },
          },
        },
      });
      expect(fixture.repository.beginPromptableManualWorkAttemptIdempotent(
        fixture.request,
        transportTestUid("run", 1496),
        transportTestUid("ask", 1497),
        new Uint8Array(32).fill(0xdd),
        fixture.actor,
      )).toMatchObject({
        case: "denied",
        replayed: true,
        denial: {
          decision: GrantDecision.DENY,
          denyCause: EvaluateGrantResponse_DenyCause.DEFAULT,
        },
      });
      expect(fixture.repository.materializeExpiredGrantPrompts(
        expiresAtDate,
      ).envelopes).toEqual([]);
    } finally {
      fixture.repository.close();
    }
  });

test("materializes due Work Grant prompt expiry during restart recovery", () => {
    const fixture = createExplicitWorkPromptFixture(1490);
    let restarted: DurableSpaceLedgerRepository | undefined;
    try {
      const prompted =
        fixture.repository.beginPromptableManualWorkAttemptIdempotent(
          fixture.request,
          fixture.candidateAttemptUid,
          fixture.candidateAskUid,
          fixture.challengeNonce,
          fixture.actor,
        );
      if (prompted.case !== "prompted") {
        throw new Error("expected Work Grant prompt");
      }
      const expiresAt = prompted.ask.expiresAt!;
      const expiresAtDate = new Date(
        Number(expiresAt.seconds) * 1_000 +
          Math.floor(expiresAt.nanos / 1_000_000),
      );
      fixture.repository.close();
      restarted = new DurableSpaceLedgerRepository(
        fixture.path,
        () => expiresAtDate,
        {
          grantEvaluatorAuthority: fixture.authority,
          grantPromptPolicy: fixture.policy,
        },
      );
      expect(restarted.findAsk(fixture.candidateAskUid)).toMatchObject({
        state: AskState.EXPIRED,
        resolution: {
          outcome: {
            case: "expiry",
            value: { reason: "timeout" },
          },
        },
      });
      restarted.activatePrincipalAuthorizationMirror(
        restarted.principalAuthorizationMirrorHead()!,
      );
      expect(restarted.beginPromptableManualWorkAttemptIdempotent(
        fixture.request,
        transportTestUid("run", 1510),
        transportTestUid("ask", 1511),
        new Uint8Array(32).fill(0xdf),
        fixture.actor,
      )).toMatchObject({
        case: "denied",
        replayed: true,
        denial: {
          decision: GrantDecision.DENY,
          denyCause: EvaluateGrantResponse_DenyCause.DEFAULT,
        },
      });
    } finally {
      restarted?.close();
      try {
        fixture.repository.close();
      } catch {
        // The restart path closes the fixture repository first.
      }
    }
  });

test("replays the winning Grant AnswerAsk and rejects conflicts", () => {
    const fixture = createExplicitWorkPromptFixture(1500);
    try {
      fixture.repository.beginPromptableManualWorkAttemptIdempotent(
        fixture.request,
        fixture.candidateAttemptUid,
        fixture.candidateAskUid,
        fixture.challengeNonce,
        fixture.actor,
      );
      const request = create(AnswerAskRequestSchema, {
        askUid: fixture.candidateAskUid,
        selectedOptionKey: "allow_once",
        idempotencyKey: transportTestUid("idem", 1520),
      });
      const first = fixture.repository.answerGrantAskIdempotent(
        request,
        "unused",
        fixture.ownerActor.principalUid,
        fixture.ownerActor.participantUid,
        undefined,
        undefined,
        FIXED_DATE,
      );
      expect(fixture.repository.replayGrantAskAnswerIdempotent(
        request,
        fixture.ownerActor.principalUid,
      )).toEqual({
        response: first.response,
        envelopes: [],
        grantAuditEnvelopes: [],
        replayed: true,
      });
      expect(fixture.repository.prepareGrantAskAnswerIdempotent(
        request,
        fixture.ownerActor,
        new Date(FIXED_DATE.getTime() + 1),
      )).toMatchObject({
        case: "replayed",
        result: {
          response: first.response,
          envelopes: [],
          grantAuditEnvelopes: [],
          replayed: true,
        },
      });
      const replayed = fixture.repository.answerGrantAskIdempotent(
        request,
        "still-unused",
        fixture.ownerActor.principalUid,
        fixture.ownerActor.participantUid,
        undefined,
        undefined,
        new Date(FIXED_DATE.getTime() + 1),
      );
      expect(replayed).toMatchObject({
        response: first.response,
        envelopes: [],
        grantAuditEnvelopes: [],
        replayed: true,
      });
      expect(() => fixture.repository.answerGrantAskIdempotent(
        create(AnswerAskRequestSchema, {
          ...request,
          selectedOptionKey: "deny_once",
        }),
        "unused",
        fixture.ownerActor.principalUid,
        fixture.ownerActor.participantUid,
        undefined,
        undefined,
        FIXED_DATE,
      )).toThrow("idempotency key conflicts");
      expect(() => fixture.repository.answerGrantAskIdempotent(
        create(AnswerAskRequestSchema, {
          ...request,
          idempotencyKey: transportTestUid("idem", 1521),
        }),
        "unused",
        fixture.ownerActor.principalUid,
        fixture.ownerActor.participantUid,
        undefined,
        undefined,
        FIXED_DATE,
      )).toThrow("Ask is already resolved");
    } finally {
      fixture.repository.close();
    }
  });

test("requires and persists an exactly bound Grant step-up receipt", () => {
    const fixture = createExplicitWorkPromptFixture(
      1510,
      "actorPrompt",
      true,
    );
    const clientUid = transportTestUid("clt", 1530);
    let restarted: DurableSpaceLedgerRepository | undefined;
    try {
      const prompted =
        fixture.repository.beginPromptableManualWorkAttemptIdempotent(
          fixture.request,
          fixture.candidateAttemptUid,
          fixture.candidateAskUid,
          fixture.challengeNonce,
          fixture.actor,
        );
      if (
        prompted.case !== "prompted" ||
        prompted.ask.detail.case !== "approval" ||
        prompted.ask.detail.value.approval.case !== "grant"
      ) {
        throw new Error("expected Grant approval Ask");
      }
      const approval = prompted.ask.detail.value.approval.value;
      const baseRequest = create(AnswerAskRequestSchema, {
        askUid: fixture.candidateAskUid,
        selectedOptionKey: "allow_always",
        idempotencyKey: transportTestUid("idem", 1531),
      });
      expect(() => fixture.repository.answerGrantAskIdempotent(
        baseRequest,
        transportTestUid("grt", 1532),
        fixture.ownerActor.principalUid,
        fixture.ownerActor.participantUid,
        clientUid,
        undefined,
        FIXED_DATE,
      )).toThrow("user-presence evidence is invalid");
      const assertion = create(UserPresenceAssertionSchema, {
        clientUid,
        challengeNonce: approval.challengeNonce,
        approvalDigestSha256: new Uint8Array(32).fill(0x31),
        issuedAt: timestamp(),
        expiresAt: timestamp(60n),
        signature: new Uint8Array(64).fill(0x32),
        approvalKeyFingerprintSha256: new Uint8Array(32).fill(0x33),
      });
      const requestWithProof = (index: number) =>
        create(AnswerAskRequestSchema, {
          askUid: fixture.candidateAskUid,
          selectedOptionKey: "allow_always",
          idempotencyKey: transportTestUid("idem", 1533 + index),
          detail: {
            case: "grant",
            value: { userPresenceAssertion: assertion },
          },
        });
      expect(fixture.repository.prepareGrantAskAnswerIdempotent(
        requestWithProof(99),
        {
          ...fixture.ownerActor,
          clientUid,
        },
        FIXED_DATE,
      )).toMatchObject({
        case: "pending",
        approval,
        selectedOptionKey: "allow_always",
        requiresUserPresence: true,
        userPresenceAssertion: assertion,
        hostUid: fixture.hostUid,
        requiresCandidateGrantUid: true,
      });
      expect(fixture.repository.findAsk(fixture.candidateAskUid)?.state)
        .toBe(AskState.PENDING);
      const receipt: VerifiedGrantApprovalReceipt = {
        approvalDigestSha256: new Uint8Array(32).fill(0x31),
        subjectDigestSha256: grantApprovalSubjectSha256(
          approval,
          "allow_always",
        ),
        challengeNonceSha256: sha256(approval.challengeNonce),
        securityRevisionSha256: new Uint8Array(32).fill(0x34),
        authorizationMethodRef: "spaces.user-presence/approval-key",
        hostUid: fixture.hostUid,
        clientUid,
        principalUid: fixture.ownerActor.principalUid,
        askUid: fixture.candidateAskUid,
        selectedOptionKey: "allow_always",
      };
      const mismatches: VerifiedGrantApprovalReceipt[] = [
        { ...receipt, hostUid: transportTestUid("host", 1550) },
        { ...receipt, clientUid: transportTestUid("clt", 1551) },
        { ...receipt, principalUid: transportTestUid("pri", 1552) },
        { ...receipt, askUid: transportTestUid("ask", 1553) },
        { ...receipt, selectedOptionKey: "deny_always" },
        { ...receipt, effectiveValidForMs: 1 },
        { ...receipt, subjectDigestSha256: new Uint8Array(32).fill(0x35) },
        { ...receipt, approvalDigestSha256: new Uint8Array() },
        { ...receipt, securityRevisionSha256: new Uint8Array() },
        { ...receipt, authorizationMethodRef: " " },
      ];
      const before = fixture.repository.lastSequence(
        fixture.foundation.spaceUid,
      );
      for (const [index, mismatch] of mismatches.entries()) {
        expect(() => fixture.repository.answerGrantAskIdempotent(
          requestWithProof(index),
          transportTestUid("grt", 1560 + index),
          fixture.ownerActor.principalUid,
          fixture.ownerActor.participantUid,
          clientUid,
          mismatch,
          FIXED_DATE,
        )).toThrow("verified Grant approval does not match");
        expect(fixture.repository.findAsk(fixture.candidateAskUid)?.state)
          .toBe(AskState.PENDING);
        expect(fixture.repository.lastSequence(
          fixture.foundation.spaceUid,
        )).toBe(before);
      }
      fixture.repository.answerGrantAskIdempotent(
        requestWithProof(mismatches.length),
        transportTestUid("grt", 1575),
        fixture.ownerActor.principalUid,
        fixture.ownerActor.participantUid,
        clientUid,
        receipt,
        FIXED_DATE,
      );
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
          `SELECT authorization_method_ref,
                  length(authorization_assertion_sha256) AS assertion_length,
                  length(authorization_subject_sha256) AS subject_length,
                  length(authorization_security_revision_sha256) AS revision_length
           FROM grant_prompt_resolutions`,
        ).get()).toEqual({
          authorization_method_ref: receipt.authorizationMethodRef,
          assertion_length: 32,
          subject_length: 32,
          revision_length: 32,
        });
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

test("uses an actor ALLOW_ONCE only for its owner and re-prompts execution", () => {
    const fixture = createExplicitWorkPromptFixture(1525);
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
          idempotencyKey: transportTestUid("idem", 1545),
        }),
        transportTestUid("grt", 1546),
        fixture.ownerActor.principalUid,
        fixture.ownerActor.participantUid,
        undefined,
        undefined,
        FIXED_DATE,
      );
      const secondAskUid = transportTestUid("ask", 1547);
      const retried =
        fixture.repository.beginPromptableManualWorkAttemptIdempotent(
          fixture.request,
          fixture.candidateAttemptUid,
          secondAskUid,
          new Uint8Array(32).fill(0xab),
          fixture.actor,
        );
      expect(retried).toMatchObject({
        case: "prompted",
        replayed: false,
        ask: { askUid: secondAskUid, state: AskState.PENDING },
      });
      expect(fixture.repository.beginPromptableManualWorkAttemptIdempotent(
        fixture.request,
        fixture.candidateAttemptUid,
        transportTestUid("ask", 1551),
        new Uint8Array(32).fill(0xae),
        fixture.actor,
      )).toMatchObject({
        case: "prompted",
        replayed: true,
        ask: { askUid: secondAskUid, state: AskState.PENDING },
        spaceLedgerEnvelopes: [],
        grantAuditEnvelopes: [],
      });
      const database = new Database(fixture.path, {
        readonly: true,
        strict: true,
      });
      try {
        expect(database.query(
          `SELECT evaluation_index, ordinal, subject_kind,
                  ask_uid, once_authorization_sha256 IS NOT NULL AS has_once
           FROM work_start_prompt_evaluations
           ORDER BY evaluation_index, ordinal`,
        ).all()).toEqual([
          {
            evaluation_index: 1,
            ordinal: 1,
            subject_kind: 1,
            ask_uid: fixture.candidateAskUid,
            has_once: 0,
          },
          {
            evaluation_index: 2,
            ordinal: 1,
            subject_kind: 1,
            ask_uid: null,
            has_once: 1,
          },
          {
            evaluation_index: 2,
            ordinal: 2,
            subject_kind: 2,
            ask_uid: secondAskUid,
            has_once: 0,
          },
        ]);
        expect(database.query(
          `SELECT state FROM grant_once_authorizations
           WHERE ask_uid = ?`,
        ).get(fixture.candidateAskUid)).toEqual({ state: 1 });
      } finally {
        database.close(false);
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
      restarted.activatePrincipalAuthorizationMirror(
        restarted.principalAuthorizationMirrorHead()!,
      );
      restarted.answerGrantAskIdempotent(
        create(AnswerAskRequestSchema, {
          askUid: secondAskUid,
          selectedOptionKey: "allow_once",
          idempotencyKey: transportTestUid("idem", 1548),
        }),
        transportTestUid("grt", 1549),
        fixture.ownerActor.principalUid,
        fixture.ownerActor.participantUid,
        undefined,
        undefined,
        FIXED_DATE,
      );
      expect(restarted.beginPromptableManualWorkAttemptIdempotent(
        fixture.request,
        fixture.candidateAttemptUid,
        transportTestUid("ask", 1550),
        new Uint8Array(32).fill(0xac),
        fixture.actor,
      )).toMatchObject({
        case: "started",
        result: {
          replayed: false,
          response: {
            workAttempt: {
              workAttemptUid: fixture.candidateAttemptUid,
            },
          },
        },
      });
      restarted.close();
      const finalRestart = new DurableSpaceLedgerRepository(
        fixture.path,
        () => FIXED_DATE,
        {
          grantEvaluatorAuthority: fixture.authority,
          grantPromptPolicy: fixture.policy,
        },
      );
      const finalDatabase = new Database(fixture.path, {
        readonly: true,
        strict: true,
      });
      try {
        expect(finalDatabase.query(
          `SELECT state, consumed_work_attempt_uid
           FROM grant_once_authorizations ORDER BY ask_uid`,
        ).all()).toEqual([
          {
            state: 2,
            consumed_work_attempt_uid: fixture.candidateAttemptUid,
          },
          {
            state: 2,
            consumed_work_attempt_uid: fixture.candidateAttemptUid,
          },
        ]);
        expect(finalDatabase.query(
          `SELECT evidence_version,
                  actor_once_authorization_sha256 IS NOT NULL AS actor_once,
                  execution_once_authorization_sha256 IS NOT NULL AS execution_once
           FROM work_start_eligibility`,
        ).get()).toEqual({
          evidence_version: 3,
          actor_once: 1,
          execution_once: 1,
        });
      } finally {
        finalDatabase.close(false);
        finalRestart.close();
      }
    } finally {
      try {
        fixture.repository.close();
      } catch {
        // A successful restart closes the original connection first.
      }
    }
  });
});
