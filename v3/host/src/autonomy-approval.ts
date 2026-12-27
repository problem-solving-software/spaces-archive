import { createHash } from "node:crypto";

import type {
  ApprovalStatement,
  AutonomyApproval,
  AutonomyApprovalVariant,
  UserPresenceAssertion,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ApprovalPurpose,
  ApprovalStatementSchema,
  AutonomyApprovalSchema,
  AutonomyApprovalVariantSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  PublicSigningKey,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import { publicSigningKeyFingerprint, verifySessionAuthSignature } from
  "../../sdk/ts/src/session-auth.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";

const SUBJECT_DOMAIN = utf8("spaces.v1/autonomy-approval-subject/1");
const STATEMENT_DOMAIN = utf8("spaces.v1/approval-statement");
const SIGNATURE_DOMAIN = utf8("spaces.v1/user-presence-approval");
const USER_PRESENCE_METHOD = "spaces.user-presence/approval-key";

export interface AutonomyApprovalProofContext {
  readonly approval: AutonomyApproval;
  readonly selectedVariant: AutonomyApprovalVariant;
  readonly selectedOptionKey: string;
  readonly assertion: UserPresenceAssertion;
  readonly hostUid: string;
  readonly clientUid: string;
  readonly principalUid: string;
  readonly askUid: string;
  readonly approvalKey: PublicSigningKey;
  readonly now: Date;
}

export type AutonomyApprovalVerificationRequest =
  Omit<AutonomyApprovalProofContext, "approvalKey">;

export interface PreparedAutonomyApprovalProof {
  readonly approvalDigestSha256: Uint8Array;
  readonly subjectDigestSha256: Uint8Array;
  readonly challengeNonceSha256: Uint8Array;
  readonly signingPayload: Uint8Array;
  readonly authorizationMethodRef: string;
}

export interface VerifiedAutonomyApprovalReceipt {
  readonly approvalDigestSha256: Uint8Array;
  readonly subjectDigestSha256: Uint8Array;
  readonly challengeNonceSha256: Uint8Array;
  readonly securityRevisionSha256: Uint8Array;
  readonly authorizationMethodRef: string;
  readonly hostUid: string;
  readonly clientUid: string;
  readonly principalUid: string;
  readonly askUid: string;
  readonly selectedOptionKey: string;
}

export class AutonomyApprovalProofError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutonomyApprovalProofError";
  }
}

/**
 * Exact spec-07 §4.9 subject digest. Length framing is fixed-width and big-endian so the
 * concatenation cannot be parsed in more than one way in any supported language.
 */
export function autonomyApprovalSubjectSha256(
  approval: AutonomyApproval,
  selectedVariant: AutonomyApprovalVariant,
  selectedOptionKey: string,
): Uint8Array {
  if (selectedOptionKey.length === 0) {
    throw new AutonomyApprovalProofError("selected option key is empty");
  }
  const approvalBytes = canonicalProtoBytes(AutonomyApprovalSchema, approval);
  const variantBytes = canonicalProtoBytes(
    AutonomyApprovalVariantSchema,
    selectedVariant,
  );
  const optionBytes = utf8(selectedOptionKey);
  return sha256(
    SUBJECT_DOMAIN,
    Uint8Array.of(0),
    uint64BigEndian(approvalBytes.byteLength),
    approvalBytes,
    uint64BigEndian(variantBytes.byteLength),
    variantBytes,
    uint64BigEndian(optionBytes.byteLength),
    optionBytes,
  );
}

export function approvalStatementSha256(
  statement: ApprovalStatement,
): Uint8Array {
  return sha256(
    STATEMENT_DOMAIN,
    Uint8Array.of(0),
    canonicalProtoBytes(ApprovalStatementSchema, statement),
  );
}

export function approvalSignaturePayload(
  approvalDigestSha256: Uint8Array,
): Uint8Array {
  requireDigest(approvalDigestSha256, "approval digest");
  return concat(SIGNATURE_DOMAIN, Uint8Array.of(0), approvalDigestSha256);
}

/**
 * Performs every exact state/binding check before the repository consumes the challenge. The
 * returned payload is the boundary immediately before the first cryptographic verification
 * attempt, which is where the challenge becomes single-use even when signature verification
 * fails.
 */
export function prepareAutonomyApprovalProof(
  context: AutonomyApprovalProofContext,
): PreparedAutonomyApprovalProof {
  const {
    approval,
    selectedVariant,
    selectedOptionKey,
    assertion,
    hostUid,
    clientUid,
    principalUid,
    askUid,
    approvalKey,
    now,
  } = context;
  const statement = assertion.statement;
  if (statement === undefined) {
    throw new AutonomyApprovalProofError("approval statement is missing");
  }
  if (statement.purpose !== ApprovalPurpose.AUTONOMY) {
    throw new AutonomyApprovalProofError("approval statement purpose is not autonomy");
  }
  if (
    statement.hostUid !== hostUid ||
    statement.clientUid !== clientUid ||
    statement.principalUid !== principalUid ||
    statement.askUid !== askUid ||
    statement.selectedOptionKey !== selectedOptionKey
  ) {
    throw new AutonomyApprovalProofError("approval statement identity binding is invalid");
  }
  if (
    assertion.clientUid !== clientUid ||
    !sameBytes(assertion.challengeNonce, statement.challengeNonce) ||
    !sameTimestamp(assertion.issuedAt, statement.issuedAt) ||
    !sameTimestamp(assertion.expiresAt, statement.expiresAt)
  ) {
    throw new AutonomyApprovalProofError("assertion mirrors do not match the statement");
  }
  if (
    approval.challengeNonce.byteLength === 0 ||
    !sameBytes(approval.challengeNonce, statement.challengeNonce)
  ) {
    throw new AutonomyApprovalProofError("approval challenge binding is invalid");
  }
  const issuedAtMs = timestampMilliseconds(statement.issuedAt, "issued_at");
  const expiresAtMs = timestampMilliseconds(statement.expiresAt, "expires_at");
  const nowMs = now.getTime();
  if (
    !Number.isFinite(nowMs) ||
    issuedAtMs > nowMs ||
    expiresAtMs <= nowMs ||
    issuedAtMs >= expiresAtMs
  ) {
    throw new AutonomyApprovalProofError("approval assertion is not fresh");
  }
  const subjectDigestSha256 = autonomyApprovalSubjectSha256(
    approval,
    selectedVariant,
    selectedOptionKey,
  );
  if (!sameBytes(subjectDigestSha256, statement.subjectDigestSha256)) {
    throw new AutonomyApprovalProofError("approval subject digest is invalid");
  }
  const approvalDigestSha256 = approvalStatementSha256(statement);
  if (!sameBytes(approvalDigestSha256, assertion.approvalDigestSha256)) {
    throw new AutonomyApprovalProofError("approval statement digest is invalid");
  }
  const keyFingerprint = publicSigningKeyFingerprint(approvalKey);
  if (!sameBytes(keyFingerprint, assertion.approvalKeyFingerprintSha256)) {
    throw new AutonomyApprovalProofError("approval key fingerprint is invalid");
  }
  if (assertion.signature.byteLength === 0) {
    throw new AutonomyApprovalProofError("approval signature is missing");
  }
  return {
    approvalDigestSha256,
    subjectDigestSha256,
    challengeNonceSha256: sha256(assertion.challengeNonce),
    signingPayload: approvalSignaturePayload(approvalDigestSha256),
    authorizationMethodRef: USER_PRESENCE_METHOD,
  };
}

export function verifyPreparedAutonomyApprovalProof(
  assertion: UserPresenceAssertion,
  approvalKey: PublicSigningKey,
  prepared: PreparedAutonomyApprovalProof,
): void {
  if (
    !verifySessionAuthSignature(
      approvalKey,
      prepared.signingPayload,
      assertion.signature,
    )
  ) {
    throw new AutonomyApprovalProofError("approval signature is invalid");
  }
}

function timestampMilliseconds(
  value: UserPresenceAssertion["issuedAt"],
  field: string,
): number {
  if (value === undefined || value.nanos < 0 || value.nanos >= 1_000_000_000) {
    throw new AutonomyApprovalProofError(`approval ${field} is invalid`);
  }
  const seconds = Number(value.seconds);
  const milliseconds = seconds * 1_000 + value.nanos / 1_000_000;
  if (!Number.isSafeInteger(seconds) || !Number.isFinite(milliseconds)) {
    throw new AutonomyApprovalProofError(`approval ${field} is invalid`);
  }
  return milliseconds;
}

function sameTimestamp(
  left: UserPresenceAssertion["issuedAt"],
  right: UserPresenceAssertion["issuedAt"],
): boolean {
  return left === undefined
    ? right === undefined
    : right !== undefined &&
      left.seconds === right.seconds &&
      left.nanos === right.nanos;
}

function requireDigest(value: Uint8Array, field: string): void {
  if (value.byteLength !== 32) {
    throw new AutonomyApprovalProofError(`${field} must be 32 bytes`);
  }
}

function uint64BigEndian(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new AutonomyApprovalProofError("digest component length is invalid");
  }
  const result = new Uint8Array(8);
  new DataView(result.buffer).setBigUint64(0, BigInt(value), false);
  return result;
}

function sha256(...parts: readonly Uint8Array[]): Uint8Array {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return new Uint8Array(hash.digest());
}

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength &&
    left.every((value, index) => value === right[index]);
}

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}
