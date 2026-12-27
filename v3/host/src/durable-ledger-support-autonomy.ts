/**
 * Support functions extracted from durable-space-ledger.ts (Task 1).
 *
 * Pure move: these were already free functions outside the repository class.
 * No behaviour change. Immutable split provenance: 60a32ef.
 */

import {
  clone,
  create,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";

import {
  AnswerCommitMode,
  type AutonomySession,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  AnswerAskRequest,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";
import {
  AnswerAskRequestSchema,
} from "../../sdk/ts/src/gen/spaces/v1/ask_service_pb.ts";

import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  AutonomyGenerationTeardownReceipt,
  AutonomyGenerationTeardownRequest,
  AutonomySessionOrderKey,
  DurableLedgerInvariantError,
  UTF8_ENCODER,
} from "./durable-space-ledger.ts";
import {
  bigintMinimum,
  compareUtf8,
  concatBytes,
  encodeSequence,
  framedSha256,
  requireMessage,
  timestampScalar,
} from "./durable-ledger-support-misc.ts";

export function autonomySessionEffectiveDeadline(
  session: AutonomySession,
): MessageShape<typeof TimestampSchema> {
  const expiresAt = requireMessage(
    session.expiresAt,
    "AutonomySession.expires_at",
  );
  let deadline = timestampScalar(expiresAt, "AutonomySession.expires_at");
  if (session.envelope?.idleTimeoutMs !== undefined) {
    const lastActivityAt = requireMessage(
      session.lastActivityAt,
      "AutonomySession.last_activity_at",
    );
    const idleDeadline = timestampScalar(
      lastActivityAt,
      "AutonomySession.last_activity_at",
    ) + session.envelope.idleTimeoutMs * 1_000_000n;
    deadline = bigintMinimum(deadline, idleDeadline);
  }
  return create(TimestampSchema, {
    seconds: deadline / 1_000_000_000n,
    nanos: Number(deadline % 1_000_000_000n),
  });
}

export function compareAutonomySessionOrderKey(
  left: AutonomySessionOrderKey,
  right: AutonomySessionOrderKey,
): number {
  return left.startedAuditSequence < right.startedAuditSequence
    ? -1
    : left.startedAuditSequence > right.startedAuditSequence
    ? 1
    : compareUtf8(left.autonomySessionUid, right.autonomySessionUid);
}

export function autonomyAnswerRequestIdentitySha256(
  request: AnswerAskRequest,
): Uint8Array {
  const normalized = clone(AnswerAskRequestSchema, request);
  const approvalDigest = normalized.detail.case === "autonomy" &&
      normalized.detail.value.userPresenceAssertion !== undefined
    ? new Uint8Array(
      normalized.detail.value.userPresenceAssertion.approvalDigestSha256,
    )
    : new Uint8Array();
  if (normalized.detail.case === "autonomy") {
    normalized.detail.value.userPresenceAssertion = undefined;
  }
  return framedSha256(
    "spaces.v1/autonomy-answer-request-identity/1",
    [
      canonicalProtoBytes(AnswerAskRequestSchema, normalized),
      approvalDigest,
    ],
  );
}

export function autonomyApprovalDecisionSha256(input: {
  readonly askUid: string;
  readonly sessionUid: string;
  readonly resolvedSeq: bigint;
  readonly selectedOptionKey: string;
  readonly askSha256: Uint8Array;
  readonly variantSha256: Uint8Array;
  readonly subjectSha256: Uint8Array;
  readonly approvalDigestSha256: Uint8Array;
  readonly securityRevisionSha256: Uint8Array;
  readonly evaluationRevisionSha256: Uint8Array;
  readonly sessionStartedAuditSeq: bigint;
  readonly promptResolvedAuditSeq: bigint;
}): Uint8Array {
  return framedSha256(
    "spaces.v1/autonomy-approval-decision/1",
    [
      UTF8_ENCODER.encode(input.askUid),
      UTF8_ENCODER.encode(input.sessionUid),
      encodeSequence(input.resolvedSeq),
      UTF8_ENCODER.encode(input.selectedOptionKey),
      input.askSha256,
      input.variantSha256,
      input.subjectSha256,
      input.approvalDigestSha256,
      input.securityRevisionSha256,
      input.evaluationRevisionSha256,
      encodeSequence(input.sessionStartedAuditSeq),
      encodeSequence(input.promptResolvedAuditSeq),
    ],
  );
}

export function autonomyAnswerDeliverySha256(
  askUid: string,
  sessionUid: string | undefined,
  committedMode: AnswerCommitMode,
  queuedAt: MessageShape<typeof TimestampSchema>,
): Uint8Array {
  return framedSha256(
    "spaces.v1/autonomy-answer-delivery/1",
    [
      UTF8_ENCODER.encode(askUid),
      sessionUid === undefined
        ? Uint8Array.of(0)
        : concatBytes(
          Uint8Array.of(1),
          UTF8_ENCODER.encode(sessionUid),
        ),
      encodeSequence(BigInt(committedMode)),
      canonicalProtoBytes(TimestampSchema, queuedAt),
    ],
  );
}

export function normalizeAutonomyPath(value: string): string {
  if (!value.startsWith("/") || value.includes("\0")) {
    throw new DurableLedgerInvariantError(
      "autonomy Grant path scope is not absolute",
    );
  }
  const parts: string[] = [];
  for (const part of value.split("/")) {
    if (part.length === 0 || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) {
        throw new DurableLedgerInvariantError(
          "autonomy Grant path escapes its root",
        );
      }
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return `/${parts.join("/")}`;
}

export function isAutonomyGenerationTeardownReceipt(
  value: AutonomyGenerationTeardownRequest | AutonomyGenerationTeardownReceipt,
): value is AutonomyGenerationTeardownReceipt {
  return "nativeProof" in value;
}
