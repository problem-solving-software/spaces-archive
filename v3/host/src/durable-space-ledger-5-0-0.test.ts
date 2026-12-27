import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
} from "@bufbuild/protobuf";
import {
  EvaluateGrantResponse_DenyCause,
  GrantDecision,
  GrantLevel,
  TextPartSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  ErrorCode,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  WorkAttemptState,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  CancelWorkItemRequestSchema,
  CreateWorkItemRequestSchema,
  ListWorkAttemptsResponseSchema,
  ListWorkItemsResponseSchema,
  ListWorkSnapshotResponseSchema,
  StartWorkItemRequestSchema,
  UpdateWorkItemRequestSchema,
  WorkSnapshotRowSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  DurableBoardEventFrameCapacityError,
  DurableSpaceLedgerRepository,
  DurableWorkResponseFrameCapacityError,
} from "./durable-space-ledger.ts";
import {
  protoJsonSuccessResponseFrameByteLength,
  protoJsonStreamEventFrameByteLength,
} from "./proto-json-frame-codec.ts";
import {
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  MAXIMUM_WORK_PAGE_CURSOR_TOKEN,
} from "./work-page-cursor.ts";
import {
  FIXED_DATE,
  createExplicitWorkPromptFixture,
  createTypedWorkFoundation,
  databasePath,
  manualWorkRequest,
  principalAuthorizationChange,
  tamperImmutableRow,
  workGrantAuthority,
} from "./durable-space-ledger-helpers.ts";

describe("DurableSpaceLedgerRepository", () => {
test("rejects a tampered consumed-token eligibility backlink on restart", () => {
    const fixture = createExplicitWorkPromptFixture(
      1190,
      "executionPrompt",
    );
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
        idempotencyKey: transportTestUid("idem", 1210),
      }),
      transportTestUid("grt", 1211),
      fixture.ownerActor.principalUid,
      fixture.ownerActor.participantUid,
      undefined,
      undefined,
      FIXED_DATE,
    );
    fixture.repository.beginPromptableManualWorkAttemptIdempotent(
      fixture.request,
      fixture.candidateAttemptUid,
      transportTestUid("ask", 1212),
      new Uint8Array(32).fill(0xd2),
      fixture.actor,
    );
    fixture.repository.close();
    tamperImmutableRow(
      fixture.path,
      "grant_once_authorizations_state_update",
      `UPDATE grant_once_authorizations
       SET consumed_eligibility_sha256 = zeroblob(32)`,
    );
    expect(() => new DurableSpaceLedgerRepository(
      fixture.path,
      () => FIXED_DATE,
      {
        grantEvaluatorAuthority: fixture.authority,
        grantPromptPolicy: fixture.policy,
      },
    )).toThrow("stored Work start eligibility evidence is invalid");
  });

test("rejects tampered pending Work prompt evaluation on restart", () => {
    const fixture = createExplicitWorkPromptFixture(1100);
    fixture.repository.beginPromptableManualWorkAttemptIdempotent(
      fixture.request,
      fixture.candidateAttemptUid,
      fixture.candidateAskUid,
      fixture.challengeNonce,
      fixture.actor,
    );
    fixture.repository.close();

    const database = new Database(fixture.path, { strict: true });
    database.exec(`
      DROP TRIGGER work_start_prompt_evaluations_update;
      UPDATE work_start_prompt_evaluations
      SET response_sha256 = zeroblob(32);
      CREATE TRIGGER work_start_prompt_evaluations_update
      BEFORE UPDATE ON work_start_prompt_evaluations BEGIN
        SELECT RAISE(ABORT, 'Work Start prompt evaluation is immutable');
      END
    `);
    database.close(false);
    expect(() =>
      new DurableSpaceLedgerRepository(
        fixture.path,
        () => FIXED_DATE,
        {
          grantEvaluatorAuthority: fixture.authority,
          grantPromptPolicy: fixture.policy,
        },
      )
    ).toThrow("stored Work prompt evaluation is invalid");
  });

test("rejects fabricated Work prompt retry fields on restart", () => {
    const fixture = createExplicitWorkPromptFixture(1101);
    fixture.repository.beginPromptableManualWorkAttemptIdempotent(
      fixture.request,
      fixture.candidateAttemptUid,
      fixture.candidateAskUid,
      fixture.challengeNonce,
      fixture.actor,
    );
    fixture.repository.close();

    const database = new Database(fixture.path, { strict: true });
    database.exec(`
      DROP TRIGGER work_start_prompt_evaluations_update;
      UPDATE work_start_prompt_evaluations
      SET evaluation_index = 2,
          once_authorization_sha256 = CASE
            WHEN ask_uid IS NULL THEN zeroblob(32)
            ELSE NULL
          END;
      CREATE TRIGGER work_start_prompt_evaluations_update
      BEFORE UPDATE ON work_start_prompt_evaluations BEGIN
        SELECT RAISE(ABORT, 'Work Start prompt evaluation is immutable');
      END
    `);
    database.close(false);
    expect(() =>
      new DurableSpaceLedgerRepository(
        fixture.path,
        () => FIXED_DATE,
        {
          grantEvaluatorAuthority: fixture.authority,
          grantPromptPolicy: fixture.policy,
        },
      )
    ).toThrow("pending Work prompt coverage is incomplete");
  });

test("hard-blocked Work admission fails closed before attempt truth", () => {
    const path = databasePath();
    const offset = 740;
    const ownerPrincipalUid = transportTestUid("pri", offset);
    const authority = workGrantAuthority(ownerPrincipalUid);
    authority.securityProfile.hardBlockedCapabilities = ["profile.work/1"];
    let repository = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      { grantEvaluatorAuthority: authority },
    );
    try {
      const ownerAuthorization = principalAuthorizationChange({
        seq: 1,
        hostUid: transportTestUid("host", offset),
        principalUid: ownerPrincipalUid,
        localOwner: true,
      });
      repository.activatePrincipalAuthorizationMirror(
        repository.applyPrincipalAuthorizationChanges([
          ownerAuthorization,
        ])!,
      );
      const foundation = createTypedWorkFoundation(repository, offset);
      const actor = {
        principalUid: foundation.principalUid,
        participantUid: foundation.participantUid,
      };
      const item = repository.createWorkItemFoundationIdempotent(
        manualWorkRequest(
          foundation,
          transportTestUid("idem", offset + 10),
        ),
        transportTestUid("wrk", offset + 11),
        actor,
        actor,
        FIXED_DATE,
      ).response.workItem!;
      const request = create(StartWorkItemRequestSchema, {
        workItemUid: item.workItemUid,
        idempotencyKey: transportTestUid("idem", offset + 12),
        expectedRevisionCount: item.revisionCount,
      });
      const denied = repository.beginEligibleManualWorkAttemptIdempotent(
        request,
        transportTestUid("run", offset + 13),
        actor,
      );
      expect(denied).toMatchObject({
        case: "denied",
        replayed: false,
        error: { code: ErrorCode.PERMISSION_DENIED },
        denial: {
          decision: GrantDecision.DENY,
          denyCause: EvaluateGrantResponse_DenyCause.HARD_BLOCKED,
        },
      });
      if (denied.case !== "denied") {
        throw new Error("expected Work Start denial");
      }
      expect(denied.grantAuditEnvelopes).toHaveLength(1);
      expect(denied.grantAuditEnvelopes[0]).toMatchObject({
        stream: {
          scopeUid: ownerAuthorization.hostUid,
          kind: StreamKind.GRANT_AUDIT,
        },
        seq: 1n,
        participantUid: actor.participantUid,
        event: {
          case: "grantAudit",
          value: {
            kind: {
              case: "evaluationDenied",
              value: {
                context: {
                  principalUid: actor.principalUid,
                  participantUid: actor.participantUid,
                  capability: "profile.work/1",
                  level: GrantLevel.EXECUTE,
                  spaceUid: foundation.spaceUid,
                },
                denyCause: EvaluateGrantResponse_DenyCause.HARD_BLOCKED,
              },
            },
          },
        },
      });
      expect(repository.beginEligibleManualWorkAttemptIdempotent(
        request,
        transportTestUid("run", offset + 14),
        actor,
      )).toMatchObject({
        case: "denied",
        replayed: true,
        grantAuditEnvelopes: [],
      });
      expect(repository.findWorkItem(item.workItemUid)).toEqual(item);
      expect(repository.boardStreamBoundary(foundation.spaceUid).lastSequence)
        .toBe(1n);
      const database = new Database(path, { readonly: true, strict: true });
      try {
        expect(
          database.query(
            "SELECT COUNT(*) AS count FROM work_start_eligibility",
          ).get(),
        ).toEqual({ count: 0 });
        expect(database.query(
          "SELECT COUNT(*) AS count FROM work_start_denials",
        ).get()).toEqual({ count: 1 });
        expect(database.query(
          "SELECT COUNT(*) AS count FROM grant_audit_records",
        ).get()).toEqual({ count: 1 });
      } finally {
        database.close(false);
      }
      repository.close();
      repository = new DurableSpaceLedgerRepository(
        path,
        () => FIXED_DATE,
        { grantEvaluatorAuthority: authority },
      );
      expect(repository.principalAuthorizationReady()).toBe(false);
      expect(repository.beginEligibleManualWorkAttemptIdempotent(
        request,
        transportTestUid("run", offset + 15),
        actor,
      )).toMatchObject({
        case: "denied",
        replayed: true,
        grantAuditEnvelopes: [],
      });
      expect(() =>
        repository.beginEligibleManualWorkAttemptIdempotent(
          create(StartWorkItemRequestSchema, {
            ...request,
            expectedRevisionCount: request.expectedRevisionCount + 1n,
          }),
          transportTestUid("run", offset + 16),
          actor,
        )
      ).toThrow("idempotency key conflicts");
      const replayDatabase = new Database(path, {
        readonly: true,
        strict: true,
      });
      try {
        expect(replayDatabase.query(
          "SELECT COUNT(*) AS count FROM grant_audit_records",
        ).get()).toEqual({ count: 1 });
      } finally {
        replayDatabase.close(false);
      }
    } finally {
      repository.close();
    }
  });

test("fresh non-owner Work journals denial without Work or Board mutation", () => {
    for (const disabled of [false, true]) {
      const offset = disabled ? 790 : 780;
      const path = databasePath();
      const ownerPrincipalUid = transportTestUid("pri", offset + 20);
      const actorPrincipalUid = transportTestUid("pri", offset);
      const authority = workGrantAuthority(ownerPrincipalUid);
      const repository = new DurableSpaceLedgerRepository(
        path,
        () => FIXED_DATE,
        { grantEvaluatorAuthority: authority },
      );
      try {
        const owner = principalAuthorizationChange({
          seq: 1,
          hostUid: transportTestUid("host", offset),
          principalUid: ownerPrincipalUid,
          localOwner: true,
        });
        const actorCreated = principalAuthorizationChange({
          seq: 2,
          hostUid: owner.hostUid,
          principalUid: actorPrincipalUid,
          previousDigestSha256: owner.rowDigestSha256,
        });
        const changes = [owner, actorCreated];
        if (disabled) {
          changes.push(principalAuthorizationChange({
            seq: 3,
            hostUid: owner.hostUid,
            principalUid: actorPrincipalUid,
            disabledAt: new Date(FIXED_DATE.getTime() + 3),
            previousDigestSha256: actorCreated.rowDigestSha256,
          }));
        }
        repository.activatePrincipalAuthorizationMirror(
          repository.applyPrincipalAuthorizationChanges(changes)!,
        );
        const foundation = createTypedWorkFoundation(repository, offset);
        const actor = {
          principalUid: foundation.principalUid,
          participantUid: foundation.participantUid,
        };
        const item = repository.createWorkItemFoundationIdempotent(
          manualWorkRequest(
            foundation,
            transportTestUid("idem", offset + 10),
          ),
          transportTestUid("wrk", offset + 11),
          actor,
          actor,
          FIXED_DATE,
        ).response.workItem!;
        const denied = repository.beginEligibleManualWorkAttemptIdempotent(
          create(StartWorkItemRequestSchema, {
            workItemUid: item.workItemUid,
            idempotencyKey: transportTestUid("idem", offset + 12),
            expectedRevisionCount: item.revisionCount,
          }),
          transportTestUid("run", offset + 13),
          actor,
        );
        expect(denied).toMatchObject({
          case: "denied",
          replayed: false,
          denial: {
            decision: GrantDecision.DENY,
            denyCause: EvaluateGrantResponse_DenyCause.DEFAULT,
          },
        });
        expect(repository.findWorkItem(item.workItemUid)).toEqual(item);
        expect(repository.boardStreamBoundary(foundation.spaceUid).lastSequence)
          .toBe(1n);
        const database = new Database(path, { readonly: true, strict: true });
        try {
          expect(database.query(
            "SELECT COUNT(*) AS count FROM work_attempts",
          ).get()).toEqual({ count: 0 });
          expect(database.query(
            "SELECT COUNT(*) AS count FROM work_start_eligibility",
          ).get()).toEqual({ count: 0 });
          expect(database.query(
            "SELECT COUNT(*) AS count FROM work_start_denials",
          ).get()).toEqual({ count: 1 });
          expect(database.query(
            "SELECT COUNT(*) AS count FROM grant_audit_records",
          ).get()).toEqual({ count: 1 });
        } finally {
          database.close(false);
        }
      } finally {
        repository.close();
      }
    }
  });

test("admits only lifecycle-safe Board frames and rolls oversized replacements back", () => {
    const repository = new DurableSpaceLedgerRepository(
      databasePath(),
      () => FIXED_DATE,
      { boardEventMaxFrameBytes: 4_096 },
    );
    try {
      const foundation = createTypedWorkFoundation(repository, 705);
      const actor = {
        principalUid: foundation.principalUid,
        participantUid: foundation.participantUid,
      };
      const createRequest = manualWorkRequest(
        foundation,
        transportTestUid("idem", 706),
      );
      createRequest.workItem!.promptParts[0]!.part = {
        case: "text",
        value: create(TextPartSchema, {
          text: "<>&\"\\\n🙂".repeat(2_000),
        }),
      };
      const commits: Array<[bigint, bigint]> = [];
      repository.observeBoardCommits((commit) => {
        commits.push([commit.firstSequence, commit.lastSequence]);
      });
      expect(() =>
        repository.createWorkItemFoundationIdempotent(
          createRequest,
          transportTestUid("wrk", 707),
          actor,
          actor,
          FIXED_DATE,
        )
      ).toThrow(DurableWorkResponseFrameCapacityError);
      expect(repository.findWorkItem(transportTestUid("wrk", 707)))
        .toBeUndefined();
      expect(repository.boardStreamBoundary(foundation.spaceUid).lastSequence)
        .toBe(0n);
      expect(commits).toEqual([]);

      createRequest.workItem!.promptParts[0]!.part = {
        case: "text",
        value: create(TextPartSchema, { text: "Fits the lifecycle reserve." }),
      };
      const created = repository.createWorkItemFoundationIdempotent(
        createRequest,
        transportTestUid("wrk", 707),
        actor,
        actor,
        FIXED_DATE,
      ).response.workItem!;
      const updateRequest = create(UpdateWorkItemRequestSchema, {
        workItemUid: created.workItemUid,
        workItem: clone(CreateWorkItemRequestSchema, createRequest).workItem,
        idempotencyKey: transportTestUid("idem", 708),
        expectedRevisionCount: 1n,
      });
      updateRequest.workItem!.title = "🙂".repeat(4_000);
      expect(() =>
        repository.updateWorkItemFoundationIdempotent(
          updateRequest,
          actor,
          FIXED_DATE,
        )
      ).toThrow(DurableWorkResponseFrameCapacityError);
      expect(repository.findWorkItem(created.workItemUid)).toEqual(created);
      expect(repository.boardStreamBoundary(foundation.spaceUid).lastSequence)
        .toBe(1n);
      expect(commits).toEqual([[1n, 1n]]);

      updateRequest.workItem!.title = "Lifecycle-safe replacement";
      const updated = repository.updateWorkItemFoundationIdempotent(
        updateRequest,
        actor,
        FIXED_DATE,
      ).response.workItem!;
      const started = repository.beginInitialWorkAttemptFoundationIdempotent(
        create(StartWorkItemRequestSchema, {
          workItemUid: updated.workItemUid,
          idempotencyKey: transportTestUid("idem", 709),
          expectedRevisionCount: 2n,
        }),
        transportTestUid("run", 710),
        actor,
        FIXED_DATE,
      );
      repository.cancelWorkItemFoundationIdempotent(
        create(CancelWorkItemRequestSchema, {
          workItemUid: updated.workItemUid,
          idempotencyKey: transportTestUid("idem", 711),
          expectedRevisionCount: 3n,
        }),
        actor,
        FIXED_DATE,
      );
      expect(started.response.workAttempt?.state)
        .toBe(WorkAttemptState.PENDING);
      expect(
        repository.replayBoardPage(foundation.spaceUid, 1n, 10)
          .every((envelope) =>
            protoJsonStreamEventFrameByteLength(envelope) <= 4_096
          ),
      ).toBe(true);
      expect(repository.boardStreamBoundary(foundation.spaceUid).lastSequence)
        .toBe(6n);
    } finally {
      repository.close();
    }
  });

test("audits retained Board and Work response capacity at the exact boundary", () => {
    const path = databasePath();
    expect(() =>
      new DurableSpaceLedgerRepository(
        databasePath(),
        () => FIXED_DATE,
        { boardEventMaxFrameBytes: 1 },
      )
    ).toThrow(DurableBoardEventFrameCapacityError);

    let repository = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      { boardEventMaxFrameBytes: 1_048_576 },
    );
    const foundation = createTypedWorkFoundation(repository, 715);
    const actor = {
      principalUid: foundation.principalUid,
      participantUid: foundation.participantUid,
    };
    const created = repository.createWorkItemFoundationIdempotent(
      manualWorkRequest(foundation, transportTestUid("idem", 716)),
      transportTestUid("wrk", 717),
      actor,
      actor,
      FIXED_DATE,
    ).response.workItem!;
    const started = repository.beginInitialWorkAttemptFoundationIdempotent(
      create(StartWorkItemRequestSchema, {
        workItemUid: created.workItemUid,
        idempotencyKey: transportTestUid("idem", 718),
        expectedRevisionCount: 1n,
      }),
      transportTestUid("run", 719),
      actor,
      FIXED_DATE,
    ).response.workAttempt!;
    repository.cancelWorkItemFoundationIdempotent(
      create(CancelWorkItemRequestSchema, {
        workItemUid: created.workItemUid,
        idempotencyKey: transportTestUid("idem", 720),
        expectedRevisionCount: 2n,
      }),
      actor,
      FIXED_DATE,
    );
    const storedItem = repository.findWorkItem(created.workItemUid)!;
    const storedAttempt = repository.findWorkAttempt(started.workAttemptUid)!;
    const required = Math.max(
      ...repository.replayBoardPage(foundation.spaceUid, 1n, 10)
        .map(protoJsonStreamEventFrameByteLength),
      protoJsonSuccessResponseFrameByteLength(
        ListWorkItemsResponseSchema,
        create(ListWorkItemsResponseSchema, {
          workItems: [storedItem],
          nextCursor: MAXIMUM_WORK_PAGE_CURSOR_TOKEN,
        }),
      ),
      protoJsonSuccessResponseFrameByteLength(
        ListWorkAttemptsResponseSchema,
        create(ListWorkAttemptsResponseSchema, {
          workAttempts: [storedAttempt],
          nextCursor: MAXIMUM_WORK_PAGE_CURSOR_TOKEN,
        }),
      ),
      protoJsonSuccessResponseFrameByteLength(
        ListWorkSnapshotResponseSchema,
        create(ListWorkSnapshotResponseSchema, {
          rows: [
            create(WorkSnapshotRowSchema, {
              row: {
                case: "workItem",
                value: storedItem,
              },
            }),
          ],
          nextCursor: MAXIMUM_WORK_PAGE_CURSOR_TOKEN,
          asOfSeq: (1n << 64n) - 1n,
        }),
      ),
      protoJsonSuccessResponseFrameByteLength(
        ListWorkSnapshotResponseSchema,
        create(ListWorkSnapshotResponseSchema, {
          rows: [
            create(WorkSnapshotRowSchema, {
              row: {
                case: "workAttempt",
                value: storedAttempt,
              },
            }),
          ],
          nextCursor: MAXIMUM_WORK_PAGE_CURSOR_TOKEN,
          asOfSeq: (1n << 64n) - 1n,
        }),
      ),
    );
    repository.close();

    repository = new DurableSpaceLedgerRepository(
      path,
      () => FIXED_DATE,
      { boardEventMaxFrameBytes: required },
    );
    expect(repository.boardEventMaxFrameBytes()).toBe(required);
    repository.close();
    expect(() =>
      new DurableSpaceLedgerRepository(
        path,
        () => FIXED_DATE,
        { boardEventMaxFrameBytes: required - 1 },
      )
    ).toThrow(DurableWorkResponseFrameCapacityError);
  });
});
