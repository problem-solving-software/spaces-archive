import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  create,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  AnswerCommitMode,
  AskKind,
  AskState,
  GrantDecision,
  GrantLevel,
  GrantScopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  CreateGrantRequestSchema,
  RevokeGrantRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/grant_service_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  FIXED_DATE,
  createExplicitWorkPromptFixture,
  timestamp,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("serves validated current Grants and H2-stable bounded Grant pages", () => {
    const fixture = createExplicitWorkPromptFixture(1_840);
    try {
      expect(fixture.repository.maxGrantPageSize()).toBe(1_000);
      const first = fixture.repository.listGrantPage({
        decisions: [
          GrantDecision.ALLOW,
          GrantDecision.PROMPT,
          GrantDecision.DENY,
        ],
        includeRevoked: false,
        limit: 1,
        spaceUid: fixture.item.spaceUid,
      });
      expect(first).toMatchObject({
        snapshotSequence: 1n,
        grants: [{
          capability: "profile.work/1",
          decision: GrantDecision.PROMPT,
          scope: {
            scope: { case: "spaceUid", value: fixture.item.spaceUid },
          },
        }],
      });
      expect(first.next).toBeUndefined();
      expect(
        fixture.repository.findGrant(first.grants[0]!.grantUid),
      ).toEqual(first.grants[0]);

      const secondGrantUid = transportTestUid("grt", 1_880);
      fixture.repository.createGrantIdempotent(
        create(CreateGrantRequestSchema, {
          capability: "profile.work/1",
          level: GrantLevel.EXECUTE,
          decision: GrantDecision.DENY,
          principalUid: fixture.actor.principalUid,
          participantUid: fixture.actor.participantUid,
          scope: create(GrantScopeSchema, {
            scope: { case: "spaceUid", value: fixture.item.spaceUid },
          }),
          reason: "H2 Grant page test",
          idempotencyKey: transportTestUid("idem", 1_881),
        }),
        secondGrantUid,
        fixture.ownerActor,
        FIXED_DATE,
      );
      const pageOne = fixture.repository.listGrantPage({
        decisions: [
          GrantDecision.ALLOW,
          GrantDecision.PROMPT,
          GrantDecision.DENY,
        ],
        includeRevoked: false,
        limit: 1,
        spaceUid: fixture.item.spaceUid,
      });
      expect(pageOne).toMatchObject({
        snapshotSequence: 2n,
        grants: [{ decision: GrantDecision.PROMPT }],
        next: {
          createdAuditSequence: 1n,
          grantUid: pageOne.grants[0]!.grantUid,
        },
      });

      fixture.repository.createGrantIdempotent(
        create(CreateGrantRequestSchema, {
          capability: "profile.work/1",
          level: GrantLevel.EXECUTE,
          decision: GrantDecision.DENY,
          principalUid: fixture.actor.principalUid,
          participantUid: fixture.actor.participantUid,
          scope: create(GrantScopeSchema, {
            scope: { case: "spaceUid", value: fixture.item.spaceUid },
          }),
          expiresAt: timestamp(1_000n),
          reason: "H2 Grant page update",
          idempotencyKey: transportTestUid("idem", 1_882),
        }),
        transportTestUid("grt", 1_883),
        fixture.ownerActor,
        FIXED_DATE,
      );
      const pageTwo = fixture.repository.listGrantPage({
        decisions: [
          GrantDecision.ALLOW,
          GrantDecision.PROMPT,
          GrantDecision.DENY,
        ],
        includeRevoked: false,
        limit: 1,
        spaceUid: fixture.item.spaceUid,
        snapshotSequence: pageOne.snapshotSequence,
        after: pageOne.next!,
      });
      expect(pageTwo).toMatchObject({
        snapshotSequence: 2n,
        grants: [{
          grantUid: secondGrantUid,
          decision: GrantDecision.DENY,
        }],
      });
      expect(pageTwo.grants[0]!.expiresAt).toBeUndefined();
      expect(fixture.repository.findGrant(secondGrantUid)?.expiresAt)
        .toEqual(timestamp(1_000n));
      const reopened = new DurableSpaceLedgerRepository(
        fixture.path,
        () => FIXED_DATE,
        {
          grantEvaluatorAuthority: fixture.authority,
          grantPromptPolicy: fixture.policy,
        },
      );
      try {
        expect(reopened.listGrantPage({
          decisions: [
            GrantDecision.ALLOW,
            GrantDecision.PROMPT,
            GrantDecision.DENY,
          ],
          includeRevoked: false,
          limit: 1,
          spaceUid: fixture.item.spaceUid,
          snapshotSequence: pageOne.snapshotSequence,
          after: pageOne.next!,
        }).grants[0]?.expiresAt).toBeUndefined();
      } finally {
        reopened.close();
      }
      expect(
        fixture.repository.listGrantPage({
          decisions: [GrantDecision.DENY],
          includeRevoked: false,
          limit: 10,
          spaceUid: fixture.item.spaceUid,
        }).grants.map((grant) => grant.grantUid),
      ).toEqual([secondGrantUid]);
    } finally {
      fixture.repository.close();
    }
  });

test("pins the schema-v68 Grant list order index", () => {
    const fixture = createExplicitWorkPromptFixture(1_890);
    fixture.repository.close();
    const database = new Database(fixture.path, { strict: true });
    try {
      database.exec(`
        DROP INDEX grants_list_order;
        CREATE INDEX grants_list_order
          ON grants(created_audit_seq DESC, grant_uid);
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
    ).toThrow("Grant list order index is invalid");
  });

test("atomically revokes one live Grant and exactly replays its tombstone", () => {
    const fixture = createExplicitWorkPromptFixture(1_895);
    const grantUid = transportTestUid("grt", 1_926);
    const request = create(RevokeGrantRequestSchema, {
      grantUid,
      idempotencyKey: transportTestUid("idem", 1_927),
    });
    const forceAt = create(TimestampSchema, {
      seconds: BigInt(Math.floor(FIXED_DATE.getTime() / 1_000) + 5),
    });
    try {
      const before = fixture.repository.grantAuditStreamBoundary(
        fixture.hostUid,
      ).lastSequence;
      const revoked = fixture.repository.revokeGrantIdempotent(
        request,
        fixture.ownerActor,
        forceAt,
        FIXED_DATE,
      );
      expect(revoked).toMatchObject({
        replayed: false,
        response: {
          grant: {
            grantUid,
            revokedByPrincipalUid: fixture.ownerActor.principalUid,
          },
        },
        leaseCutoffs: [],
        recoverySuccessorCutoffs: [],
        pendingGenerationTeardowns: [],
      });
      expect(revoked.response.grant?.revokedAt).toBeDefined();
      expect(revoked.grantAuditEnvelopes).toHaveLength(1);
      expect(fixture.repository.grantAuditStreamBoundary(
        fixture.hostUid,
      ).lastSequence).toBe(before + 1n);

      const replay = fixture.repository.revokeGrantIdempotent(
        request,
        fixture.ownerActor,
        forceAt,
        FIXED_DATE,
      );
      expect(replay).toMatchObject({
        replayed: true,
        grantAuditEnvelopes: [],
        leaseCutoffs: [],
      });
      expect(replay.response).toEqual(revoked.response);
      expect(fixture.repository.grantAuditStreamBoundary(
        fixture.hostUid,
      ).lastSequence).toBe(before + 1n);

      const terminalReplay = fixture.repository.revokeGrantIdempotent(
        create(RevokeGrantRequestSchema, {
          grantUid,
          idempotencyKey: transportTestUid("idem", 1_928),
        }),
        fixture.ownerActor,
        forceAt,
        FIXED_DATE,
      );
      expect(terminalReplay).toMatchObject({
        replayed: false,
        grantAuditEnvelopes: [],
        leaseCutoffs: [],
        response: { grant: { grantUid } },
      });
      expect(terminalReplay.response).toEqual(revoked.response);
      expect(fixture.repository.grantAuditStreamBoundary(
        fixture.hostUid,
      ).lastSequence).toBe(before + 1n);

      const database = new Database(fixture.path, {
        readonly: true,
        strict: true,
      });
      try {
        expect(database.query(
          `SELECT lease_count, actor_principal_uid, actor_participant_uid
           FROM grant_revocation_batches WHERE grant_uid = ?`,
        ).get(grantUid)).toEqual({
          lease_count: 0,
          actor_principal_uid: fixture.ownerActor.principalUid,
          actor_participant_uid: fixture.ownerActor.participantUid,
        });
      } finally {
        database.close(false);
      }
    } finally {
      fixture.repository.close();
    }
  });

test("Grant expiry wins RevokeGrant equality without a revocation batch", () => {
    const fixture = createExplicitWorkPromptFixture(1_930);
    const grantUid = transportTestUid("grt", 1_960);
    try {
      fixture.repository.createGrantIdempotent(
        create(CreateGrantRequestSchema, {
          capability: "profile.work/1",
          level: GrantLevel.READ,
          decision: GrantDecision.ALLOW,
          principalUid: fixture.actor.principalUid,
          participantUid: fixture.actor.participantUid,
          scope: create(GrantScopeSchema, {
            scope: { case: "hostWide", value: true },
          }),
          expiresAt: create(TimestampSchema, {
            seconds: BigInt(Math.floor(FIXED_DATE.getTime() / 1_000)),
          }),
          reason: "Equality expiry",
          idempotencyKey: transportTestUid("idem", 1_961),
        }),
        grantUid,
        fixture.ownerActor,
        FIXED_DATE,
      );
      const before = fixture.repository.grantAuditStreamBoundary(
        fixture.hostUid,
      ).lastSequence;
      const result = fixture.repository.revokeGrantIdempotent(
        create(RevokeGrantRequestSchema, {
          grantUid,
          idempotencyKey: transportTestUid("idem", 1_962),
        }),
        fixture.ownerActor,
        create(TimestampSchema, {
          seconds: BigInt(Math.floor(FIXED_DATE.getTime() / 1_000) + 5),
        }),
        FIXED_DATE,
      );
      expect(result).toMatchObject({
        replayed: false,
        grantAuditEnvelopes: [],
        response: { grant: { grantUid } },
        leaseCutoffs: [],
      });
      expect(result.response.grant?.revokedAt).toBeUndefined();
      expect(fixture.repository.grantAuditStreamBoundary(
        fixture.hostUid,
      ).lastSequence).toBe(before);
      const database = new Database(fixture.path, {
        readonly: true,
        strict: true,
      });
      try {
        expect(database.query(
          `SELECT terminal_kind FROM grants WHERE grant_uid = ?`,
        ).get(grantUid)).toEqual({ terminal_kind: 2 });
        expect(database.query(
          `SELECT 1 FROM grant_revocation_batches WHERE grant_uid = ?`,
        ).get(grantUid)).toBeNull();
        expect(database.query(
          `SELECT batch.lease_count
           FROM grant_expiry_batches AS batch
           JOIN grant_expiry_batch_grants AS expired
             ON expired.batch_seq = batch.batch_seq
           WHERE expired.grant_uid = ?`,
        ).get(grantUid)).toEqual({ lease_count: 0 });
      } finally {
        database.close(false);
      }
    } finally {
      fixture.repository.close();
    }
  });

test("pins the schema-v70 Grant revocation journals", () => {
    const fixture = createExplicitWorkPromptFixture(1_965);
    fixture.repository.close();
    const database = new Database(fixture.path, { strict: true });
    try {
      database.exec("DROP TRIGGER grant_revocation_batches_update");
    } finally {
      database.close(false);
    }
    expect(() => new DurableSpaceLedgerRepository(
      fixture.path,
      () => FIXED_DATE,
      {
        grantEvaluatorAuthority: fixture.authority,
        grantPromptPolicy: fixture.policy,
      },
    )).toThrow("Grant revocation journal schema is invalid");
  });

test("pins the schema-v71 Grant expiry journals", () => {
    const fixture = createExplicitWorkPromptFixture(1_966);
    fixture.repository.close();
    const database = new Database(fixture.path, { strict: true });
    try {
      database.exec("DROP TRIGGER grant_expiry_lease_causes_update");
    } finally {
      database.close(false);
    }
    expect(() => new DurableSpaceLedgerRepository(
      fixture.path,
      () => FIXED_DATE,
      {
        grantEvaluatorAuthority: fixture.authority,
        grantPromptPolicy: fixture.policy,
      },
    )).toThrow("Grant expiry journal schema is invalid");
  });

test("privately raises one atomic failed-pending Work Grant prompt", () => {
    const fixture = createExplicitWorkPromptFixture(850);
    let originalOpen = true;
    let restarted: DurableSpaceLedgerRepository | undefined;
    try {
      const beforeBoard = fixture.repository.boardStreamBoundary(
        fixture.item.spaceUid,
      ).lastSequence;
      const beforeAttention = fixture.repository.attentionSequence();
      const prompted =
        fixture.repository.beginPromptableManualWorkAttemptIdempotent(
          fixture.request,
          fixture.candidateAttemptUid,
          fixture.candidateAskUid,
          fixture.challengeNonce,
          fixture.actor,
        );
      expect(prompted).toMatchObject({
        case: "prompted",
        replayed: false,
        denial: {
          decision: GrantDecision.PROMPT,
          askUid: fixture.candidateAskUid,
        },
        error: {
          code: ErrorCode.PERMISSION_DENIED,
          retryable: true,
        },
        ask: {
          askUid: fixture.candidateAskUid,
          spaceUid: fixture.item.spaceUid,
          threadUid: fixture.item.threadUid,
          askingParticipantUid: transportTestUid("prt", 862),
          kind: AskKind.APPROVAL,
          state: AskState.PENDING,
          commitMode: AnswerCommitMode.FORK_RESUME,
          allowsFreeText: false,
        },
      });
      if (prompted.case !== "prompted") {
        throw new Error("expected prompted Work Start");
      }
      expect(prompted.spaceLedgerEnvelopes).toHaveLength(1);
      expect(prompted.grantAuditEnvelopes).toHaveLength(1);
      expect(prompted.attentionSequence).toBe(beforeAttention + 1n);
      expect(fixture.repository.boardStreamBoundary(
        fixture.item.spaceUid,
      ).lastSequence).toBe(beforeBoard);
      expect(fixture.repository.findWorkItem(fixture.item.workItemUid))
        .toEqual(fixture.item);
      expect(prompted.ask.options.map((option) => option.optionKey)).toEqual([
        "allow_once",
        "allow_time_window",
        "allow_always",
        "deny_once",
        "deny_always",
      ]);
      expect(
        prompted.ask.detail.case === "approval" &&
          prompted.ask.detail.value.approval.case === "grant"
          ? prompted.ask.detail.value.approval.value.challengeNonce
          : undefined,
      ).toEqual(fixture.challengeNonce);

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
          "SELECT COUNT(*) AS count FROM grant_prompt_asks",
        ).get()).toEqual({ count: 1 });
        expect(database.query(
          "SELECT COUNT(*) AS count FROM work_start_prompt_actions",
        ).get()).toEqual({ count: 1 });
        expect(database.query(
          "SELECT COUNT(*) AS count FROM work_start_prompt_evaluations",
        ).get()).toEqual({ count: 1 });
        expect(database.query(
          `SELECT ordinal, subject_kind, ask_uid IS NOT NULL AS has_ask,
                  evaluation_audit_seq IS NOT NULL AS has_audit,
                  denial IS NOT NULL AS has_denial,
                  error IS NOT NULL AS has_error
           FROM work_start_prompt_evaluations`,
        ).get()).toEqual({
          ordinal: 1,
          subject_kind: 1,
          has_ask: 1,
          has_audit: 1,
          has_denial: 1,
          has_error: 1,
        });
      } finally {
        database.close(false);
      }

      const replay =
        fixture.repository.beginPromptableManualWorkAttemptIdempotent(
          fixture.request,
          transportTestUid("run", 887),
          "unused replay candidate",
          new Uint8Array(),
          fixture.actor,
        );
      expect(replay).toMatchObject({
        case: "prompted",
        replayed: true,
        ask: { askUid: fixture.candidateAskUid },
        spaceLedgerEnvelopes: [],
        grantAuditEnvelopes: [],
      });
      expect(fixture.repository.attentionSequence())
        .toBe(beforeAttention + 1n);
      fixture.repository.close();
      originalOpen = false;
      restarted = new DurableSpaceLedgerRepository(
        fixture.path,
        () => FIXED_DATE,
        {
          grantEvaluatorAuthority: fixture.authority,
          grantPromptPolicy: fixture.policy,
        },
      );
      expect(restarted.principalAuthorizationReady()).toBe(false);
      expect(restarted.beginPromptableManualWorkAttemptIdempotent(
        fixture.request,
        transportTestUid("run", 889),
        transportTestUid("ask", 890),
        new Uint8Array(32).fill(0xef),
        fixture.actor,
      )).toMatchObject({
        case: "prompted",
        replayed: true,
        ask: { askUid: fixture.candidateAskUid },
        spaceLedgerEnvelopes: [],
        grantAuditEnvelopes: [],
      });
    } finally {
      restarted?.close();
      if (originalOpen) fixture.repository.close();
    }
  });

test("records actor ALLOW then execution PROMPT as ordered stages", () => {
    const fixture = createExplicitWorkPromptFixture(900, "executionPrompt");
    try {
      const prompted =
        fixture.repository.beginPromptableManualWorkAttemptIdempotent(
          fixture.request,
          fixture.candidateAttemptUid,
          fixture.candidateAskUid,
          fixture.challengeNonce,
          fixture.actor,
        );
      expect(prompted).toMatchObject({
        case: "prompted",
        denial: {
          decision: GrantDecision.PROMPT,
          askUid: fixture.candidateAskUid,
        },
      });
      const database = new Database(fixture.path, {
        readonly: true,
        strict: true,
      });
      try {
        expect(database.query(
          `SELECT ordinal, subject_kind, ask_uid IS NOT NULL AS has_ask,
                  evaluation_audit_seq IS NOT NULL AS has_audit,
                  denial IS NOT NULL AS has_denial,
                  error IS NOT NULL AS has_error
           FROM work_start_prompt_evaluations ORDER BY ordinal`,
        ).all()).toEqual([
          {
            ordinal: 1,
            subject_kind: 1,
            has_ask: 0,
            has_audit: 0,
            has_denial: 0,
            has_error: 0,
          },
          {
            ordinal: 2,
            subject_kind: 2,
            has_ask: 1,
            has_audit: 1,
            has_denial: 1,
            has_error: 1,
          },
        ]);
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
      restarted.close();
    } finally {
      try {
        fixture.repository.close();
      } catch {
        // The restart assertion closes the original repository first.
      }
    }
  });
});
