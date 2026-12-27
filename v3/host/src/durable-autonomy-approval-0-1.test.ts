import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  create,
} from "@bufbuild/protobuf";
import {
  AskState,
  AutonomyState,
  GrantDecision,
  GrantAuditKind,
  GrantLevel,
  SecurityProfileSchema,
  ThreadSchema,
  ThreadStatus,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  RevokeAutonomySessionRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
import {
  ParticipantKind,
  ParticipantSchema,
  SpaceSchema,
  SpaceStatus,
} from "../../sdk/ts/src/gen/spaces/v1/identity_pb.ts";
import {
  DurableSpaceLedgerRepository,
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
  receipt,
  sequenceBytes,
  timestamp,
} from "./durable-autonomy-approval-helpers.ts";

describe("durable initial autonomy approval", () => {
test("restart audit rejects deleted approval lineage", () => {
    const path = databasePath();
    const options = authorityOptions();
    const repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const fixture = createFixture(repository);
    repository.answerAutonomyAskIdempotent(
      answerRequest(fixture, new Uint8Array(64).fill(0xc9), "idem_tamper"),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      () => receipt(fixture),
      NOW,
    );
    repository.close();
    const database = new Database(path, { strict: true });
    database.exec(`
      DROP TRIGGER autonomy_ask_approvals_delete;
      DELETE FROM autonomy_ask_approvals;
    `);
    database.close(false);
    expect(() =>
      new DurableSpaceLedgerRepository(path, () => NOW, options)
    ).toThrow("approval lineage is incomplete");
  });

test("restart audit rejects missing autonomy liveness", () => {
    const path = databasePath();
    const options = authorityOptions();
    const repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const fixture = createFixture(repository);
    repository.answerAutonomyAskIdempotent(
      answerRequest(fixture, new Uint8Array(64).fill(0xce), "idem_liveness"),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      () => receipt(fixture),
      NOW,
    );
    repository.close();
    const database = new Database(path, { strict: true });
    database.exec(`
      DROP TRIGGER autonomy_session_liveness_delete;
      DELETE FROM autonomy_session_liveness;
    `);
    database.close(false);
    expect(() =>
      new DurableSpaceLedgerRepository(path, () => NOW, options)
    ).toThrow("AutonomySession projection or start audit is invalid");
  });

test("schema v43 migrates an active v40 approval into sequenced reads", () => {
    const path = databasePath();
    const options = authorityOptions();
    let repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const fixture = createFixture(repository);
    repository.answerAutonomyAskIdempotent(
      answerRequest(fixture, new Uint8Array(64).fill(0xcf), "idem_v41"),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      () => receipt(fixture),
      NOW,
    );
    repository.close();
    const database = new Database(path, { strict: true });
    database.exec(`
      DROP TRIGGER pending_ask_capacity_update;
      DROP TABLE pending_ask_capacity;
      DROP INDEX autonomy_session_versions_state;
      DROP TRIGGER autonomy_session_versions_update;
      ALTER TABLE autonomy_session_versions DROP COLUMN state;
      DROP TABLE autonomy_session_activities;
      ALTER TABLE execution_leases DROP COLUMN autonomy_activity_audit_seq;
      ALTER TABLE execution_leases DROP COLUMN autonomy_activity_required;
      ALTER TABLE agent_turn_progress DROP COLUMN autonomy_activity_audit_seq;
      ALTER TABLE agent_turn_progress DROP COLUMN autonomy_activity_required;
      ALTER TABLE execution_lease_usage_reports
        DROP COLUMN autonomy_activity_audit_seq;
      ALTER TABLE execution_lease_usage_reports
        DROP COLUMN autonomy_activity_required;
      ALTER TABLE execution_lease_completions
        DROP COLUMN autonomy_activity_audit_seq;
      ALTER TABLE execution_lease_completions
        DROP COLUMN autonomy_activity_required;
      ALTER TABLE autonomy_session_liveness DROP COLUMN current_audit_seq;
      DROP TABLE autonomy_generation_teardowns;
      DROP TABLE autonomy_session_lease_invalidations;
      DROP TABLE autonomy_session_grant_terminations;
      DROP TABLE autonomy_stop_results;
      DROP TABLE autonomy_session_endings;
      DROP TABLE autonomy_session_liveness;
      DROP TRIGGER autonomy_sessions_update;
      DROP TRIGGER autonomy_sessions_delete;
      DROP TABLE work_dispatch_bindings;
      PRAGMA user_version = 40;
    `);
    database.close(false);
    repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    repository.close();
    const migrated = new Database(path, { readonly: true, strict: true });
    expect((migrated.query("PRAGMA user_version").get() as {
      user_version: number;
    }).user_version).toBe(87);
    expect((migrated.query(
      "SELECT state, revision_count FROM autonomy_session_liveness",
    ).get() as { state: number; revision_count: number })).toEqual({
      state: AutonomyState.ACTIVE,
      revision_count: 1,
    });
    expect((migrated.query(
      "SELECT state FROM autonomy_session_versions",
    ).get() as { state: number })).toEqual({
      state: AutonomyState.ACTIVE,
    });
    migrated.close(false);
  });

test("expiry wins at equality without verification or authority creation", () => {
    const path = databasePath();
    const options = authorityOptions();
    const repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const fixture = createFixture(repository);
    let verified = false;
    expect(() => repository.answerAutonomyAskIdempotent(
      answerRequest(fixture, new Uint8Array(64).fill(0xda), "idem_expired"),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      () => {
        verified = true;
        return receipt(fixture);
      },
      new Date(NOW.getTime() + 120_000),
    )).toThrow("Ask is already resolved");
    expect(verified).toBe(false);
    expect(repository.findAsk(ASK_UID)?.state).toBe(AskState.EXPIRED);
    expect(authorityCounts(path)).toEqual({
      grants: 0,
      sessions: 0,
      approvals: 0,
      deliveries: 1,
    });
    repository.close();
    const restarted = new DurableSpaceLedgerRepository(path, () => NOW, options);
    expect(restarted.findAsk(ASK_UID)?.state).toBe(AskState.EXPIRED);
    restarted.close();
  });

test("explicit Stop terminalizes session-created authority exactly once", () => {
    const path = databasePath();
    const options = authorityOptions();
    let repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const fixture = createFixture(repository);
    const approved = repository.answerAutonomyAskIdempotent(
      answerRequest(fixture, new Uint8Array(64).fill(0xdd), "idem_stop_seed"),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      () => receipt(fixture),
      NOW,
    );
    const sessionUid = approved.response.ask?.resolution?.outcome.case === "answer" &&
        approved.response.ask.resolution.outcome.value.detail.case === "autonomy"
      ? approved.response.ask.resolution.outcome.value.detail.value
        .autonomySessionUid
      : undefined;
    expect(sessionUid).toBeDefined();
    const request = create(RevokeAutonomySessionRequestSchema, {
      autonomySessionUid: sessionUid!,
      idempotencyKey: "idem_stop",
    });
    const stopped = repository.endAutonomySessionIdempotent(
      request,
      "pri_00000000000070008000000000000001",
      "prt_owner",
      undefined,
      new Date(NOW.getTime() + 10_000),
    );
    expect(stopped.response.session?.state).toBe(AutonomyState.REVOKED);
    expect(stopped.response.session?.endedByPrincipalUid).toBe("pri_00000000000070008000000000000001");
    expect(stopped.grantAuditEnvelopes.map((envelope) =>
      envelope.event.case === "grantAudit"
        ? envelope.event.value.kind.case
        : undefined
    )).toEqual(["grantRevoked", "autonomySessionEnded"]);
    expect(stopped.leaseCutoffs).toEqual([]);
    const replay = repository.endAutonomySessionIdempotent(
      request,
      "pri_00000000000070008000000000000001",
      "prt_owner",
      undefined,
      new Date(NOW.getTime() + 20_000),
    );
    expect(replay.replayed).toBe(true);
    expect(replay.response).toEqual(stopped.response);
    expect(replay.grantAuditEnvelopes).toEqual([]);
    repository.close();
    repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    repository.close();
  });

test("authorizes Stop atomically for self or a current Host-wide writer", () => {
    const path = databasePath();
    const adminPrincipalUid = transportTestUid("pri", 980);
    const adminParticipantUid = transportTestUid("prt", 980);
    const outsiderPrincipalUid = transportTestUid("pri", 981);
    const outsiderParticipantUid = transportTestUid("prt", 981);
    const options = {
      ...authorityOptions(),
      grantEvaluatorAuthority: {
        localOwnerPrincipalUid: adminPrincipalUid,
        securityProfile: create(SecurityProfileSchema, {
          profileRef: "autonomy-stop-test",
          displayName: "Autonomy Stop Test",
        }),
        capabilityRegistry: [{
          capability: "profile.work/1",
          grantable: true,
          levels: [GrantLevel.EXECUTE],
          scopeKinds: ["spaceUid" as const],
          defaultDecision: GrantDecision.DENY as const,
        }, {
          capability: "core.conversation",
          grantable: true,
          levels: [GrantLevel.READ, GrantLevel.WRITE],
          scopeKinds: ["spaceUid" as const],
          defaultDecision: GrantDecision.DENY as const,
        }, {
          capability: "core.grants/1",
          grantable: true,
          levels: [GrantLevel.WRITE],
          scopeKinds: ["hostWide" as const],
          defaultDecision: GrantDecision.DENY as const,
        }],
      },
    };
    const repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const fixture = createFixture(repository);
    const approved = repository.answerAutonomyAskIdempotent(
      answerRequest(
        fixture,
        new Uint8Array(64).fill(0xd3),
        "idem_authorized_stop",
      ),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      () => receipt(fixture),
      NOW,
    );
    const sessionUid = approved.response.ask?.resolution?.outcome.case ===
          "answer" &&
        approved.response.ask.resolution.outcome.value.detail.case ===
          "autonomy"
      ? approved.response.ask.resolution.outcome.value.detail.value
        .autonomySessionUid
      : undefined;
    expect(sessionUid).toBeDefined();

    const adminSpaceUid = transportTestUid("spc", 980);
    const adminThreadUid = transportTestUid("thr", 980);
    const admin = create(ParticipantSchema, {
      participantUid: adminParticipantUid,
      kind: ParticipantKind.HUMAN,
      displayName: "Host administrator",
      principalUid: adminPrincipalUid,
      createdAt: timestamp(NOW),
    });
    repository.createSpace({
      space: create(SpaceSchema, {
        spaceUid: adminSpaceUid,
        name: "Administration",
        status: SpaceStatus.ACTIVE,
        defaultThreadUid: adminThreadUid,
        createdByParticipantUid: adminParticipantUid,
        createdAt: timestamp(NOW),
        updatedAt: timestamp(NOW),
      }),
      creator: admin,
      defaultThread: create(ThreadSchema, {
        threadUid: adminThreadUid,
        spaceUid: adminSpaceUid,
        title: "Administration",
        status: ThreadStatus.ACTIVE,
        createdByParticipantUid: adminParticipantUid,
        createdAt: timestamp(NOW),
        updatedAt: timestamp(NOW),
      }),
      emittedAt: NOW,
    });
    repository.admitParticipant(adminSpaceUid, create(ParticipantSchema, {
      participantUid: outsiderParticipantUid,
      kind: ParticipantKind.HUMAN,
      displayName: "Unprivileged caller",
      principalUid: outsiderPrincipalUid,
      createdAt: timestamp(NOW),
    }));
    const ownerChange = authorizationChange({
      seq: 1,
      hostUid: HOST_UID,
      principalUid: "pri_00000000000070008000000000000001",
    });
    const adminChange = authorizationChange({
      seq: 2,
      hostUid: HOST_UID,
      principalUid: adminPrincipalUid,
      localOwner: true,
      previousDigestSha256: ownerChange.rowDigestSha256,
    });
    const outsiderChange = authorizationChange({
      seq: 3,
      hostUid: HOST_UID,
      principalUid: outsiderPrincipalUid,
      previousDigestSha256: adminChange.rowDigestSha256,
    });
    repository.activatePrincipalAuthorizationMirror(
      repository.applyPrincipalAuthorizationChanges([
        ownerChange,
        adminChange,
        outsiderChange,
      ])!,
    );

    const request = create(RevokeAutonomySessionRequestSchema, {
      autonomySessionUid: sessionUid!,
      idempotencyKey: "stop_by_host_writer",
    });
    expect(() =>
      repository.endAutonomySessionIdempotent(
        request,
        outsiderPrincipalUid,
        outsiderParticipantUid,
        undefined,
        new Date(NOW.getTime() + 1_000),
      )
    ).toThrow("lacks core.grants/1 WRITE authority");
    expect(repository.findAutonomySession(sessionUid!)?.state)
      .toBe(AutonomyState.ACTIVE);
    expect(() =>
      repository.endAutonomySessionIdempotent(
        create(RevokeAutonomySessionRequestSchema, {
          autonomySessionUid: transportTestUid("aut", 999),
          idempotencyKey: "missing_denied_without_oracle",
        }),
        outsiderPrincipalUid,
        outsiderParticipantUid,
        undefined,
        new Date(NOW.getTime() + 1_000),
      )
    ).toThrow("lacks core.grants/1 WRITE authority");

    const stopped = repository.endAutonomySessionIdempotent(
      request,
      adminPrincipalUid,
      adminParticipantUid,
      undefined,
      new Date(NOW.getTime() + 1_000),
    );
    expect(stopped.response.session).toMatchObject({
      autonomySessionUid: sessionUid,
      state: AutonomyState.REVOKED,
      endedByPrincipalUid: adminPrincipalUid,
    });
    const endedAudit = stopped.grantAuditEnvelopes.at(-1);
    expect(endedAudit?.event.case).toBe("grantAudit");
    if (
      endedAudit?.event.case !== "grantAudit" ||
      endedAudit.event.value.kind.case !== "autonomySessionEnded"
    ) {
      throw new Error("expected terminal autonomy Grant-audit fact");
    }
    expect(endedAudit.event.value.kind.value.session)
      .toMatchObject({ endedByPrincipalUid: adminPrincipalUid });
    repository.close();
  });

test("queries indexed Grant audit truth with pinned sequence and half-open time filters", () => {
    const path = databasePath();
    const options = authorityOptions();
    let repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const fixture = createFixture(repository);
    const approved = repository.answerAutonomyAskIdempotent(
      answerRequest(
        fixture,
        new Uint8Array(64).fill(0xd4),
        "idem_audit_query",
      ),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      () => receipt(fixture),
      NOW,
    );
    const sessionUid = approved.response.ask?.resolution?.outcome.case ===
          "answer" &&
        approved.response.ask.resolution.outcome.value.detail.case ===
          "autonomy"
      ? approved.response.ask.resolution.outcome.value.detail.value
        .autonomySessionUid
      : undefined;
    expect(sessionUid).toBeDefined();
    const allKinds = Array.from(
      { length: 15 },
      (_, index) => (index + 1) as GrantAuditKind,
    );
    const first = repository.listGrantAuditPage({
      kinds: allKinds,
      limit: 1,
    });
    expect(first.snapshotSequence).toBe(3n);
    expect(first.records.map(({ seq }) => seq)).toEqual([1n]);
    expect(first.nextSequence).toBe(1n);

    repository.endAutonomySessionIdempotent(
      create(RevokeAutonomySessionRequestSchema, {
        autonomySessionUid: sessionUid!,
        idempotencyKey: "idem_audit_query_stop",
      }),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      undefined,
      new Date(NOW.getTime() + 10_000),
    );
    const continuation = repository.listGrantAuditPage({
      kinds: allKinds,
      limit: 10,
      snapshotSequence: first.snapshotSequence,
      afterSequence: first.nextSequence!,
    });
    expect(continuation.snapshotSequence).toBe(3n);
    expect(continuation.records.map(({ seq }) => seq)).toEqual([2n, 3n]);
    expect(continuation.nextSequence).toBeUndefined();

    const capability = repository.listGrantAuditPage({
      kinds: allKinds,
      capability: "core.conversation",
      limit: 10,
    });
    expect(capability.snapshotSequence).toBe(5n);
    expect(capability.records.map(({ seq }) => seq)).toEqual([
      1n,
      2n,
      3n,
      4n,
      5n,
    ]);
    const starts = repository.listGrantAuditPage({
      kinds: [GrantAuditKind.AUTONOMY_SESSION_STARTED],
      limit: 10,
    });
    expect(starts.records.map(({ seq }) => seq)).toEqual([2n]);
    const initialOccurrence = repository.listGrantAuditPage({
      kinds: allKinds,
      occurredFromAt: timestamp(NOW),
      occurredBeforeAt: timestamp(new Date(NOW.getTime() + 1)),
      limit: 10,
    });
    expect(initialOccurrence.snapshotSequence).toBe(5n);
    expect(initialOccurrence.records.map(({ seq }) => seq)).toEqual([
      1n,
      2n,
      3n,
    ]);
    expect(() =>
      repository.listGrantAuditPage({
        kinds: allKinds,
        occurredFromAt: timestamp(NOW),
        occurredBeforeAt: timestamp(NOW),
        limit: 10,
      })
    ).toThrow("time interval is empty or reversed");

    repository.close();
    repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    expect(repository.listGrantAuditPage({
      kinds: allKinds,
      limit: 10,
      snapshotSequence: 5n,
      afterSequence: 3n,
    }).records.map(({ seq }) => seq)).toEqual([4n, 5n]);
    const database = new Database(path, { readonly: true, strict: true });
    expect((database.query(
      "SELECT count(*) AS count FROM grant_audit_query_records",
    ).get() as { count: number }).count).toBe(5);
    expect(database.query(
      `SELECT seq, principal_uid
       FROM grant_audit_query_principals ORDER BY seq, principal_uid`,
    ).all().map((row) => ({
      seq: Buffer.from((row as { seq: Uint8Array }).seq).toString("hex"),
      principalUid: (row as { principal_uid: string }).principal_uid,
    }))).toEqual(Array.from({ length: 5 }, (_, index) => ({
      seq: (index + 1).toString(16).padStart(16, "0"),
      principalUid: "pri_00000000000070008000000000000002",
    })));
    database.close(false);
    const sentinelTamper = new Database(path, { strict: true });
    sentinelTamper.exec(`
      DROP TRIGGER grant_audit_query_records_update;
      UPDATE grant_audit_query_records
      SET source_sha256 = zeroblob(32)
      WHERE seq = X'0000000000000002';
      CREATE TRIGGER grant_audit_query_records_update
      BEFORE UPDATE ON grant_audit_query_records BEGIN
        SELECT RAISE(ABORT, 'Grant audit query record is immutable');
      END;
    `);
    sentinelTamper.close(false);
    expect(() =>
      repository.listGrantAuditPage({
        kinds: allKinds,
        capability: "core.conversation",
        limit: 1,
      })
    ).toThrow("Grant audit query projection is invalid");
    const injected = new Database(path, { strict: true });
    injected.query(
      `INSERT INTO grant_audit_query_capabilities(seq, capability)
       VALUES (?, ?)`,
    ).run(sequenceBytes(1n), "host.injected");
    injected.close(false);
    expect(() =>
      repository.listGrantAuditPage({
        kinds: allKinds,
        capability: "host.injected",
        limit: 10,
      })
    ).toThrow("Grant audit query projection is invalid");
    repository.close();
  });
});
