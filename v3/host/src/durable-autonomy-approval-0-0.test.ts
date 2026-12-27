import { describe, expect, test } from "bun:test";
import {
  DEFAULT_WORK_STORAGE_LIMITS,
} from "./durable-autonomy-approval-0-helpers.ts";
import {
  Database,
} from "bun:sqlite";
import {
  readFileSync,
} from "node:fs";
import {
  create,
} from "@bufbuild/protobuf";
import {
  AnswerCommitMode,
  ApprovalDetailSchema,
  AskKind,
  AskOptionSchema,
  AskExpiryBehavior,
  AskRaisedEventSchema,
  AskSchema,
  AskState,
  AutonomyAnswerDetailSchema,
  AutonomyApprovalSchema,
  AutonomyApprovalVariantSchema,
  AutonomyEnvelopeSchema,
  AutonomyMode,
  AutonomyState,
  CapabilityAllowanceSchema,
  ContentPartSchema,
  GrantDecision,
  GrantLevel,
  GrantScopeSchema,
  SecurityProfileSchema,
  SpaceLedgerEventSchema,
  ThreadSchema,
  ThreadStatus,
  TextPartSchema,
  UserPresenceAssertionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  CreateWorkItemRequestSchema,
  StartWorkItemRequestSchema,
  UpdateWorkItemRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  WorkAttemptState,
  WorkMode,
  WorkSkipReason,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  autonomyApprovalSubjectSha256,
} from "./autonomy-approval.ts";
import {
  DurableLedgerInvariantError,
  DurableSpaceLedgerRepository,
  DurableWorkCapacityError,
} from "./durable-space-ledger.ts";
import {
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  ASK_UID,
  CLIENT_UID,
  HOST_UID,
  NOW,
  answerRequest,
  authorityCounts,
  authorityOptions,
  authorizationChange,
  createFixture,
  databasePath,
  digest,
  receipt,
  timestamp,
} from "./durable-autonomy-approval-helpers.ts";

describe("durable initial autonomy approval", () => {
test("commits Ask, minimum Grants, session, audit, delivery, and proof-free replay atomically", () => {
    const path = databasePath();
    const ids = new Map<string, number>();
    const options = {
      autonomyHostUid: HOST_UID,
      autonomyAuthorityUid: (prefix: "aut" | "grt") => {
        const next = (ids.get(prefix) ?? 0) + 1;
        ids.set(prefix, next);
        return transportTestUid(prefix, 910 + next);
      },
      autonomyApprovalPolicy: {
        authorize: () => ({
          evaluationRevisionSha256: new Uint8Array(32).fill(0x41),
        }),
      },
    };
    let repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const fixture = createFixture(repository);
    const rawSignature = new Uint8Array(64).fill(0xa7);
    const request = answerRequest(fixture, rawSignature, "idem_autonomy");
    let verificationCount = 0;
    const attentionChanges: bigint[] = [];
    repository.observeAttentionChanges((sequence) => {
      attentionChanges.push(sequence);
    });
    const verify = () => {
      verificationCount += 1;
      return receipt(fixture);
    };

    const result = repository.answerAutonomyAskIdempotent(
      request,
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      verify,
      NOW,
    );
    expect(verificationCount).toBe(1);
    expect(attentionChanges).toEqual([1n]);
    expect(result.replayed).toBe(false);
    expect(result.response.ask?.state).toBe(AskState.ANSWERED);
    expect(result.response.ask?.resolution?.outcome.case).toBe("answer");
    expect(result.envelopes).toHaveLength(1);
    expect(result.grantAuditEnvelopes.map((envelope) =>
      envelope.event.case === "grantAudit"
        ? envelope.event.value.kind.case
        : undefined
    )).toEqual([
      "grantCreated",
      "autonomySessionStarted",
      "promptResolved",
    ]);

    const database = new Database(path, { readonly: true, strict: true });
    try {
      const grant = database.query(
        "SELECT message, decision, level FROM grants",
      ).get() as {
        message: Uint8Array;
        decision: number;
        level: number;
      };
      expect(grant.decision).toBe(GrantDecision.ALLOW);
      expect(grant.level).toBe(GrantLevel.WRITE);
      const session = database.query(
        `SELECT state, approval_ask_uid,
                length(immutable_start_sha256) AS start_digest_length
         FROM autonomy_sessions`,
      ).get() as {
        state: number;
        approval_ask_uid: string;
        start_digest_length: number;
      };
      expect(session).toEqual({
        state: AutonomyState.ACTIVE,
        approval_ask_uid: ASK_UID,
        start_digest_length: 32,
      });
      const liveness = database.query(
        `SELECT live.state, live.revision_count,
                live.effective_deadline_seconds,
                live.effective_deadline_nanos,
                live.ended_audit_seq,
                live.current_message_sha256 = start.message_sha256 AS start_matches
         FROM autonomy_session_liveness AS live
         JOIN autonomy_sessions AS start USING (autonomy_session_uid)`,
      ).get() as {
        state: number;
        revision_count: number;
        effective_deadline_seconds: number;
        effective_deadline_nanos: number;
        ended_audit_seq: Uint8Array | null;
        start_matches: number;
      };
      expect(liveness).toEqual({
        state: AutonomyState.ACTIVE,
        revision_count: 1,
        effective_deadline_seconds: Math.floor(
          (NOW.getTime() + 60_000) / 1_000,
        ),
        effective_deadline_nanos: 0,
        ended_audit_seq: null,
        start_matches: 1,
      });
      expect((database.query(
        "SELECT count(*) AS count FROM autonomy_ask_approvals",
      ).get() as { count: number }).count).toBe(1);
      expect((database.query(
        "SELECT count(*) AS count FROM autonomy_answer_deliveries WHERE delivered_at IS NULL",
      ).get() as { count: number }).count).toBe(1);
      expect((database.query(
        "SELECT count(*) AS count FROM grant_audit_records",
      ).get() as { count: number }).count).toBe(3);
    } finally {
      database.close(false);
    }

    repository.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        expect(readFileSync(`${path}${suffix}`).includes(rawSignature))
          .toBe(false);
      } catch {
        // SQLite may remove WAL/SHM after a clean close.
      }
    }
    repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const replayAttentionChanges: bigint[] = [];
    repository.observeAttentionChanges((sequence) => {
      replayAttentionChanges.push(sequence);
    });
    const replay = repository.answerAutonomyAskIdempotent(
      request,
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      () => {
        throw new Error("replay must precede proof verification");
      },
      new Date(NOW.getTime() + 120_000),
    );
    expect(replay.replayed).toBe(true);
    expect(replay.response).toEqual(result.response);
    expect(replayAttentionChanges).toEqual([]);
    repository.close();
  });

test("fresh Work materializes Grant expiry while historical success replay survives", () => {
    const path = databasePath();
    const ownerPrincipalUid = transportTestUid("pri", 960);
    const ownerParticipantUid = transportTestUid("prt", 960);
    const delegatePrincipalUid = transportTestUid("pri", 961);
    const delegateParticipantUid = transportTestUid("prt", 961);
    const spaceUid = transportTestUid("spc", 960);
    const threadUid = transportTestUid("thr", 960);
    const askUid = transportTestUid("ask", 960);
    const clientUid = transportTestUid("clt", 960);
    const ids = new Map<string, number>();
    const options = {
      autonomyHostUid: HOST_UID,
      autonomyAuthorityUid: (prefix: "aut" | "grt") => {
        const next = (ids.get(prefix) ?? 0) + 1;
        ids.set(prefix, next);
        return transportTestUid(prefix, 970 + next);
      },
      autonomyApprovalPolicy: {
        authorize: () => ({
          evaluationRevisionSha256: new Uint8Array(32).fill(0x41),
        }),
      },
      grantEvaluatorAuthority: {
        localOwnerPrincipalUid: ownerPrincipalUid,
        securityProfile: create(SecurityProfileSchema, {
          profileRef: "work-test",
          displayName: "Work Test",
        }),
        capabilityRegistry: [{
          capability: "profile.work/1",
          grantable: true,
          levels: [GrantLevel.EXECUTE],
          scopeKinds: ["spaceUid" as const],
          defaultDecision: GrantDecision.DENY as const,
        }],
      },
      workStorageLimits: {
        ...DEFAULT_WORK_STORAGE_LIMITS,
        maxSchedulesPerSpace: 1,
      },
    };
    let repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const owner = create(ParticipantSchema, {
      participantUid: ownerParticipantUid,
      kind: ParticipantKind.HUMAN,
      displayName: "Owner",
      principalUid: ownerPrincipalUid,
      createdAt: timestamp(NOW),
    });
    const thread = create(ThreadSchema, {
      threadUid,
      spaceUid,
      title: "Work",
      status: ThreadStatus.ACTIVE,
      createdByParticipantUid: ownerParticipantUid,
      createdAt: timestamp(NOW),
      updatedAt: timestamp(NOW),
    });
    repository.createSpace({
      space: create(SpaceSchema, {
        spaceUid,
        name: "Work",
        status: SpaceStatus.ACTIVE,
        defaultThreadUid: threadUid,
        createdByParticipantUid: ownerParticipantUid,
        createdAt: timestamp(NOW),
        updatedAt: timestamp(NOW),
      }),
      creator: owner,
      defaultThread: thread,
      emittedAt: NOW,
    });
    repository.admitParticipant(spaceUid, create(ParticipantSchema, {
      participantUid: delegateParticipantUid,
      kind: ParticipantKind.HOSTED_AGENT,
      displayName: "Delegate",
      principalUid: delegatePrincipalUid,
      agentUid: transportTestUid("agt", 961),
      createdAt: timestamp(NOW),
    }));
    const ownerChange = authorizationChange({
      seq: 1,
      hostUid: HOST_UID,
      principalUid: ownerPrincipalUid,
      localOwner: true,
    });
    const delegateChange = authorizationChange({
      seq: 2,
      hostUid: HOST_UID,
      principalUid: delegatePrincipalUid,
      previousDigestSha256: ownerChange.rowDigestSha256,
    });
    repository.activatePrincipalAuthorizationMirror(
      repository.applyPrincipalAuthorizationChanges([
        ownerChange,
        delegateChange,
      ])!,
    );

    const envelope = create(AutonomyEnvelopeSchema, {
      capabilityAllowances: [create(CapabilityAllowanceSchema, {
        capability: "profile.work/1",
        maximumLevel: GrantLevel.EXECUTE,
        scopes: [create(GrantScopeSchema, {
          scope: { case: "spaceUid", value: spaceUid },
        })],
      })],
    });
    const variant = create(AutonomyApprovalVariantSchema, {
      optionKey: "approve",
      mode: AutonomyMode.BALANCED,
      envelope,
      expiresAt: timestamp(new Date(NOW.getTime() + 60_000)),
      envelopeDigestSha256: digest(
        canonicalProtoBytes(AutonomyEnvelopeSchema, envelope),
      ),
    });
    const approval = create(AutonomyApprovalSchema, {
      delegatePrincipalUid,
      delegateParticipantUid,
      spaceUid,
      threadUid,
      missionDigestSha256: new Uint8Array(32).fill(0x72),
      missionSummary: "Run one bounded Work attempt",
      variants: [variant],
      challengeNonce: new Uint8Array(32).fill(0x73),
    });
    const approvalDigestSha256 = new Uint8Array(32).fill(0x74);
    repository.append(spaceUid, {
      participantUid: delegateParticipantUid,
      emittedAt: NOW,
      event: create(SpaceLedgerEventSchema, {
        event: {
          case: "askRaised",
          value: create(AskRaisedEventSchema, {
            ask: create(AskSchema, {
              askUid,
              spaceUid,
              threadUid,
              askingParticipantUid: delegateParticipantUid,
              kind: AskKind.APPROVAL,
              state: AskState.PENDING,
              prompt: "Approve bounded Work?",
              body: "One exact execution capability.",
              options: [
                create(AskOptionSchema, {
                  optionKey: "approve",
                  label: "Approve",
                }),
                create(AskOptionSchema, {
                  optionKey: "deny",
                  label: "Deny",
                }),
              ],
              timeoutMs: 120_000n,
              expiryBehavior: AskExpiryBehavior.FAIL,
              expiresAt: timestamp(new Date(NOW.getTime() + 120_000)),
              commitMode: AnswerCommitMode.FORK_RESUME,
              detail: {
                case: "approval",
                value: create(ApprovalDetailSchema, {
                  approval: { case: "autonomy", value: approval },
                }),
              },
              createdAt: timestamp(NOW),
            }),
          }),
        },
      }),
    });
    const answer = create(AnswerAskRequestSchema, {
      askUid,
      selectedOptionKey: "approve",
      idempotencyKey: transportTestUid("idem", 960),
      detail: {
        case: "autonomy",
        value: create(AutonomyAnswerDetailSchema, {
          userPresenceAssertion: create(UserPresenceAssertionSchema, {
            clientUid,
            challengeNonce: approval.challengeNonce,
            approvalDigestSha256,
            signature: new Uint8Array(64).fill(0x75),
          }),
        }),
      },
    });
    const approved = repository.answerAutonomyAskIdempotent(
      answer,
      ownerPrincipalUid,
      ownerParticipantUid,
      clientUid,
      () => ({
        approvalDigestSha256,
        subjectDigestSha256: autonomyApprovalSubjectSha256(
          approval,
          variant,
          "approve",
        ),
        challengeNonceSha256: digest(approval.challengeNonce),
        securityRevisionSha256: new Uint8Array(32).fill(0x76),
        authorizationMethodRef: "spaces.user-presence/approval-key",
        hostUid: HOST_UID,
        clientUid,
        principalUid: ownerPrincipalUid,
        askUid,
        selectedOptionKey: "approve",
      }),
      NOW,
    );
    const autonomySessionUid =
      approved.response.ask?.resolution?.outcome.case === "answer" &&
        approved.response.ask.resolution.outcome.value.detail.case ===
          "autonomy"
        ? approved.response.ask.resolution.outcome.value.detail.value
          .autonomySessionUid
        : undefined;
    expect(autonomySessionUid).toBeDefined();

    const actor = {
      principalUid: delegatePrincipalUid,
      participantUid: delegateParticipantUid,
    };
    const scheduledDraft = {
      spaceUid,
      threadUid,
      title: "Scheduled delegated work",
      promptParts: [create(ContentPartSchema, {
        part: {
          case: "text" as const,
          value: create(TextPartSchema, { text: "Execute on schedule." }),
        },
      })],
      targetParticipantUids: [delegateParticipantUid],
      mode: WorkMode.SUPERVISED,
      autonomySessionUid,
    };
    const unscheduledItem = repository.createWorkItemFoundationIdempotent(
      create(CreateWorkItemRequestSchema, {
        idempotencyKey: transportTestUid("idem", 975),
        workItem: scheduledDraft,
      }),
      transportTestUid("wrk", 976),
      actor,
      actor,
      NOW,
    ).response.workItem!;
    const updateWithSchedule = create(UpdateWorkItemRequestSchema, {
      workItemUid: unscheduledItem.workItemUid,
      idempotencyKey: transportTestUid("idem", 976),
      expectedRevisionCount: unscheduledItem.revisionCount,
      workItem: {
        ...scheduledDraft,
        schedule: {
          expression: "* * * * *",
          timeZoneRef: "UTC",
          missedRunGraceMs: 60_000n,
        },
      },
    });
    const scheduledItem = repository.updateWorkItemFoundationIdempotent(
      updateWithSchedule,
      actor,
      NOW,
      transportTestUid("job", 977),
    ).response.workItem!;
    expect(scheduledItem.schedule?.scheduleUid)
      .toBe(transportTestUid("job", 977));

    const atCapacityItem = repository.createWorkItemFoundationIdempotent(
      create(CreateWorkItemRequestSchema, {
        idempotencyKey: transportTestUid("idem", 10_975),
        workItem: {
          ...scheduledDraft,
          title: "Rejected scheduled update",
        },
      }),
      transportTestUid("wrk", 10_976),
      actor,
      actor,
      NOW,
    ).response.workItem!;
    const atCapacityUpdate = create(UpdateWorkItemRequestSchema, {
      workItemUid: atCapacityItem.workItemUid,
      idempotencyKey: transportTestUid("idem", 10_977),
      expectedRevisionCount: atCapacityItem.revisionCount,
      workItem: {
        ...scheduledDraft,
        title: atCapacityItem.title,
        schedule: {
          expression: "* * * * *",
          timeZoneRef: "UTC",
          missedRunGraceMs: 60_000n,
        },
      },
    });
    const captureScheduleCapacityError = (operation: () => unknown) => {
      try {
        operation();
      } catch (error) {
        expect(error).toBeInstanceOf(DurableWorkCapacityError);
        return error as DurableWorkCapacityError;
      }
      throw new Error("expected Work Schedule capacity exhaustion");
    };
    const creationError = captureScheduleCapacityError(() =>
      repository.createWorkItemFoundationIdempotent(
        create(CreateWorkItemRequestSchema, {
          idempotencyKey: transportTestUid("idem", 10_978),
          workItem: atCapacityUpdate.workItem,
        }),
        transportTestUid("wrk", 10_978),
        actor,
        actor,
        NOW,
        transportTestUid("job", 10_978),
      )
    );
    const updateError = captureScheduleCapacityError(() =>
      repository.updateWorkItemFoundationIdempotent(
        atCapacityUpdate,
        actor,
        NOW,
        transportTestUid("job", 10_977),
      )
    );
    expect(updateError).toMatchObject({
      limit: creationError.limit,
      maximum: creationError.maximum,
      spaceUid: creationError.spaceUid,
      message: creationError.message,
    });
    expect(repository.findWorkItem(atCapacityItem.workItemUid))
      .toEqual(atCapacityItem);
    const scheduled = repository.evaluateDueWorkSchedules(
      new Date(NOW.getTime() + 60_000),
      () => transportTestUid("run", 978),
      () => "autonomy_inactive",
    );
    expect(scheduled.attempts).toHaveLength(1);
    expect(scheduled.attempts[0]).toMatchObject({
      workItemUid: scheduledItem.workItemUid,
      state: WorkAttemptState.SKIPPED,
      skipReason: WorkSkipReason.AUTONOMY_INACTIVE,
    });
    expect(scheduled.dispatchableAttemptUids).toEqual([]);
    expect(repository.findWorkItem(scheduledItem.workItemUid)).toMatchObject({
      state: 1,
      lastAttemptUid: transportTestUid("run", 978),
    });
    const createWork = (offset: number) =>
      repository.createWorkItemFoundationIdempotent(
        create(CreateWorkItemRequestSchema, {
          idempotencyKey: transportTestUid("idem", offset),
          workItem: {
            spaceUid,
            threadUid,
            title: "Bounded delegated work",
            promptParts: [create(ContentPartSchema, {
              part: {
                case: "text",
                value: create(TextPartSchema, { text: "Execute." }),
              },
            })],
            targetParticipantUids: [delegateParticipantUid],
            mode: WorkMode.MANUAL,
          },
        }),
        transportTestUid("wrk", offset),
        actor,
        actor,
        NOW,
      ).response.workItem!;
    const firstItem = createWork(980);
    const startRequest = create(StartWorkItemRequestSchema, {
      workItemUid: firstItem.workItemUid,
      idempotencyKey: transportTestUid("idem", 981),
      expectedRevisionCount: firstItem.revisionCount,
    });
    const started = repository.beginEligibleManualWorkAttemptIdempotent(
      startRequest,
      transportTestUid("run", 981),
      actor,
    );
    expect(started.case).toBe("started");
    if (started.case !== "started") throw new Error("expected Work Start");
    expect(started.result.response.workAttempt).toBeDefined();
    expect(started.grantAuditEnvelopes).toEqual([]);
    repository.close();

    const expiresAt = new Date(NOW.getTime() + 60_000);
    repository = new DurableSpaceLedgerRepository(
      path,
      () => expiresAt,
      options,
    );
    expect(repository.beginEligibleManualWorkAttemptIdempotent(
      startRequest,
      transportTestUid("run", 983),
      actor,
    )).toMatchObject({ case: "started", result: { replayed: true } });
    repository.activatePrincipalAuthorizationMirror(
      repository.principalAuthorizationMirrorHead()!,
    );
    const secondItem = createWork(984);
    const denied = repository.beginEligibleManualWorkAttemptIdempotent(
      create(StartWorkItemRequestSchema, {
        workItemUid: secondItem.workItemUid,
        idempotencyKey: transportTestUid("idem", 985),
        expectedRevisionCount: secondItem.revisionCount,
      }),
      transportTestUid("run", 985),
      actor,
    );
    expect(denied).toMatchObject({
      case: "denied",
      replayed: false,
      denial: { decision: GrantDecision.DENY },
    });
    if (denied.case !== "denied") throw new Error("expected Work denial");
    expect(denied.grantAuditEnvelopes.map((envelope) =>
      envelope.event.case === "grantAudit"
        ? envelope.event.value.kind.case
        : undefined
    )).toEqual(["grantExpired", "evaluationDenied"]);
    expect(repository.materializeExpiredAutonomySessions(
      timestamp(new Date(expiresAt.getTime() + 5_000)),
      expiresAt,
    )[0]?.grantAuditEnvelopes.map((envelope) =>
      envelope.event.case === "grantAudit"
        ? envelope.event.value.kind.case
        : undefined
    )).toEqual(["autonomySessionEnded"]);
    repository.close();
  });

test("denial creates no authority and approval-policy failure rolls back every ledger row", () => {
    const deniedPath = databasePath();
    const options = authorityOptions();
    const denied = new DurableSpaceLedgerRepository(
      deniedPath,
      () => NOW,
      options,
    );
    const deniedFixture = createFixture(denied);
    const denyRequest = create(AnswerAskRequestSchema, {
      askUid: ASK_UID,
      selectedOptionKey: "deny",
      idempotencyKey: "idem_deny",
    });
    const denial = denied.answerAutonomyAskIdempotent(
      denyRequest,
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      undefined,
      NOW,
    );
    expect(denial.response.ask?.state).toBe(AskState.ANSWERED);
    expect(denial.grantAuditEnvelopes).toHaveLength(1);
    expect(authorityCounts(deniedPath)).toEqual({
      grants: 0,
      sessions: 0,
      approvals: 0,
      deliveries: 1,
    });
    denied.close();

    const failedPath = databasePath();
    const failed = new DurableSpaceLedgerRepository(
      failedPath,
      () => NOW,
      {
        ...authorityOptions(),
        autonomyApprovalPolicy: { authorize: () => undefined },
      },
    );
    const failedFixture = createFixture(failed);
    expect(() => failed.answerAutonomyAskIdempotent(
      answerRequest(
        failedFixture,
        new Uint8Array(64).fill(0xb8),
        "idem_failed",
      ),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      () => receipt(failedFixture),
      NOW,
    )).toThrow(DurableLedgerInvariantError);
    expect(failed.findAsk(ASK_UID)?.state).toBe(AskState.PENDING);
    expect(authorityCounts(failedPath)).toEqual({
      grants: 0,
      sessions: 0,
      approvals: 0,
      deliveries: 0,
    });
    failed.close();
    void deniedFixture;
  });
});
