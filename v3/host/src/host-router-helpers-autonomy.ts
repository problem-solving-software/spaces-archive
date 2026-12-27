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
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";

import {
  DurableLedgerInvariantError,
} from "./durable-space-ledger.ts";
import {
  HostWorkerExecutionError,
} from "./host-worker-execution-coordinator.ts";

import {
  AUTONOMY_SESSION_CURSOR_PLAINTEXT_BYTES,
  MAX_AUTONOMY_SESSION_CURSOR_ENVELOPE_BYTES,
} from "./autonomy-session-page-cursor.ts";
import {
  RoutedRequest,
} from "./host-router.ts";
import {
  bytesEqual,
  notFound,
  protocolError,
  routedError,
  validRevision,
  validSequenceString,
  validUid,
} from "./host-router-helpers-misc.ts";

export function autonomySessionRevocationFailure(
  requestUid: string,
  error: unknown,
): RoutedRequest {
  if (error instanceof HostWorkerExecutionError) {
    return routedError(
      requestUid,
      create(ErrorSchema, {
        code: ErrorCode.UNAVAILABLE,
        message: "AutonomySession cleanup ownership is temporarily unavailable",
        retryable: true,
      }),
    );
  }
  if (!(error instanceof DurableLedgerInvariantError)) {
    return routedError(
      requestUid,
      protocolError(
        ErrorCode.INTERNAL,
        "durable AutonomySession revocation failed",
      ),
    );
  }
  if (error.message === "AutonomySession does not exist") {
    return notFound(requestUid, "AutonomySession");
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

export type AutonomySessionPageCursor = {
  readonly v: 1;
  readonly k: "autonomy-sessions";
  readonly p: string;
  readonly r: number;
  readonly f: string;
  readonly q: string;
  readonly s: string;
  readonly l: string;
};

export const AUTONOMY_SESSION_CURSOR_AAD = Buffer.from(
  "spaceskit:autonomy-session-page-cursor:v1",
  "utf8",
);

export function autonomySessionFilterBinding(
  keyMaterial: Uint8Array,
  filter: string,
): string {
  return createHmac("sha256", keyMaterial)
    .update("spaceskit:autonomy-session-page-filter:v1\0")
    .update(filter, "utf8")
    .digest("base64url");
}

export function encodeAutonomySessionCursor(
  keyMaterial: Uint8Array,
  cursor: AutonomySessionPageCursor,
): string {
  const key = createHmac("sha256", keyMaterial)
    .update("spaceskit:autonomy-session-page-cursor:key:v1\0")
    .digest();
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(AUTONOMY_SESSION_CURSOR_AAD);
  const ciphertext = Buffer.concat([
    cipher.update(paddedAutonomySessionCursorBytes(cursor)),
    cipher.final(),
  ]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext])
    .toString("base64url");
}

export function decodeAutonomySessionCursor(
  keyMaterial: Uint8Array,
  token: string,
): AutonomySessionPageCursor | Error {
  try {
    const envelope = Buffer.from(token, "base64url");
    if (
      envelope.toString("base64url") !== token ||
      envelope.byteLength <= 28 ||
      envelope.byteLength > MAX_AUTONOMY_SESSION_CURSOR_ENVELOPE_BYTES
    ) {
      return new Error("AutonomySession cursor envelope is invalid");
    }
    const key = createHmac("sha256", keyMaterial)
      .update("spaceskit:autonomy-session-page-cursor:key:v1\0")
      .digest();
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      envelope.subarray(0, 12),
    );
    decipher.setAAD(AUTONOMY_SESSION_CURSOR_AAD);
    decipher.setAuthTag(envelope.subarray(12, 28));
    const plaintext = Buffer.concat([
      decipher.update(envelope.subarray(28)),
      decipher.final(),
    ]);
    const cursor = parseAutonomySessionCursor(
      JSON.parse(plaintext.toString("utf8")) as unknown,
    );
    if (
      cursor instanceof Error ||
      !bytesEqual(plaintext, paddedAutonomySessionCursorBytes(cursor))
    ) {
      return new Error("AutonomySession cursor payload is invalid");
    }
    return cursor;
  } catch {
    return new Error("AutonomySession cursor is invalid");
  }
}

export function parseAutonomySessionCursor(
  value: unknown,
): AutonomySessionPageCursor | Error {
  if (!Array.isArray(value)) {
    return new Error("AutonomySession cursor payload is not an array");
  }
  const [
    version,
    kind,
    principalUid,
    revision,
    filter,
    sequence,
    startedSequence,
    autonomySessionUid,
  ] = value;
  if (
    value.length !== 8 ||
    version !== 1 ||
    kind !== "autonomy-sessions" ||
    typeof principalUid !== "string" ||
    !validUid(principalUid, "pri") ||
    !validRevision(revision) ||
    typeof filter !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(filter) ||
    !validSequenceString(sequence) ||
    !validSequenceString(startedSequence) ||
    BigInt(startedSequence) === 0n ||
    typeof autonomySessionUid !== "string" ||
    !validUid(autonomySessionUid, "aut")
  ) {
    return new Error("AutonomySession cursor fields are invalid");
  }
  return {
    v: 1,
    k: "autonomy-sessions",
    p: principalUid,
    r: revision,
    f: filter,
    q: sequence,
    s: startedSequence,
    l: autonomySessionUid,
  };
}

export function autonomySessionCursorBytes(
  cursor: AutonomySessionPageCursor,
): Uint8Array {
  return Buffer.from(JSON.stringify([
    cursor.v,
    cursor.k,
    cursor.p,
    cursor.r,
    cursor.f,
    cursor.q,
    cursor.s,
    cursor.l,
  ]), "utf8");
}

export function paddedAutonomySessionCursorBytes(
  cursor: AutonomySessionPageCursor,
): Uint8Array {
  const payload = autonomySessionCursorBytes(cursor);
  if (payload.byteLength > AUTONOMY_SESSION_CURSOR_PLAINTEXT_BYTES) {
    throw new TypeError("AutonomySession cursor payload is too large");
  }
  const padded = Buffer.alloc(
    AUTONOMY_SESSION_CURSOR_PLAINTEXT_BYTES,
    0x20,
  );
  padded.set(payload);
  return padded;
}
