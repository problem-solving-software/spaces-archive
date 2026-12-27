import { createHash } from "node:crypto";

import { create } from "@bufbuild/protobuf";
import { DurationSchema } from "@bufbuild/protobuf/wkt";

import type {
  GrantApproval,
  UserPresenceAssertion,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  ApprovalPurpose,
  GrantApprovalSchema,
  GrantAskAnswer_Choice,
  GrantAskAnswerSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import type {
  PublicSigningKey,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";
import {
  publicSigningKeyFingerprint,
  verifySessionAuthSignature,
} from "../../sdk/ts/src/session-auth.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  approvalSignaturePayload,
  approvalStatementSha256,
} from "./autonomy-approval.ts";

const SUBJECT_DOMAIN = utf8("spaces.v1/grant-approval-subject/1");
const USER_PRESENCE_METHOD = "spaces.user-presence/approval-key";

export type GrantApprovalChoice =
  | "allow_once"
  | "allow_time_window"
  | "allow_always"
  | "deny_once"
  | "deny_always";

export interface GrantApprovalProofContext {
  readonly approval: GrantApproval;
  readonly selectedOptionKey: GrantApprovalChoice;
  readonly effectiveValidForMs?: number;
  readonly assertion: UserPresenceAssertion;
  readonly hostUid: string;
  readonly clientUid: string;
  readonly principalUid: string;
  readonly askUid: string;
  readonly approvalKey: PublicSigningKey;
  readonly now: Date;
}

export type GrantApprovalVerificationRequest =
  Omit<GrantApprovalProofContext, "approvalKey">;

export interface PreparedGrantApprovalProof {
  readonly approvalDigestSha256: Uint8Array;
  readonly subjectDigestSha256: Uint8Array;
  readonly challengeNonceSha256: Uint8Array;
  readonly signingPayload: Uint8Array;
  readonly authorizationMethodRef: string;
}

export type GrantApprovalReplayContext =
  Omit<GrantApprovalVerificationRequest, "now">;

export interface VerifiedGrantApprovalReceipt {
  readonly approvalDigestSha256: Uint8Array;
  readonly subjectDigestSha256: Uint8Array;
  readonly challengeNonceSha256: Uint8Array;
  readonly securityRevisionSha256: Uint8Array;
  readonly authorizationMethodRef: string;
  readonly hostUid: string;
  readonly clientUid: string;
  readonly principalUid: string;
  readonly askUid: string;
  readonly selectedOptionKey: GrantApprovalChoice;
  readonly effectiveValidForMs?: number;
}

export class GrantApprovalProofError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GrantApprovalProofError";
  }
}

/**
 * Exact spec-07 §4.5 subject digest. The normalized GrantAskAnswer makes an
 * omitted caller duration indistinguishable from the Host-defaulted effective
 * duration that the human actually approved.
 */
export function grantApprovalSubjectSha256(
  approval: GrantApproval,
  selectedOptionKey: GrantApprovalChoice,
  effectiveValidForMs?: number,
): Uint8Array {
  const choice = grantApprovalChoice(selectedOptionKey);
  const window = selectedOptionKey === "allow_time_window";
  if (
    window
      ? effectiveValidForMs === undefined
      : effectiveValidForMs !== undefined
  ) {
    throw new GrantApprovalProofError(
      "effective duration must be present only for allow_time_window",
    );
  }
  const answer = create(GrantAskAnswerSchema, {
    choice,
    ...(effectiveValidForMs === undefined
      ? {}
      : { validFor: durationFromMilliseconds(effectiveValidForMs) }),
  });
  const approvalBytes = canonicalProtoBytes(GrantApprovalSchema, approval);
  const optionBytes = utf8(selectedOptionKey);
  const answerBytes = canonicalProtoBytes(GrantAskAnswerSchema, answer);
  return sha256(
    SUBJECT_DOMAIN,
    Uint8Array.of(0),
    uint64BigEndian(approvalBytes.byteLength),
    approvalBytes,
    uint64BigEndian(optionBytes.byteLength),
    optionBytes,
    uint64BigEndian(answerBytes.byteLength),
    answerBytes,
  );
}

export function prepareGrantApprovalProof(
  context: GrantApprovalProofContext,
): PreparedGrantApprovalProof {
  const prepared = prepareGrantApprovalReplayProof(context);
  const statement = context.assertion.statement!;
  const issuedAtMs = timestampMilliseconds(statement.issuedAt, "issued_at");
  const expiresAtMs = timestampMilliseconds(statement.expiresAt, "expires_at");
  const nowMs = context.now.getTime();
  if (
    !Number.isFinite(nowMs) ||
    issuedAtMs > nowMs ||
    expiresAtMs <= nowMs ||
    issuedAtMs >= expiresAtMs
  ) {
    throw new GrantApprovalProofError("approval assertion is not fresh");
  }
  const keyFingerprint = publicSigningKeyFingerprint(context.approvalKey);
  if (
    !sameBytes(
      keyFingerprint,
      context.assertion.approvalKeyFingerprintSha256,
    )
  ) {
    throw new GrantApprovalProofError(
      "approval key fingerprint is invalid",
    );
  }
  return prepared;
}

/**
 * Computes the immutable identity of a Grant approval attempt without consulting
 * current authority or wall-clock freshness. This is used only to recognize an
 * exact, already-successful security-journal receipt after a later ledger
 * failure; first use must still pass prepareGrantApprovalProof.
 */
export function prepareGrantApprovalReplayProof(
  context: GrantApprovalReplayContext,
): PreparedGrantApprovalProof {
  const {
    approval,
    selectedOptionKey,
    effectiveValidForMs,
    assertion,
    hostUid,
    clientUid,
    principalUid,
    askUid,
  } = context;
  const statement = assertion.statement;
  if (statement === undefined) {
    throw new GrantApprovalProofError("approval statement is missing");
  }
  if (statement.purpose !== ApprovalPurpose.GRANT) {
    throw new GrantApprovalProofError("approval statement purpose is not grant");
  }
  if (
    statement.hostUid !== hostUid ||
    statement.clientUid !== clientUid ||
    statement.principalUid !== principalUid ||
    statement.askUid !== askUid ||
    statement.selectedOptionKey !== selectedOptionKey
  ) {
    throw new GrantApprovalProofError(
      "approval statement identity binding is invalid",
    );
  }
  if (
    assertion.clientUid !== clientUid ||
    !sameBytes(assertion.challengeNonce, statement.challengeNonce) ||
    !sameTimestamp(assertion.issuedAt, statement.issuedAt) ||
    !sameTimestamp(assertion.expiresAt, statement.expiresAt)
  ) {
    throw new GrantApprovalProofError(
      "assertion mirrors do not match the statement",
    );
  }
  if (
    approval.challengeNonce.byteLength === 0 ||
    !sameBytes(approval.challengeNonce, statement.challengeNonce)
  ) {
    throw new GrantApprovalProofError("approval challenge binding is invalid");
  }
  const subjectDigestSha256 = grantApprovalSubjectSha256(
    approval,
    selectedOptionKey,
    effectiveValidForMs,
  );
  if (!sameBytes(subjectDigestSha256, statement.subjectDigestSha256)) {
    throw new GrantApprovalProofError("approval subject digest is invalid");
  }
  const approvalDigestSha256 = approvalStatementSha256(statement);
  if (!sameBytes(approvalDigestSha256, assertion.approvalDigestSha256)) {
    throw new GrantApprovalProofError("approval statement digest is invalid");
  }
  if (assertion.signature.byteLength === 0) {
    throw new GrantApprovalProofError("approval signature is missing");
  }
  return {
    approvalDigestSha256,
    subjectDigestSha256,
    challengeNonceSha256: sha256(assertion.challengeNonce),
    signingPayload: approvalSignaturePayload(approvalDigestSha256),
    authorizationMethodRef: USER_PRESENCE_METHOD,
  };
}

export function verifyPreparedGrantApprovalProof(
  assertion: UserPresenceAssertion,
  approvalKey: PublicSigningKey,
  prepared: PreparedGrantApprovalProof,
): void {
  if (
    !verifySessionAuthSignature(
      approvalKey,
      prepared.signingPayload,
      assertion.signature,
    )
  ) {
    throw new GrantApprovalProofError("approval signature is invalid");
  }
}

function grantApprovalChoice(
  value: GrantApprovalChoice,
): GrantAskAnswer_Choice {
  switch (value) {
    case "allow_once":
      return GrantAskAnswer_Choice.ALLOW_ONCE;
    case "allow_time_window":
      return GrantAskAnswer_Choice.ALLOW_TIME_WINDOW;
    case "allow_always":
      return GrantAskAnswer_Choice.ALLOW_ALWAYS;
    case "deny_once":
      return GrantAskAnswer_Choice.DENY_ONCE;
    case "deny_always":
      return GrantAskAnswer_Choice.DENY_ALWAYS;
  }
}

function durationFromMilliseconds(milliseconds: number) {
  if (
    !Number.isSafeInteger(milliseconds) ||
    milliseconds <= 0
  ) {
    throw new GrantApprovalProofError(
      "effective duration must be a positive safe integer",
    );
  }
  return create(DurationSchema, {
    seconds: BigInt(Math.floor(milliseconds / 1_000)),
    nanos: (milliseconds % 1_000) * 1_000_000,
  });
}

function timestampMilliseconds(
  value: UserPresenceAssertion["issuedAt"],
  field: string,
): number {
  if (value === undefined || value.nanos < 0 || value.nanos >= 1_000_000_000) {
    throw new GrantApprovalProofError(`approval ${field} is invalid`);
  }
  const seconds = Number(value.seconds);
  const milliseconds = seconds * 1_000 + value.nanos / 1_000_000;
  if (!Number.isSafeInteger(seconds) || !Number.isFinite(milliseconds)) {
    throw new GrantApprovalProofError(`approval ${field} is invalid`);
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

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength &&
    left.every((byte, index) => byte === right[index]);
}

function uint64BigEndian(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new GrantApprovalProofError("digest component length is invalid");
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

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}
