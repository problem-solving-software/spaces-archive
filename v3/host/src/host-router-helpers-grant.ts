/**
 * Free helper functions extracted from host-router.ts. Pure move: these already
 * sat outside every class in the module. Behaviour unchanged.
 */

import {
  create,
} from "@bufbuild/protobuf";
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";
import {
  EvaluateGrantResponse_DenyCause,
  GrantDecision as GrantDecisionValue,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";

import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger.ts";

import {
  PrincipalAuthorizationUnavailableError,
} from "./principal-authorization-coordinator.ts";
import {
  HostSecurityInvariantError,
} from "./durable-host-security.ts";

import {
  GRANT_AUDIT_CURSOR_PLAINTEXT_BYTES,
  MAX_GRANT_AUDIT_CURSOR_ENVELOPE_BYTES,
} from "./grant-audit-page-cursor.ts";
import {
  GrantResult,
  RoutedRequest,
} from "./host-router.ts";
import {
  askFailure,
} from "./host-router-helpers-ask.ts";
import {
  bytesEqual,
  notFound,
  protocolError,
  routedError,
  validRevision,
  validSequenceString,
  validUid,
} from "./host-router-helpers-misc.ts";

export function grantAskFailure(
  requestUid: string,
  error: unknown,
): RoutedRequest {
  if (error instanceof PrincipalAuthorizationUnavailableError) {
    return routedError(
      requestUid,
      create(ErrorSchema, {
        code: ErrorCode.UNAVAILABLE,
        message: error.message,
        retryable: true,
      }),
    );
  }
  if (error instanceof HostSecurityInvariantError) {
    return routedError(
      requestUid,
      protocolError(ErrorCode.FAILED_PRECONDITION, error.message),
    );
  }
  return askFailure(requestUid, error);
}

export function createGrantFailure(
  requestUid: string,
  error: unknown,
): RoutedRequest {
  if (error instanceof PrincipalAuthorizationUnavailableError) {
    return routedError(
      requestUid,
      create(ErrorSchema, {
        code: ErrorCode.UNAVAILABLE,
        message: error.message,
        retryable: true,
      }),
    );
  }
  if (!(error instanceof DurableLedgerInvariantError)) {
    return routedError(
      requestUid,
      protocolError(ErrorCode.INTERNAL, "durable CreateGrant failed"),
    );
  }
  if (
    error.message.includes("lacks cleanup proof") ||
    error.message.includes("lacks Worker generation") ||
    error.message.includes("lacks Worker control binding")
  ) {
    return routedError(
      requestUid,
      create(ErrorSchema, {
        code: ErrorCode.UNAVAILABLE,
        message: error.message,
        retryable: true,
      }),
    );
  }
  if (
    error.message.includes("lacks core.grants") ||
    error.message.includes("authorization requires unavailable PROMPT") ||
    error.message.includes("actor Principal is disabled") ||
    error.message.includes("actor Participant is inactive")
  ) {
    return routedError(
      requestUid,
      protocolError(ErrorCode.PERMISSION_DENIED, "Grant denied"),
    );
  }
  const precondition = [
    "not grantable",
    "hard-blocked",
    "grantee Principal is disabled",
    "participant is inactive",
    "participant is not admitted",
    "path scope requires",
  ].some((fragment) => error.message.includes(fragment));
  if (precondition) {
    return routedError(
      requestUid,
      protocolError(ErrorCode.FAILED_PRECONDITION, error.message),
    );
  }
  const invalid = [
    "idempotency key",
    "capability",
    "principal_uid",
    "participant_uid",
    "level and decision",
    "scope must be specified",
    "host-wide scope",
    "Space scope",
    "Terminal scope",
    "expires_at",
  ].some((fragment) => error.message.includes(fragment));
  return routedError(
    requestUid,
    protocolError(
      invalid ? ErrorCode.INVALID_ARGUMENT : ErrorCode.FAILED_PRECONDITION,
      error.message,
    ),
  );
}

export function grantRevocationFailure(
  requestUid: string,
  error: unknown,
): RoutedRequest {
  if (!(error instanceof DurableLedgerInvariantError)) {
    return routedError(
      requestUid,
      protocolError(ErrorCode.INTERNAL, "durable Grant revocation failed"),
    );
  }
  if (error.message === "Grant not found") {
    return notFound(requestUid, "Grant");
  }
  if (
    error.message.includes("lacks cleanup proof") ||
    error.message.includes("lacks Worker generation") ||
    error.message.includes("lacks Worker control binding")
  ) {
    return routedError(
      requestUid,
      create(ErrorSchema, {
        code: ErrorCode.UNAVAILABLE,
        message: error.message,
        retryable: true,
      }),
    );
  }
  if (
    error.message.includes("lacks core.grants") ||
    error.message.includes("authorization requires unavailable PROMPT") ||
    error.message.includes("actor Principal is disabled") ||
    error.message.includes("actor Participant is inactive")
  ) {
    return routedError(
      requestUid,
      protocolError(ErrorCode.PERMISSION_DENIED, "Grant denied"),
    );
  }
  return routedError(
    requestUid,
    protocolError(
      error.message.includes("idempotency key")
        ? ErrorCode.INVALID_ARGUMENT
        : ErrorCode.FAILED_PRECONDITION,
      error.message,
    ),
  );
}

export type GrantPageCursor = {
  readonly v: 1;
  readonly k: "grants";
  readonly p: string;
  readonly r: number;
  readonly f: string;
  readonly q: string;
  readonly c: string;
  readonly l: string;
};

export type GrantAuditPageCursor = {
  readonly v: 1;
  readonly k: "grant-audit";
  readonly p: string;
  readonly r: number;
  readonly f: string;
  readonly q: string;
  readonly s: string;
};

export const GRANT_CURSOR_AAD = Buffer.from(
  "spaceskit:grant-page-cursor:v1",
  "utf8",
);

export const GRANT_CURSOR_PLAINTEXT_BYTES = 512;

export const MAX_GRANT_CURSOR_ENVELOPE_BYTES =
  12 + 16 + GRANT_CURSOR_PLAINTEXT_BYTES;

export const GRANT_AUDIT_CURSOR_AAD = Buffer.from(
  "spaceskit:grant-audit-page-cursor:v1",
  "utf8",
);

export function grantAuditFilterBinding(
  keyMaterial: Uint8Array,
  filter: string,
): string {
  return createHmac("sha256", keyMaterial)
    .update("spaceskit:grant-audit-page-filter:v1\0")
    .update(filter, "utf8")
    .digest("base64url");
}

export function encodeGrantAuditCursor(
  keyMaterial: Uint8Array,
  cursor: GrantAuditPageCursor,
): string {
  const key = createHmac("sha256", keyMaterial)
    .update("spaceskit:grant-audit-page-cursor:key:v1\0")
    .digest();
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(GRANT_AUDIT_CURSOR_AAD);
  const ciphertext = Buffer.concat([
    cipher.update(paddedGrantAuditCursorBytes(cursor)),
    cipher.final(),
  ]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext])
    .toString("base64url");
}

export function decodeGrantAuditCursor(
  keyMaterial: Uint8Array,
  token: string,
): GrantAuditPageCursor | Error {
  try {
    const envelope = Buffer.from(token, "base64url");
    if (
      envelope.toString("base64url") !== token ||
      envelope.byteLength <= 28 ||
      envelope.byteLength > MAX_GRANT_AUDIT_CURSOR_ENVELOPE_BYTES
    ) {
      return new Error("Grant audit cursor envelope is invalid");
    }
    const key = createHmac("sha256", keyMaterial)
      .update("spaceskit:grant-audit-page-cursor:key:v1\0")
      .digest();
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      envelope.subarray(0, 12),
    );
    decipher.setAAD(GRANT_AUDIT_CURSOR_AAD);
    decipher.setAuthTag(envelope.subarray(12, 28));
    const plaintext = Buffer.concat([
      decipher.update(envelope.subarray(28)),
      decipher.final(),
    ]);
    const cursor = parseGrantAuditCursor(
      JSON.parse(plaintext.toString("utf8")) as unknown,
    );
    if (
      cursor instanceof Error ||
      !bytesEqual(plaintext, paddedGrantAuditCursorBytes(cursor))
    ) {
      return new Error("Grant audit cursor payload is invalid");
    }
    return cursor;
  } catch {
    return new Error("Grant audit cursor is invalid");
  }
}

export function parseGrantAuditCursor(
  value: unknown,
): GrantAuditPageCursor | Error {
  if (!Array.isArray(value)) {
    return new Error("Grant audit cursor payload is not an array");
  }
  const [
    version,
    kind,
    principalUid,
    revision,
    filter,
    sequence,
    lastSequence,
  ] = value;
  if (
    value.length !== 7 ||
    version !== 1 ||
    kind !== "grant-audit" ||
    typeof principalUid !== "string" ||
    !validUid(principalUid, "pri") ||
    !validRevision(revision) ||
    typeof filter !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(filter) ||
    !validSequenceString(sequence) ||
    !validSequenceString(lastSequence) ||
    BigInt(lastSequence) === 0n ||
    BigInt(lastSequence) > BigInt(sequence)
  ) {
    return new Error("Grant audit cursor fields are invalid");
  }
  return {
    v: 1,
    k: "grant-audit",
    p: principalUid,
    r: revision,
    f: filter,
    q: sequence,
    s: lastSequence,
  };
}

export function grantAuditCursorBytes(
  cursor: GrantAuditPageCursor,
): Uint8Array {
  return Buffer.from(JSON.stringify([
    cursor.v,
    cursor.k,
    cursor.p,
    cursor.r,
    cursor.f,
    cursor.q,
    cursor.s,
  ]), "utf8");
}

export function paddedGrantAuditCursorBytes(
  cursor: GrantAuditPageCursor,
): Uint8Array {
  const payload = grantAuditCursorBytes(cursor);
  if (payload.byteLength > GRANT_AUDIT_CURSOR_PLAINTEXT_BYTES) {
    throw new TypeError("Grant audit cursor payload is too large");
  }
  const padded = Buffer.alloc(GRANT_AUDIT_CURSOR_PLAINTEXT_BYTES, 0x20);
  padded.set(payload);
  return padded;
}

export function grantFilterBinding(
  keyMaterial: Uint8Array,
  filter: string,
): string {
  return createHmac("sha256", keyMaterial)
    .update("spaceskit:grant-page-filter:v1\0")
    .update(filter, "utf8")
    .digest("base64url");
}

export function encodeGrantCursor(
  keyMaterial: Uint8Array,
  cursor: GrantPageCursor,
): string {
  const key = createHmac("sha256", keyMaterial)
    .update("spaceskit:grant-page-cursor:key:v1\0")
    .digest();
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(GRANT_CURSOR_AAD);
  const ciphertext = Buffer.concat([
    cipher.update(paddedGrantCursorBytes(cursor)),
    cipher.final(),
  ]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext])
    .toString("base64url");
}

export function decodeGrantCursor(
  keyMaterial: Uint8Array,
  token: string,
): GrantPageCursor | Error {
  try {
    const envelope = Buffer.from(token, "base64url");
    if (
      envelope.toString("base64url") !== token ||
      envelope.byteLength <= 28 ||
      envelope.byteLength > MAX_GRANT_CURSOR_ENVELOPE_BYTES
    ) {
      return new Error("Grant cursor envelope is invalid");
    }
    const key = createHmac("sha256", keyMaterial)
      .update("spaceskit:grant-page-cursor:key:v1\0")
      .digest();
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      envelope.subarray(0, 12),
    );
    decipher.setAAD(GRANT_CURSOR_AAD);
    decipher.setAuthTag(envelope.subarray(12, 28));
    const plaintext = Buffer.concat([
      decipher.update(envelope.subarray(28)),
      decipher.final(),
    ]);
    const cursor = parseGrantCursor(
      JSON.parse(plaintext.toString("utf8")) as unknown,
    );
    if (
      cursor instanceof Error ||
      !bytesEqual(plaintext, paddedGrantCursorBytes(cursor))
    ) {
      return new Error("Grant cursor payload is invalid");
    }
    return cursor;
  } catch {
    return new Error("Grant cursor is invalid");
  }
}

export function parseGrantCursor(value: unknown): GrantPageCursor | Error {
  if (!Array.isArray(value)) {
    return new Error("Grant cursor payload is not an array");
  }
  const [
    version,
    kind,
    principalUid,
    revision,
    filter,
    sequence,
    createdSequence,
    grantUid,
  ] = value;
  if (
    value.length !== 8 ||
    version !== 1 ||
    kind !== "grants" ||
    typeof principalUid !== "string" ||
    !validUid(principalUid, "pri") ||
    !validRevision(revision) ||
    typeof filter !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(filter) ||
    !validSequenceString(sequence) ||
    !validSequenceString(createdSequence) ||
    BigInt(createdSequence) === 0n ||
    typeof grantUid !== "string" ||
    !validUid(grantUid, "grt")
  ) {
    return new Error("Grant cursor fields are invalid");
  }
  return {
    v: 1,
    k: "grants",
    p: principalUid,
    r: revision,
    f: filter,
    q: sequence,
    c: createdSequence,
    l: grantUid,
  };
}

export function grantCursorBytes(cursor: GrantPageCursor): Uint8Array {
  return Buffer.from(JSON.stringify([
    cursor.v,
    cursor.k,
    cursor.p,
    cursor.r,
    cursor.f,
    cursor.q,
    cursor.c,
    cursor.l,
  ]), "utf8");
}

export function paddedGrantCursorBytes(cursor: GrantPageCursor): Uint8Array {
  const payload = grantCursorBytes(cursor);
  if (payload.byteLength > GRANT_CURSOR_PLAINTEXT_BYTES) {
    throw new TypeError("Grant cursor payload is too large");
  }
  const padded = Buffer.alloc(GRANT_CURSOR_PLAINTEXT_BYTES, 0x20);
  padded.set(payload);
  return padded;
}

export const defaultDeniedGrant: GrantResult = {
  allowed: false,
  decision: GrantDecisionValue.DENY,
  denyCause: EvaluateGrantResponse_DenyCause.DEFAULT,
};
