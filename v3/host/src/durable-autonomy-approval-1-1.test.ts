import { describe, expect, test } from "bun:test";
import {
  Database,
} from "bun:sqlite";
import {
  clone,
  create,
  fromBinary,
} from "@bufbuild/protobuf";
import {
  AutonomySessionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  RevokeAutonomySessionRequestSchema,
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
  CLIENT_UID,
  NOW,
  answerRequest,
  authorityOptions,
  createFixture,
  databasePath,
  digest,
  receipt,
  sequenceBytes,
} from "./durable-autonomy-approval-helpers.ts";

describe("durable initial autonomy approval", () => {
test("restart audit rejects a missing autonomy ending witness", () => {
    const path = databasePath();
    const options = authorityOptions();
    const repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const fixture = createFixture(repository);
    const approved = repository.answerAutonomyAskIdempotent(
      answerRequest(fixture, new Uint8Array(64).fill(0xdf), "idem_end_tamper"),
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
    repository.endAutonomySessionIdempotent(
      create(RevokeAutonomySessionRequestSchema, {
        autonomySessionUid: sessionUid!,
        idempotencyKey: "idem_end_tamper_stop",
      }),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      undefined,
      new Date(NOW.getTime() + 10_000),
    );
    repository.close();
    const database = new Database(path, { strict: true });
    database.exec(`
      DROP TRIGGER autonomy_session_endings_delete;
      DROP TRIGGER autonomy_session_grant_terminations_delete;
      DELETE FROM autonomy_session_grant_terminations;
      DELETE FROM autonomy_session_endings;
    `);
    database.close(false);
    expect(() =>
      new DurableSpaceLedgerRepository(path, () => NOW, options)
    ).toThrow("ending witness");
  });

test("restart audit rejects an orphan AutonomySession audit event", () => {
    const path = databasePath();
    const options = authorityOptions();
    const repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const fixture = createFixture(repository);
    repository.answerAutonomyAskIdempotent(
      answerRequest(
        fixture,
        new Uint8Array(64).fill(0xe3),
        "idem_orphan_audit",
      ),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      () => receipt(fixture),
      NOW,
    );
    repository.close();
    const database = new Database(path, { strict: true });
    const source = database.query(
      "SELECT envelope FROM grant_audit_records WHERE seq = ?",
    ).get(sequenceBytes(2n)) as { envelope: Uint8Array };
    const orphan = clone(
      EventEnvelopeSchema,
      fromBinary(EventEnvelopeSchema, source.envelope),
    );
    orphan.seq = 4n;
    const orphanBytes = canonicalProtoBytes(EventEnvelopeSchema, orphan);
    database.query(
      `INSERT INTO grant_audit_records(
         seq, envelope, actor_principal_uid, envelope_sha256
       ) VALUES (?, ?, ?, ?)`,
    ).run(
      sequenceBytes(orphan.seq),
      orphanBytes,
      "pri_00000000000070008000000000000001",
      digest(orphanBytes),
    );
    database.query(
      "UPDATE grant_audit_heads SET last_seq = ? WHERE singleton = 1",
    ).run(sequenceBytes(orphan.seq));
    database.close(false);
    expect(() =>
      new DurableSpaceLedgerRepository(path, () => NOW, options)
    ).toThrow("audit event lacks its exact projection");
  });

test("restart audit rejects a coherently rewritten terminal mission snapshot", () => {
    const path = databasePath();
    const options = authorityOptions();
    const repository = new DurableSpaceLedgerRepository(path, () => NOW, options);
    const fixture = createFixture(repository);
    const approved = repository.answerAutonomyAskIdempotent(
      answerRequest(
        fixture,
        new Uint8Array(64).fill(0xe4),
        "idem_terminal_rewrite",
      ),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      CLIENT_UID,
      () => receipt(fixture),
      NOW,
    );
    const outcome = approved.response.ask?.resolution?.outcome;
    const autonomySessionUid = outcome?.case === "answer" &&
        outcome.value.detail.case === "autonomy"
      ? outcome.value.detail.value.autonomySessionUid
      : undefined;
    repository.endAutonomySessionIdempotent(
      create(RevokeAutonomySessionRequestSchema, {
        autonomySessionUid: autonomySessionUid!,
        idempotencyKey: "idem_terminal_rewrite_stop",
      }),
      "pri_00000000000070008000000000000001",
      "prt_owner",
      undefined,
      new Date(NOW.getTime() + 10_000),
    );
    repository.close();

    const database = new Database(path, { strict: true });
    database.exec(`
      DROP TRIGGER autonomy_session_liveness_update;
      DROP TRIGGER autonomy_session_versions_update;
      DROP TRIGGER grant_audit_records_update;
    `);
    const live = database.query(
      `SELECT current_message, ended_audit_seq
       FROM autonomy_session_liveness
       WHERE autonomy_session_uid = ?`,
    ).get(autonomySessionUid!) as {
      current_message: Uint8Array;
      ended_audit_seq: Uint8Array;
    };
    const rewritten = clone(
      AutonomySessionSchema,
      fromBinary(AutonomySessionSchema, live.current_message),
    );
    rewritten.missionSummary = "rewritten after authorization";
    const rewrittenBytes = canonicalProtoBytes(
      AutonomySessionSchema,
      rewritten,
    );
    const rewrittenSha256 = digest(rewrittenBytes);
    database.query(
      `UPDATE autonomy_session_liveness
       SET current_message = ?, current_message_sha256 = ?
       WHERE autonomy_session_uid = ?`,
    ).run(rewrittenBytes, rewrittenSha256, autonomySessionUid!);
    database.query(
      `UPDATE autonomy_session_versions
       SET message = ?, message_sha256 = ?
       WHERE autonomy_session_uid = ? AND valid_to_audit_seq IS NULL`,
    ).run(rewrittenBytes, rewrittenSha256, autonomySessionUid!);
    const auditRow = database.query(
      "SELECT envelope FROM grant_audit_records WHERE seq = ?",
    ).get(live.ended_audit_seq) as { envelope: Uint8Array };
    const endedEnvelope = clone(
      EventEnvelopeSchema,
      fromBinary(EventEnvelopeSchema, auditRow.envelope),
    );
    if (
      endedEnvelope.event.case !== "grantAudit" ||
      endedEnvelope.event.value.kind.case !== "autonomySessionEnded"
    ) {
      throw new Error("test fixture lost its terminal audit");
    }
    endedEnvelope.event.value.kind.value.session = rewritten;
    const endedEnvelopeBytes = canonicalProtoBytes(
      EventEnvelopeSchema,
      endedEnvelope,
    );
    database.query(
      `UPDATE grant_audit_records
       SET envelope = ?, envelope_sha256 = ?
       WHERE seq = ?`,
    ).run(
      endedEnvelopeBytes,
      digest(endedEnvelopeBytes),
      live.ended_audit_seq,
    );
    database.exec(`
      CREATE TRIGGER grant_audit_records_update
      BEFORE UPDATE ON grant_audit_records BEGIN
        SELECT RAISE(ABORT, 'Grant audit record is immutable');
      END;
    `);
    database.close(false);
    expect(() =>
      new DurableSpaceLedgerRepository(path, () => NOW, options)
    ).toThrow("AutonomySession version history is invalid");
  });
});
