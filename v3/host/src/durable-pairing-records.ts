import { createHash } from "node:crypto";
import { fromBinary } from "@bufbuild/protobuf";
import { Database } from "bun:sqlite";
import type { PairingTranscript } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { PairingTranscriptSchema } from "../../sdk/ts/src/gen/spaces/v1/pairing_types_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import { HostSecurityInvariantError, bytesEqual } from "./durable-host-security-utils.ts";
import { canonicalSecuritySql } from "./durable-host-security-utils.ts";
import { validUid } from "./host-router.ts";

export const PAIRING_RECORDS_TABLE_SQL = `
CREATE TABLE pairing_records (
  pairing_ceremony_uid TEXT PRIMARY KEY,
  token_sha256 BLOB NOT NULL CHECK(length(token_sha256) = 32),
  claim_sha256 BLOB NOT NULL CHECK(length(claim_sha256) = 32),
  transcript BLOB,
  transcript_sha256 BLOB NOT NULL CHECK(length(transcript_sha256) = 32),
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL CHECK(expires_at_ms > created_at_ms),
  state_ref TEXT NOT NULL CHECK(state_ref IN ('awaiting-approval', 'approved', 'consumed', 'cancelled', 'expired')),
  host_approval_signature BLOB CHECK(host_approval_signature IS NULL OR length(host_approval_signature) = 64),
  client_signature BLOB CHECK(client_signature IS NULL OR length(client_signature) = 64),
  host_countersignature BLOB CHECK(host_countersignature IS NULL OR length(host_countersignature) = 64)
) STRICT;
`;

export type PairingRecordState = "awaiting-approval" | "approved" | "consumed" | "cancelled" | "expired";
export interface DurablePairingRecord {
  readonly pairingCeremonyUid: string;
  readonly tokenDigest: Uint8Array;
  readonly claimDigest: Uint8Array;
  readonly transcript?: PairingTranscript;
  readonly transcriptDigest: Uint8Array;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly state: PairingRecordState;
  readonly hostApprovalSignature?: Uint8Array;
  readonly clientSignature?: Uint8Array;
  readonly hostCountersignature?: Uint8Array;
}

type Row = {
  pairing_ceremony_uid: string; token_sha256: Uint8Array; claim_sha256: Uint8Array;
  transcript: Uint8Array | null; transcript_sha256: Uint8Array; created_at_ms: number;
  expires_at_ms: number; state_ref: PairingRecordState; host_approval_signature: Uint8Array | null;
  client_signature: Uint8Array | null; host_countersignature: Uint8Array | null;
};
const MAX_RECORDS = 128;

function fail(message: string): never { throw new HostSecurityInvariantError(message); }
function sha256(bytes: Uint8Array): Uint8Array { return new Uint8Array(createHash("sha256").update(bytes).digest()); }
function signature(value: Uint8Array | null, label: string): Uint8Array | undefined {
  if (value === null) return undefined;
  if (value.length !== 64) fail(`${label} is invalid`);
  return new Uint8Array(value);
}
function date(ms: number, label: string): Date {
  if (!Number.isSafeInteger(ms) || ms < -62_135_596_800_000 || ms > 253_402_300_799_999) fail(`${label} is invalid`);
  const result = new Date(ms);
  if (!Number.isFinite(result.getTime())) fail(`${label} is invalid`);
  return result;
}

export class DurablePairingRecords {
  constructor(private readonly database: Database, private readonly clock: () => Date = () => new Date()) {}

  validateStored(): void {
    const schema = this.database.query("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'pairing_records'").get() as { sql: string } | null;
    if (schema === null || canonicalSecuritySql(schema.sql) !== canonicalSecuritySql(PAIRING_RECORDS_TABLE_SQL)) fail("pairing records schema is invalid");
    const rows = this.database.query("SELECT pairing_ceremony_uid FROM pairing_records ORDER BY pairing_ceremony_uid LIMIT 129").all() as Array<{ pairing_ceremony_uid: string }>;
    if (rows.length > MAX_RECORDS) fail("pairing ceremony record capacity exceeded");
    for (const row of rows) this.read(row.pairing_ceremony_uid);
  }

  insertAccepted(input: { tokenDigest: Uint8Array; claimDigest: Uint8Array; transcript: PairingTranscript }): void {
    this.requireTransaction();
    if (input.tokenDigest.length !== 32 || input.claimDigest.length !== 32) fail("pairing digest is invalid");
    const canonical = canonicalProtoBytes(PairingTranscriptSchema, input.transcript);
    if (canonical.length === 0 || canonical.length > 16_384) fail("pairing transcript is invalid");
    if (!validUid(input.transcript.pairingCeremonyUid, "prc")) fail("pairing ceremony UID is invalid");
    if (input.transcript.createdAt === undefined || input.transcript.expiresAt === undefined) fail("pairing transcript timestamps are required");
    const createdMs = timestampMillis(input.transcript.createdAt, "pairing creation time");
    const expiresMs = timestampMillis(input.transcript.expiresAt, "pairing expiry time");
    date(createdMs, "pairing creation time");
    date(expiresMs, "pairing expiry time");
    if (expiresMs <= createdMs) fail("pairing expiry precedes creation");
    const now = this.clock().getTime();
    if (!Number.isFinite(now) || createdMs > now || now >= expiresMs) fail("pairing ceremony is expired");
    const count = this.database.query("SELECT COUNT(*) AS count FROM pairing_records").get() as { count: number };
    if (count.count >= MAX_RECORDS) fail("pairing ceremony record capacity exhausted");
    this.database.query(
      "INSERT INTO pairing_records(pairing_ceremony_uid, token_sha256, claim_sha256, transcript, transcript_sha256, created_at_ms, expires_at_ms, state_ref, host_approval_signature, client_signature, host_countersignature) VALUES (?, ?, ?, ?, ?, ?, ?, 'awaiting-approval', NULL, NULL, NULL)",
    ).run(input.transcript.pairingCeremonyUid, input.tokenDigest, input.claimDigest, canonical, sha256(canonical), createdMs, expiresMs);
  }

  /** Native challenges/claim admission contexts are ephemeral. Reopening the owning Host must
   * invalidate pending ceremonies rather than reconstruct approval authority from a transcript.
   * Preserve terminal records and all audit digests; caller commits the whole recovery atomically.
   */
  cancelPendingAfterRestart(): void {
    this.requireTransaction();
    const pending = this.database.query(
      "SELECT pairing_ceremony_uid FROM pairing_records WHERE state_ref IN ('awaiting-approval', 'approved') ORDER BY pairing_ceremony_uid LIMIT 129",
    ).all() as Array<{ pairing_ceremony_uid: string }>;
    if (pending.length > MAX_RECORDS) fail("pairing ceremony record capacity exceeded");
    for (const row of pending) this.terminate(row.pairing_ceremony_uid, "cancelled");
  }

  read(uid: string): DurablePairingRecord | undefined {
    const row = this.database.query("SELECT * FROM pairing_records WHERE pairing_ceremony_uid = ?").get(uid) as Row | null;
    if (row === null) return undefined;
    return this.validateRow(row);
  }

  approve(uid: string, hostApprovalSignature: Uint8Array, approvalWindow?: { notBeforeMs: number; expiresAtMs: number }): void {
    this.requireTransaction();
    if (hostApprovalSignature.length !== 64) fail("Host approval signature is invalid");
    const row = this.requiredRow(uid);
    if (row.state_ref !== "awaiting-approval") fail("pairing ceremony transition is invalid");
    this.requireLive(row, approvalWindow);
    this.database.query("UPDATE pairing_records SET state_ref = 'approved', host_approval_signature = ? WHERE pairing_ceremony_uid = ?")
      .run(hostApprovalSignature, uid);
  }

  consume(uid: string, clientSignature: Uint8Array, hostCountersignature: Uint8Array): void {
    this.requireTransaction();
    if (clientSignature.length !== 64 || hostCountersignature.length !== 64) fail("pairing signature is invalid");
    const row = this.requiredRow(uid);
    if (row.state_ref !== "approved") fail("pairing ceremony transition is invalid");
    this.requireLive(row);
    this.database.query("UPDATE pairing_records SET state_ref = 'consumed', transcript = NULL, client_signature = ?, host_countersignature = ? WHERE pairing_ceremony_uid = ?")
      .run(clientSignature, hostCountersignature, uid);
  }

  terminate(uid: string, state: "cancelled" | "expired"): void {
    this.requireTransaction();
    if (state !== "cancelled" && state !== "expired") fail("pairing ceremony transition is invalid");
    const row = this.requiredRow(uid);
    if (row.state_ref !== "awaiting-approval" && row.state_ref !== "approved") fail("pairing ceremony transition is invalid");
    if (state === "expired") {
      const now = this.clock().getTime();
      if (!Number.isFinite(now) || now < row.expires_at_ms) fail("pairing ceremony has not expired");
    }
    this.database.query("UPDATE pairing_records SET state_ref = ?, transcript = NULL WHERE pairing_ceremony_uid = ?")
      .run(state, uid);
  }

  private requireTransaction(): void {
    if (!this.database.inTransaction) fail("pairing record mutation requires a SQLite transaction");
  }
  private requiredRow(uid: string): Row {
    const row = this.database.query("SELECT * FROM pairing_records WHERE pairing_ceremony_uid = ?").get(uid) as Row | null;
    if (row === null) fail("pairing ceremony record does not exist");
    this.validateRow(row);
    return row;
  }
  private requireLive(row: Row, approvalWindow?: { notBeforeMs: number; expiresAtMs: number }): void {
    const now = this.clock().getTime();
    if (!Number.isFinite(now) || now < row.created_at_ms || now >= row.expires_at_ms) fail("pairing ceremony is expired");
    if (approvalWindow !== undefined && (!Number.isFinite(approvalWindow.notBeforeMs) ||
        !Number.isFinite(approvalWindow.expiresAtMs) || now < approvalWindow.notBeforeMs ||
        now >= approvalWindow.expiresAtMs)) fail("pairing approval window is invalid");
  }
  private validateRow(row: Row): DurablePairingRecord {
    if (!validUid(row.pairing_ceremony_uid, "prc")) fail("pairing ceremony record is invalid");
    if (!["awaiting-approval", "approved", "consumed", "cancelled", "expired"].includes(row.state_ref)) fail("pairing ceremony record is invalid");
    if (row.token_sha256.length !== 32 || row.claim_sha256.length !== 32 || row.transcript_sha256.length !== 32) fail("pairing ceremony record is invalid");
    const createdAt = date(row.created_at_ms, "pairing creation time");
    const expiresAt = date(row.expires_at_ms, "pairing expiry time");
    if (row.expires_at_ms <= row.created_at_ms) fail("pairing ceremony record is invalid");
    const terminal = row.state_ref === "consumed" || row.state_ref === "cancelled" || row.state_ref === "expired";
    if (terminal && row.transcript !== null) fail("pairing ceremony record retains transcript");
    let transcript: PairingTranscript | undefined;
    if (row.transcript !== null) {
      if (row.transcript.length === 0 || row.transcript.length > 16_384) fail("pairing ceremony record is invalid");
      try {
        transcript = fromBinary(PairingTranscriptSchema, row.transcript);
      } catch {
        fail("pairing ceremony record is invalid");
      }
    }
    if (transcript !== undefined) {
      const canonical = canonicalProtoBytes(PairingTranscriptSchema, transcript);
      if (canonical.length > 16_384 || !bytesEqual(new Uint8Array(row.transcript!), canonical) || !bytesEqual(sha256(canonical), row.transcript_sha256) || transcript.pairingCeremonyUid !== row.pairing_ceremony_uid || transcript.createdAt === undefined || transcript.expiresAt === undefined || timestampMillis(transcript.createdAt, "pairing creation time") !== row.created_at_ms || timestampMillis(transcript.expiresAt, "pairing expiry time") !== row.expires_at_ms) fail("pairing ceremony record is invalid");
    } else if (row.state_ref === "awaiting-approval" || row.state_ref === "approved") fail("pairing ceremony record is missing transcript");
    if (row.state_ref === "awaiting-approval" && row.host_approval_signature !== null) fail("pairing ceremony record is invalid");
    if (row.state_ref === "approved" && row.host_approval_signature?.length !== 64) fail("pairing ceremony record is invalid");
    if ((row.state_ref === "awaiting-approval" || row.state_ref === "approved" || row.state_ref === "cancelled" || row.state_ref === "expired") && (row.client_signature !== null || row.host_countersignature !== null)) fail("pairing ceremony record is invalid");
    if (row.state_ref === "consumed" && (row.host_approval_signature?.length !== 64 || row.client_signature?.length !== 64 || row.host_countersignature?.length !== 64)) fail("pairing ceremony record is invalid");
    return {
      pairingCeremonyUid: row.pairing_ceremony_uid,
      tokenDigest: new Uint8Array(row.token_sha256), claimDigest: new Uint8Array(row.claim_sha256),
      ...(transcript === undefined ? {} : { transcript }),
      transcriptDigest: new Uint8Array(row.transcript_sha256), createdAt, expiresAt, state: row.state_ref,
      ...(row.host_approval_signature === null ? {} : { hostApprovalSignature: signature(row.host_approval_signature, "Host approval signature")! }),
      ...(row.client_signature === null ? {} : { clientSignature: signature(row.client_signature, "Client signature")! }),
      ...(row.host_countersignature === null ? {} : { hostCountersignature: signature(row.host_countersignature, "Host countersignature")! }),
    };
  }
}

function timestampMillis(value: { seconds: bigint; nanos: number }, label: string): number {
  // These are Host-created timestamps from its millisecond clock, not caller-supplied deadlines.
  if (value.seconds < -62_135_596_800n || value.seconds > 253_402_300_799n) fail(`${label} is invalid`);
  if (!Number.isSafeInteger(Number(value.seconds)) || !Number.isInteger(value.nanos) || value.nanos < 0 || value.nanos > 999_999_999 || value.nanos % 1_000_000 !== 0) fail(`${label} is invalid`);
  const milliseconds = Number(value.seconds) * 1000 + Math.floor(value.nanos / 1_000_000);
  date(milliseconds, label);
  return milliseconds;
}
