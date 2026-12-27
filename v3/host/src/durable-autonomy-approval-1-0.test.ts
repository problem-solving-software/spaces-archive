import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  create,
  fromBinary,
} from "@bufbuild/protobuf";
import {
  AskState,
  AutonomyState,
  GrantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  GetAutonomySessionResponseSchema,
  ListAutonomySessionsResponseSchema,
  RevokeAutonomySessionRequestSchema,
  RevokeAutonomySessionResponseSchema,
} from "../../sdk/ts/src/gen/spaces/v1/autonomy_service_pb.ts";
import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";
import {
  DurableSpaceLedgerRepository,
} from "./durable-space-ledger.ts";
import {
  MAXIMUM_AUTONOMY_SESSION_PAGE_CURSOR_TOKEN,
} from "./autonomy-session-page-cursor.ts";
import {
  protoJsonStreamEventFrameByteLength,
  protoJsonSuccessResponseFrameByteLength,
} from "./proto-json-frame-codec.ts";
import {
  transportTestUid,
} from "./transport-test-fixture.ts";
import {
  CLIENT_UID,
  HOST_UID,
  NOW,
  SPACE_UID,
  answerRequest,
  authorityOptions,
  createFixture,
  databasePath,
  digest,
  raiseAutonomyAsk,
  receipt,
  sequenceBytes,
  timestamp,
} from "./durable-autonomy-approval-helpers.ts";

describe("durable initial autonomy approval", () => {
test("binds Grant audit actor attribution and original immutability triggers across restart", () => {
    const path = databasePath();
    const options = authorityOptions();
    const repository = new DurableSpaceLedgerRepository(
      path,
      () => NOW,
      options,
    );
    const fixture = createFixture(repository);
    repository.answerAutonomyAskIdempotent(
      answerRequest(
        fixture,
        new Uint8Array(64).fill(0xd5),
        "idem_audit_actor",
      ),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      () => receipt(fixture),
      NOW,
    );
    repository.close();
    const database = new Database(path, { strict: true });
    database.exec("DROP TRIGGER grant_audit_records_update");
    database.query(
      `UPDATE grant_audit_records
       SET actor_principal_uid = ?
       WHERE seq = ?`,
    ).run("pri_00000000000070008000000000000003", sequenceBytes(1n));
    database.exec(`
      CREATE TRIGGER grant_audit_records_update
      BEFORE UPDATE ON grant_audit_records BEGIN
        SELECT RAISE(ABORT, 'Grant audit record is immutable');
      END;
    `);
    database.close(false);
    expect(() =>
      new DurableSpaceLedgerRepository(path, () => NOW, options)
    ).toThrow("Grant audit query projection is invalid");
  });

test("rejects a non-typed retained Grant audit actor before query exposure", () => {
    const path = databasePath();
    const options = authorityOptions();
    const repository = new DurableSpaceLedgerRepository(
      path,
      () => NOW,
      options,
    );
    const fixture = createFixture(repository);
    repository.answerAutonomyAskIdempotent(
      answerRequest(
        fixture,
        new Uint8Array(64).fill(0xd6),
        "idem_audit_actor_shape",
      ),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      () => receipt(fixture),
      NOW,
    );
    repository.close();
    const database = new Database(path, { strict: true });
    database.exec("DROP TRIGGER grant_audit_records_update");
    database.query(
      `UPDATE grant_audit_records
       SET actor_principal_uid = ?
       WHERE seq = ?`,
    ).run("pri_malformed", sequenceBytes(1n));
    database.exec(`
      CREATE TRIGGER grant_audit_records_update
      BEFORE UPDATE ON grant_audit_records BEGIN
        SELECT RAISE(ABORT, 'Grant audit record is immutable');
      END;
    `);
    database.close(false);
    expect(() =>
      new DurableSpaceLedgerRepository(path, () => NOW, options)
    ).toThrow("Grant audit actor_principal_uid must be a typed UUIDv7");
  });

test("reads current and snapshot-pinned AutonomySession pages across Stop and restart", () => {
    const path = databasePath();
    const options = authorityOptions();
    let repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const firstFixture = createFixture(repository);
    const firstApproved = repository.answerAutonomyAskIdempotent(
      answerRequest(
        firstFixture,
        new Uint8Array(64).fill(0xe1),
        "idem_read_first",
      ),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      () => receipt(firstFixture),
      NOW,
    );
    const secondFixture = raiseAutonomyAsk(
      repository,
      transportTestUid("ask", 902),
      undefined,
      1,
    );
    const secondApproved = repository.answerAutonomyAskIdempotent(
      answerRequest(
        secondFixture,
        new Uint8Array(64).fill(0xe2),
        "idem_read_second",
      ),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      () => receipt(secondFixture),
      NOW,
    );
    const sessionUid = (
      result: typeof firstApproved,
    ) => {
      const outcome = result.response.ask?.resolution?.outcome;
      return outcome?.case === "answer" &&
          outcome.value.detail.case === "autonomy"
        ? outcome.value.detail.value.autonomySessionUid
        : undefined;
    };
    const firstSessionUid = sessionUid(firstApproved)!;
    const secondSessionUid = sessionUid(secondApproved)!;
    repository.endAutonomySessionIdempotent(
      create(RevokeAutonomySessionRequestSchema, {
        autonomySessionUid: secondSessionUid,
        idempotencyKey: "idem_read_stop_second",
      }),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      undefined,
      new Date(NOW.getTime() + 5_000),
    );

    const states = [
      AutonomyState.ACTIVE,
      AutonomyState.COMPLETED,
      AutonomyState.EXPIRED,
      AutonomyState.REVOKED,
      AutonomyState.SUPERSEDED,
    ];
    const firstPage = repository.listAutonomySessionPage({
      states,
      limit: 1,
      spaceUid: SPACE_UID,
    });
    expect(firstPage.sessions.map((session) =>
      [session.autonomySessionUid, session.state]
    )).toEqual([[firstSessionUid, AutonomyState.ACTIVE]]);
    expect(firstPage.orders).toEqual([{
      startedAuditSequence: 2n,
      autonomySessionUid: firstSessionUid,
    }]);
    expect(firstPage.snapshotSequence).toBe(6n);
    expect(firstPage.next).toEqual({
      startedAuditSequence: 2n,
      autonomySessionUid: firstSessionUid,
    });
    expect(repository.autonomySessionAt(firstSessionUid, 1n)).toEqual({
      snapshotSequence: 1n,
    });
    expect(
      repository.autonomySessionAt(firstSessionUid, 2n).session?.state,
    ).toBe(AutonomyState.ACTIVE);
    expect(repository.findAutonomySession(secondSessionUid)?.state).toBe(
      AutonomyState.REVOKED,
    );
    expect(
      repository.findAutonomySessionAuthorizationScope(secondSessionUid),
    ).toEqual({ spaceUid: SPACE_UID });
    expect(
      repository.findAutonomySessionAuthorizationScope(
        transportTestUid("aut", 999),
      ),
    ).toBeUndefined();
    expect(repository.listAutonomySessionPage({
      states: [AutonomyState.ACTIVE],
      limit: 10,
      snapshotSequence: firstPage.snapshotSequence,
    }).sessions.map((session) => session.autonomySessionUid)).toEqual([
      firstSessionUid,
    ]);
    expect(repository.listAutonomySessionPage({
      states: [AutonomyState.REVOKED],
      limit: 1,
      snapshotSequence: firstPage.snapshotSequence,
    }).sessions.map((session) => session.autonomySessionUid)).toEqual([
      secondSessionUid,
    ]);

    repository.endAutonomySessionIdempotent(
      create(RevokeAutonomySessionRequestSchema, {
        autonomySessionUid: firstSessionUid,
        idempotencyKey: "idem_read_stop_first",
      }),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      undefined,
      new Date(NOW.getTime() + 10_000),
    );
    repository.close();
    repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const secondPage = repository.listAutonomySessionPage({
      states,
      limit: 1,
      spaceUid: SPACE_UID,
      snapshotSequence: firstPage.snapshotSequence,
      after: firstPage.next!,
    });
    expect(secondPage.snapshotSequence).toBe(firstPage.snapshotSequence);
    expect(secondPage.next).toBeUndefined();
    expect(secondPage.orders).toEqual([{
      startedAuditSequence: 4n,
      autonomySessionUid: secondSessionUid,
    }]);
    expect(secondPage.sessions.map((session) =>
      [session.autonomySessionUid, session.state]
    )).toEqual([[secondSessionUid, AutonomyState.REVOKED]]);
    expect(repository.findAutonomySession(firstSessionUid)?.state).toBe(
      AutonomyState.REVOKED,
    );
    expect(() => repository.listAutonomySessionPage({
      states,
      limit: 1,
      after: firstPage.next!,
    })).toThrow("continuation is invalid");
    expect(() => repository.listAutonomySessionPage({
      states,
      limit: 1,
      delegatePrincipalUid: "pri_bad",
    })).toThrow("typed UUIDv7");
    expect(() => repository.listAutonomySessionPage({
      states,
      limit: 1_001,
    })).toThrow("page limit is invalid");
    expect(() => repository.autonomySessionAt(firstSessionUid, 9n))
      .toThrow("newer than the Grant audit");
    const raw = new Database(path, { strict: true });
    raw.exec("DROP TRIGGER autonomy_sessions_update");
    raw.query(
      `UPDATE autonomy_sessions
       SET message_sha256 = zeroblob(32)
       WHERE autonomy_session_uid = ?`,
    ).run(firstSessionUid);
    raw.close(false);
    expect(
      repository.findAutonomySessionAuthorizationScope(firstSessionUid),
    ).toEqual({ hostWide: true });
    expect(() => repository.findAutonomySession(firstSessionUid))
      .toThrow("AutonomySession snapshot projection is invalid");
    repository.close();
  });

test("admits every retained AutonomySession into point and one-row page frames", () => {
    const path = databasePath();
    const options = authorityOptions();
    let repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const fixture = createFixture(repository);
    const approved = repository.answerAutonomyAskIdempotent(
      answerRequest(
        fixture,
        new Uint8Array(64).fill(0xe3),
        "idem_frame_admission",
      ),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      () => receipt(fixture),
      NOW,
    );
    const outcome = approved.response.ask?.resolution?.outcome;
    const autonomySessionUid =
      outcome?.case === "answer" &&
        outcome.value.detail.case === "autonomy"
        ? outcome.value.detail.value.autonomySessionUid
        : undefined;
    const session = autonomySessionUid === undefined
      ? undefined
      : repository.findAutonomySession(autonomySessionUid);
    if (session === undefined) {
      throw new Error("expected retained AutonomySession");
    }
    const audit = repository.replayGrantAuditPage(HOST_UID, 1n, 100);
    const maximumAuditFrameBytes = Math.max(
      ...audit.map(protoJsonStreamEventFrameByteLength),
    );
    const getFrameBytes = protoJsonSuccessResponseFrameByteLength(
      GetAutonomySessionResponseSchema,
      create(GetAutonomySessionResponseSchema, { session }),
    );
    const listFrameBytes = protoJsonSuccessResponseFrameByteLength(
      ListAutonomySessionsResponseSchema,
      create(ListAutonomySessionsResponseSchema, {
        sessions: [session],
        nextCursor: MAXIMUM_AUTONOMY_SESSION_PAGE_CURSOR_TOKEN,
        asOfSeq: (1n << 64n) - 1n,
      }),
    );
    const revokeFrameBytes = protoJsonSuccessResponseFrameByteLength(
      RevokeAutonomySessionResponseSchema,
      create(RevokeAutonomySessionResponseSchema, { session }),
    );
    const currentVersionLimit = Math.max(
      maximumAuditFrameBytes,
      getFrameBytes,
      listFrameBytes,
      revokeFrameBytes,
    );
    expect(maximumAuditFrameBytes).toBeLessThanOrEqual(currentVersionLimit);
    expect(getFrameBytes).toBeLessThanOrEqual(currentVersionLimit);
    expect(listFrameBytes).toBeLessThanOrEqual(currentVersionLimit);
    expect(revokeFrameBytes).toBeLessThanOrEqual(currentVersionLimit);
    repository.close();
    expect(() =>
      new DurableSpaceLedgerRepository(path, () => NOW, {
        ...options,
        grantAuditEventMaxFrameBytes: currentVersionLimit,
      })
    ).toThrow(/requires .*configured/);

    const rejectedPath = databasePath();
    const rejectedOptions = {
      ...authorityOptions(),
      grantAuditEventMaxFrameBytes: currentVersionLimit,
    };
    repository = new DurableSpaceLedgerRepository(
      rejectedPath,
      () => NOW,
      rejectedOptions,
    );
    const rejectedFixture = createFixture(repository);
    expect(() =>
      repository.answerAutonomyAskIdempotent(
        answerRequest(
          rejectedFixture,
          new Uint8Array(64).fill(0xe4),
          "idem_frame_rejected",
        ),
        "pri_00000000000070008000000000000001",
        "prt_owner",
        CLIENT_UID,
        () => receipt(rejectedFixture),
        NOW,
      )
    ).toThrow(/requires .*configured/);
    expect(repository.grantAuditStreamBoundary(HOST_UID).lastSequence)
      .toBe(0n);
    expect(repository.listAutonomySessionPage({
      states: [
        AutonomyState.ACTIVE,
        AutonomyState.COMPLETED,
        AutonomyState.EXPIRED,
        AutonomyState.REVOKED,
        AutonomyState.SUPERSEDED,
      ],
      limit: 10,
    }).sessions).toEqual([]);
    repository.close();
  });

test("session expiry wins at equality and remains system-attributed", () => {
    const path = databasePath();
    const options = authorityOptions();
    let repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const fixture = createFixture(repository);
    const approved = repository.answerAutonomyAskIdempotent(
      answerRequest(fixture, new Uint8Array(64).fill(0xde), "idem_expiry_seed"),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      () => receipt(fixture),
      NOW,
    );
    expect(approved.response.ask?.state).toBe(AskState.ANSWERED);
    const sessionUid =
      approved.response.ask?.resolution?.outcome.case === "answer" &&
        approved.response.ask.resolution.outcome.value.detail.case ===
          "autonomy"
        ? approved.response.ask.resolution.outcome.value.detail.value
          .autonomySessionUid
        : undefined;
    expect(sessionUid).toBeDefined();
    expect(repository.nextAuthorityExpiryDeadline()).toEqual({
      source: "autonomySession",
      authorityUid: sessionUid!,
      expiresAt: timestamp(new Date(NOW.getTime() + 60_000)),
    });
    const expiredResults = repository.materializeExpiredAutonomySessions(
      timestamp(new Date(NOW.getTime() + 65_000)),
      new Date(NOW.getTime() + 60_000),
    );
    expect(expiredResults).toHaveLength(1);
    const expired = expiredResults[0]!;
    expect(expired.response.session?.state).toBe(AutonomyState.EXPIRED);
    expect(expired.response.session?.endedByPrincipalUid).toBeUndefined();
    expect(expired.grantAuditEnvelopes.map((envelope) =>
      envelope.event.case === "grantAudit"
        ? envelope.event.value.kind.case
        : undefined
    )).toEqual(["grantExpired", "autonomySessionEnded"]);
    expect(repository.materializeExpiredAutonomySessions(
      timestamp(new Date(NOW.getTime() + 66_000)),
      new Date(NOW.getTime() + 61_000),
    )).toEqual([]);
    repository.close();
    repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    repository.close();
  });

test("generic Grant expiry is exact-once and composes with later session expiry", () => {
    const path = databasePath();
    const options = authorityOptions();
    let repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const fixture = createFixture(
      repository,
      undefined,
      "profile.work/1",
    );
    repository.answerAutonomyAskIdempotent(
      answerRequest(
        fixture,
        new Uint8Array(64).fill(0xdf),
        "idem_grant_expiry_seed",
      ),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      () => receipt(fixture),
      NOW,
    );
    expect(repository.materializeExpiredGrants(
      new Date(NOW.getTime() + 59_999),
    )).toEqual([]);
    const grantExpiry = repository.materializeExpiredGrants(
      new Date(NOW.getTime() + 60_000),
    );
    expect(grantExpiry).toHaveLength(2);
    expect(grantExpiry.map((envelope) => ({
      seq: envelope.seq,
      participantUid: envelope.participantUid,
      kind: envelope.event.case === "grantAudit"
        ? envelope.event.value.kind.case
        : undefined,
      grantUid:
        envelope.event.case === "grantAudit" &&
          envelope.event.value.kind.case === "grantExpired"
          ? envelope.event.value.kind.value.grant?.grantUid
          : undefined,
    }))).toEqual([
      {
        seq: 5n,
        participantUid: undefined,
        kind: "grantExpired",
        grantUid: transportTestUid("grt", 931),
      },
      {
        seq: 6n,
        participantUid: undefined,
        kind: "grantExpired",
        grantUid: transportTestUid("grt", 932),
      },
    ]);
    expect(repository.materializeExpiredGrants(
      new Date(NOW.getTime() + 60_001),
    )).toEqual([]);

    const database = new Database(path, { readonly: true, strict: true });
    try {
      expect(database.query(
        `SELECT revoked, terminal_kind,
                length(terminal_audit_seq) AS terminal_seq_length
         FROM grants`,
      ).get()).toEqual({
        revoked: 0,
        terminal_kind: 2,
        terminal_seq_length: 8,
      });
      expect(database.query(
        "SELECT count(*) AS count FROM grant_versions",
      ).get()).toEqual({ count: 4 });
      expect(database.query(
        `SELECT count(*) AS count FROM grant_audit_records
         WHERE actor_principal_uid IS NULL`,
      ).get()).toEqual({ count: 2 });
    } finally {
      database.close(false);
    }

    repository.close();
    repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const expiredResults = repository.materializeExpiredAutonomySessions(
      timestamp(new Date(NOW.getTime() + 65_000)),
      new Date(NOW.getTime() + 60_000),
    );
    expect(expiredResults).toHaveLength(1);
    expect(expiredResults[0]?.grantAuditEnvelopes.map((envelope) =>
      envelope.event.case === "grantAudit"
        ? envelope.event.value.kind.case
        : undefined
    )).toEqual(["autonomySessionEnded"]);
    repository.close();
    repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    expect(repository.materializeExpiredGrants(
      new Date(NOW.getTime() + 120_000),
    )).toEqual([]);
    repository.close();

    const tampered = new Database(path, { strict: true });
    const expiryRow = tampered.query(
      `SELECT seq, envelope FROM grant_audit_records
       ORDER BY seq LIMIT 1 OFFSET 4`,
    ).get() as { seq: Uint8Array; envelope: Uint8Array };
    const expiryEnvelope = fromBinary(
      EventEnvelopeSchema,
      expiryRow.envelope,
    );
    expiryEnvelope.emittedAt = timestamp(
      new Date(NOW.getTime() + 59_999),
    );
    const expiryEnvelopeBytes = canonicalProtoBytes(
      EventEnvelopeSchema,
      expiryEnvelope,
    );
    tampered.exec("DROP TRIGGER grant_audit_records_update");
    tampered.query(
      `UPDATE grant_audit_records
       SET envelope = ?, envelope_sha256 = ? WHERE seq = ?`,
    ).run(
      expiryEnvelopeBytes,
      digest(expiryEnvelopeBytes),
      expiryRow.seq,
    );
    tampered.exec(`
      CREATE TRIGGER grant_audit_records_update
      BEFORE UPDATE ON grant_audit_records BEGIN
        SELECT RAISE(ABORT, 'Grant audit record is immutable');
      END
    `);
    tampered.close(false);
    expect(() =>
      new DurableSpaceLedgerRepository(path, () => NOW, options)
    ).toThrow("durable Grant version history is invalid");
  });

test("idle expiry revokes created Grants at the idle boundary", () => {
    const path = databasePath();
    const options = authorityOptions();
    let repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const fixture = createFixture(repository, 10_000n);
    const approved = repository.answerAutonomyAskIdempotent(
      answerRequest(fixture, new Uint8Array(64).fill(0xe0), "idem_idle_seed"),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      () => receipt(fixture),
      NOW,
    );
    expect(approved.response.ask?.state).toBe(AskState.ANSWERED);
    const idleAt = new Date(NOW.getTime() + 10_000);
    const sessionUid =
      approved.response.ask?.resolution?.outcome.case === "answer" &&
        approved.response.ask.resolution.outcome.value.detail.case ===
          "autonomy"
        ? approved.response.ask.resolution.outcome.value.detail.value
          .autonomySessionUid
        : undefined;
    expect(sessionUid).toBeDefined();
    expect(repository.nextAuthorityExpiryDeadline()).toEqual({
      source: "autonomySession",
      authorityUid: sessionUid!,
      expiresAt: timestamp(idleAt),
    });
    const expiredResults = repository.materializeExpiredAutonomySessions(
      timestamp(new Date(idleAt.getTime() + 5_000)),
      idleAt,
    );
    expect(expiredResults).toHaveLength(1);
    expect(expiredResults[0]?.response.session?.state).toBe(
      AutonomyState.EXPIRED,
    );
    expect(expiredResults[0]?.grantAuditEnvelopes.map((envelope) =>
      envelope.event.case === "grantAudit"
        ? envelope.event.value.kind.case
        : undefined
    )).toEqual(["grantRevoked", "autonomySessionEnded"]);
    expect(repository.nextAuthorityExpiryDeadline()).toBeUndefined();
    repository.close();

    const database = new Database(path, { readonly: true, strict: true });
    const grantRow = database.query(
      "SELECT message, revoked, terminal_kind FROM grants",
    ).get() as {
      message: Uint8Array;
      revoked: number;
      terminal_kind: number;
    };
    const terminalGrant = fromBinary(GrantSchema, grantRow.message);
    expect(grantRow.revoked).toBe(1);
    expect(grantRow.terminal_kind).toBe(1);
    expect(terminalGrant.revokedAt).toEqual(timestamp(idleAt));
    expect(terminalGrant.revokedByPrincipalUid).toBeUndefined();
    expect((database.query(
      "SELECT state, reason_kind FROM autonomy_session_endings",
    ).get() as { state: number; reason_kind: number })).toEqual({
      state: AutonomyState.EXPIRED,
      reason_kind: 3,
    });
    database.close(false);

    repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    repository.close();
  });
});
