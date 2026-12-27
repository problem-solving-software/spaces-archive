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
  AutonomySessionSchema,
  AutonomyState,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  type VerifiedAutonomyLeaseAuthority,
} from "./autonomy-lease-authority.ts";
import {
  bytesEqual,
  compareTimestamps,
  decodeStoredCanonical,
  sha256,
} from "./durable-space-ledger-support.ts";
import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger-errors.ts";

import {
  SQLiteBlob,
} from "./durable-space-ledger.ts";

export function requireDurableAutonomyAuthoritySourceInsideTransaction(
  database: Database,
  authority: VerifiedAutonomyLeaseAuthority,
): void {
  const session = database.query(
    `SELECT start.approval_ask_uid, start.message, start.message_sha256,
            start.immutable_start_sha256,
            live.state AS live_state,
            live.effective_deadline_seconds,
            live.effective_deadline_nanos,
            live.current_message, live.current_message_sha256,
            live.ended_audit_seq
     FROM autonomy_sessions AS start
     JOIN autonomy_session_liveness AS live
       ON live.autonomy_session_uid = start.autonomy_session_uid
     WHERE start.autonomy_session_uid = ?`,
  ).get(authority.autonomySessionUid) as {
    approval_ask_uid: string;
    message: SQLiteBlob;
    message_sha256: SQLiteBlob;
    immutable_start_sha256: SQLiteBlob;
    live_state: number;
    effective_deadline_seconds: number;
    effective_deadline_nanos: number;
    current_message: SQLiteBlob;
    current_message_sha256: SQLiteBlob;
    ended_audit_seq: SQLiteBlob | null;
  } | null;
  const checkedAt = decodeStoredCanonical(
    TimestampSchema,
    authority.checkedAtBytes,
    "autonomy authority checked_at is invalid",
  );
  const current = session === null
    ? undefined
    : decodeStoredCanonical(
      AutonomySessionSchema,
      session.current_message,
      "stored AutonomySession liveness is invalid",
    );
  if (
    session === null ||
    session.approval_ask_uid !== authority.approvalAskUid ||
    !bytesEqual(session.message_sha256, authority.sessionSha256) ||
    !bytesEqual(session.immutable_start_sha256, authority.sessionSha256) ||
    !bytesEqual(session.message, authority.sessionBytes) ||
    session.live_state !== AutonomyState.ACTIVE ||
    current?.state !== AutonomyState.ACTIVE ||
    current.autonomySessionUid !== authority.autonomySessionUid ||
    !bytesEqual(session.current_message_sha256, sha256(session.current_message)) ||
    session.ended_audit_seq !== null ||
    compareTimestamps(
      checkedAt,
      create(TimestampSchema, {
        seconds: BigInt(session.effective_deadline_seconds),
        nanos: session.effective_deadline_nanos,
      }),
    ) >= 0
  ) {
    throw new DurableLedgerInvariantError(
      "autonomy lease authority lacks exact durable Ask-created session truth",
    );
  }
  const approval = database.query(
    `SELECT 1
     FROM autonomy_ask_approvals
     WHERE ask_uid = ? AND autonomy_session_uid = ?`,
  ).get(authority.approvalAskUid, authority.autonomySessionUid);
  const grants = database.query(
    `SELECT link.ordinal, link.grant_uid, link.approval_grant_sha256,
            grant.message, grant.message_sha256
     FROM autonomy_session_grants AS link
     JOIN grants AS grant ON grant.grant_uid = link.grant_uid
     WHERE link.autonomy_session_uid = ?
     ORDER BY link.ordinal`,
  ).all(authority.autonomySessionUid) as Array<{
    ordinal: number;
    grant_uid: string;
    approval_grant_sha256: SQLiteBlob;
    message: SQLiteBlob;
    message_sha256: SQLiteBlob;
  }>;
  if (
    approval === null ||
    grants.length !== authority.grants.length ||
    grants.some((row, index) => {
      const resolved = authority.grants[index];
      return resolved === undefined ||
        row.ordinal !== index ||
        row.grant_uid !== resolved.grantUid ||
        !bytesEqual(row.approval_grant_sha256, resolved.messageSha256) ||
        !bytesEqual(row.message_sha256, resolved.messageSha256) ||
        !bytesEqual(row.message, resolved.messageBytes);
    })
  ) {
    throw new DurableLedgerInvariantError(
      "autonomy lease authority lacks exact durable Ask-created Grant truth",
    );
  }
}

export function insertAutonomyLeaseAuthorityInsideTransaction(
  database: Database,
  executionLeaseUid: string,
  authority: VerifiedAutonomyLeaseAuthority,
): void {
  database.query(
    `INSERT INTO execution_lease_autonomy_authority(
       execution_lease_uid, autonomy_session_uid, approval_ask_uid,
       checked_at, evaluation_revision_sha256, session_message,
       session_sha256, envelope_sha256, grant_set_sha256, binding_sha256
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    executionLeaseUid,
    authority.autonomySessionUid,
    authority.approvalAskUid,
    authority.checkedAtBytes,
    authority.evaluationRevisionSha256,
    authority.sessionBytes,
    authority.sessionSha256,
    authority.envelopeSha256,
    authority.grantSetSha256,
    authority.bindingSha256,
  );
  const insertGrant = database.query(
    `INSERT INTO execution_lease_autonomy_grants(
       execution_lease_uid, ordinal, grant_uid, message, message_sha256
     ) VALUES (?, ?, ?, ?, ?)`,
  );
  authority.grants.forEach((grant, ordinal) => {
    insertGrant.run(
      executionLeaseUid,
      ordinal,
      grant.grantUid,
      grant.messageBytes,
      grant.messageSha256,
    );
  });
}
