/**
 * Free helper functions extracted from host-router.ts. Pure move: these already
 * sat outside every class in the module. Behaviour unchanged.
 */

import {
  create,
} from "@bufbuild/protobuf";
import type {
  MessageShape,
} from "@bufbuild/protobuf";
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";

import {
  BudgetScopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";

import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";

import {
  DurableBudgetCapacityError,
  DurableBudgetConsumedControlUnavailableError,
  DurableLedgerInvariantError,
} from "./durable-space-ledger.ts";

import {
  GrantRequest,
  RoutedRequest,
} from "./host-router.ts";
import {
  bytesEqual,
  protocolError,
  routedError,
  validRevision,
  validSequenceString,
  validSignedIntegerString,
  validUid,
} from "./host-router-helpers-misc.ts";

export function budgetGrantScope(
  scope: MessageShape<typeof BudgetScopeSchema> | undefined,
): GrantRequest["scope"] | Error {
  if (scope?.container.case === "hostWide") {
    return scope.container.value
      ? { hostWide: true }
      : new Error("host-wide Budget scope is invalid");
  }
  if (
    scope?.container.case === "spaceUid" &&
    validUid(scope.container.value, "spc")
  ) {
    return { spaceUid: scope.container.value };
  }
  return new Error("Budget scope is invalid");
}

export function budgetFailure(requestUid: string, error: unknown): RoutedRequest {
  if (error instanceof DurableBudgetConsumedControlUnavailableError) {
    return routedError(
      requestUid,
      create(ErrorSchema, {
        code: ErrorCode.UNAVAILABLE,
        message: error.message,
        retryable: true,
      }),
    );
  }
  if (error instanceof DurableBudgetCapacityError) {
    return routedError(
      requestUid,
      protocolError(ErrorCode.RESOURCE_EXHAUSTED, error.message),
    );
  }
  if (!(error instanceof DurableLedgerInvariantError)) {
    return routedError(
      requestUid,
      protocolError(ErrorCode.INTERNAL, "durable Budget operation failed"),
    );
  }
  const message = error.message;
  const precondition = [
    "precondition failed",
    "requires an active Space",
    "must name an active Space",
    "is not active in the Space",
    "requires atomic reservation recomputation",
    "cannot change with live reservations",
    "cannot change after durable charges",
    "live Budget cap changes",
    "requires exact consumed lease controls",
    "requires a trusted Host runtime policy",
    "runtime differs from the proposed provider/model",
  ].some((fragment) => message.includes(fragment));
  return routedError(
    requestUid,
    protocolError(
      precondition ? ErrorCode.FAILED_PRECONDITION : ErrorCode.INVALID_ARGUMENT,
      message,
    ),
  );
}

export type BudgetPageCursor = {
  readonly v: 1;
  readonly k: "budgets";
  readonly p: string;
  readonly r: number;
  readonly f: string;
  readonly q: string;
  readonly t: string;
  readonly n: number;
  readonly c: string;
  readonly o: number;
  readonly l: string;
};

export const BUDGET_CURSOR_AAD = Buffer.from(
  "spaceskit:budget-page-cursor:v1",
  "utf8",
);

export function encodeBudgetCursor(
  keyMaterial: Uint8Array,
  cursor: BudgetPageCursor,
): string {
  const key = createHmac("sha256", keyMaterial)
    .update("spaceskit:budget-page-cursor:key:v1\0")
    .digest();
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(BUDGET_CURSOR_AAD);
  const ciphertext = Buffer.concat([
    cipher.update(budgetCursorBytes(cursor)),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([nonce, tag, ciphertext]).toString("base64url");
}

export function decodeBudgetCursor(
  keyMaterial: Uint8Array,
  token: string,
): BudgetPageCursor | Error {
  try {
    const envelope = Buffer.from(token, "base64url");
    if (
      envelope.toString("base64url") !== token ||
      envelope.byteLength <= 28
    ) {
      return new Error("Budget cursor envelope is invalid");
    }
    const key = createHmac("sha256", keyMaterial)
      .update("spaceskit:budget-page-cursor:key:v1\0")
      .digest();
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      envelope.subarray(0, 12),
    );
    decipher.setAAD(BUDGET_CURSOR_AAD);
    decipher.setAuthTag(envelope.subarray(12, 28));
    const plaintext = Buffer.concat([
      decipher.update(envelope.subarray(28)),
      decipher.final(),
    ]);
    const cursor = parseBudgetCursor(
      JSON.parse(plaintext.toString("utf8")) as unknown,
    );
    if (
      cursor instanceof Error ||
      !bytesEqual(plaintext, budgetCursorBytes(cursor))
    ) {
      return new Error("Budget cursor payload is invalid");
    }
    return cursor;
  } catch {
    return new Error("Budget cursor is invalid");
  }
}

export function parseBudgetCursor(value: unknown): BudgetPageCursor | Error {
  if (!Array.isArray(value)) {
    return new Error("Budget cursor payload is not an array");
  }
  const [
    version,
    kind,
    principalUid,
    revision,
    filter,
    sequence,
    asOfSeconds,
    asOfNanos,
    createdSeconds,
    createdNanos,
    budgetUid,
  ] = value;
  if (
    value.length !== 11 ||
    version !== 1 ||
    kind !== "budgets" ||
    typeof principalUid !== "string" ||
    !validUid(principalUid, "pri") ||
    !validRevision(revision) ||
    typeof filter !== "string" ||
    !validSequenceString(sequence) ||
    !validSignedIntegerString(asOfSeconds) ||
    typeof asOfNanos !== "number" ||
    !Number.isSafeInteger(asOfNanos) ||
    asOfNanos < 0 ||
    asOfNanos > 999_999_999 ||
    !validSignedIntegerString(createdSeconds) ||
    typeof createdNanos !== "number" ||
    !Number.isSafeInteger(createdNanos) ||
    createdNanos < 0 ||
    createdNanos > 999_999_999 ||
    typeof budgetUid !== "string" ||
    !validUid(budgetUid, "bgt")
  ) {
    return new Error("Budget cursor fields are invalid");
  }
  return {
    v: 1,
    k: "budgets",
    p: principalUid,
    r: revision,
    f: filter,
    q: sequence,
    t: asOfSeconds,
    n: asOfNanos,
    c: createdSeconds,
    o: createdNanos,
    l: budgetUid,
  };
}

export function budgetCursorBytes(cursor: BudgetPageCursor): Uint8Array {
  return Buffer.from(JSON.stringify([
    cursor.v,
    cursor.k,
    cursor.p,
    cursor.r,
    cursor.f,
    cursor.q,
    cursor.t,
    cursor.n,
    cursor.c,
    cursor.o,
    cursor.l,
  ]), "utf8");
}
