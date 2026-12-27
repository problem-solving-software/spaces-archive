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
  PrincipalAuthorizationUnavailableError,
} from "./principal-authorization-coordinator.ts";
import {
  HostSecurityInvariantError,
} from "./durable-host-security.ts";

import {
  MAX_PRINCIPAL_CURSOR_ENVELOPE_BYTES,
  PRINCIPAL_CURSOR_PLAINTEXT_BYTES,
} from "./principal-page-cursor.ts";
import {
  RoutedRequest,
} from "./host-router.ts";
import {
  bytesEqual,
  protocolError,
  routedError,
  validRevision,
  validUid,
} from "./host-router-helpers-misc.ts";

export function principalReadFailure(
  requestUid: string,
  error: unknown,
): RoutedRequest {
  if (error instanceof PrincipalAuthorizationUnavailableError) {
    return routedError(
      requestUid,
      create(ErrorSchema, {
        code: ErrorCode.UNAVAILABLE,
        message: "Principal authorization is temporarily unavailable",
        retryable: true,
      }),
    );
  }
  if (
    error instanceof HostSecurityInvariantError ||
    error instanceof DurableLedgerInvariantError
  ) {
    return routedError(
      requestUid,
      protocolError(ErrorCode.FAILED_PRECONDITION, error.message),
    );
  }
  return routedError(
    requestUid,
    protocolError(ErrorCode.INTERNAL, "authoritative Principal read failed"),
  );
}

export type PrincipalPageCursor = {
  readonly v: 1;
  readonly k: "principals";
  readonly p: string;
  readonly r: number;
  readonly f: string;
  readonly l: string;
};

export const PRINCIPAL_CURSOR_AAD = Buffer.from(
  "spaceskit:principal-page-cursor:v1",
  "utf8",
);

export function principalFilterBinding(
  keyMaterial: Uint8Array,
  filter: string,
): string {
  return createHmac("sha256", keyMaterial)
    .update("spaceskit:principal-page-filter:v1\0")
    .update(filter, "utf8")
    .digest("base64url");
}

export function encodePrincipalCursor(
  keyMaterial: Uint8Array,
  cursor: PrincipalPageCursor,
): string {
  const key = createHmac("sha256", keyMaterial)
    .update("spaceskit:principal-page-cursor:key:v1\0")
    .digest();
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(PRINCIPAL_CURSOR_AAD);
  const ciphertext = Buffer.concat([
    cipher.update(paddedPrincipalCursorBytes(cursor)),
    cipher.final(),
  ]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext])
    .toString("base64url");
}

export function decodePrincipalCursor(
  keyMaterial: Uint8Array,
  token: string,
): PrincipalPageCursor | Error {
  try {
    const envelope = Buffer.from(token, "base64url");
    if (
      envelope.toString("base64url") !== token ||
      envelope.byteLength <= 28 ||
      envelope.byteLength > MAX_PRINCIPAL_CURSOR_ENVELOPE_BYTES
    ) {
      return new Error("Principal cursor envelope is invalid");
    }
    const key = createHmac("sha256", keyMaterial)
      .update("spaceskit:principal-page-cursor:key:v1\0")
      .digest();
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      envelope.subarray(0, 12),
    );
    decipher.setAAD(PRINCIPAL_CURSOR_AAD);
    decipher.setAuthTag(envelope.subarray(12, 28));
    const plaintext = Buffer.concat([
      decipher.update(envelope.subarray(28)),
      decipher.final(),
    ]);
    const cursor = parsePrincipalCursor(
      JSON.parse(plaintext.toString("utf8")) as unknown,
    );
    if (
      cursor instanceof Error ||
      !bytesEqual(plaintext, paddedPrincipalCursorBytes(cursor))
    ) {
      return new Error("Principal cursor payload is invalid");
    }
    return cursor;
  } catch {
    return new Error("Principal cursor is invalid");
  }
}

export function parsePrincipalCursor(value: unknown): PrincipalPageCursor | Error {
  if (!Array.isArray(value)) {
    return new Error("Principal cursor payload is not an array");
  }
  const [version, kind, principalUid, revision, filter, lastPrincipalUid] =
    value;
  if (
    value.length !== 6 ||
    version !== 1 ||
    kind !== "principals" ||
    typeof principalUid !== "string" ||
    !validUid(principalUid, "pri") ||
    !validRevision(revision) ||
    typeof filter !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(filter) ||
    typeof lastPrincipalUid !== "string" ||
    !validUid(lastPrincipalUid, "pri")
  ) {
    return new Error("Principal cursor fields are invalid");
  }
  return {
    v: 1,
    k: "principals",
    p: principalUid,
    r: revision,
    f: filter,
    l: lastPrincipalUid,
  };
}

export function paddedPrincipalCursorBytes(
  cursor: PrincipalPageCursor,
): Uint8Array {
  const payload = Buffer.from(JSON.stringify([
    cursor.v,
    cursor.k,
    cursor.p,
    cursor.r,
    cursor.f,
    cursor.l,
  ]), "utf8");
  if (payload.byteLength > PRINCIPAL_CURSOR_PLAINTEXT_BYTES) {
    throw new TypeError("Principal cursor payload is too large");
  }
  const padded = Buffer.alloc(PRINCIPAL_CURSOR_PLAINTEXT_BYTES, 0x20);
  padded.set(payload);
  return padded;
}
