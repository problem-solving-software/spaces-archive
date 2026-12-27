/**
 * Free helper functions extracted from host-router.ts. Pure move: these already
 * sat outside every class in the module. Behaviour unchanged.
 */

import {
  create,
} from "@bufbuild/protobuf";
import {
  anyPack,
} from "@bufbuild/protobuf/wkt";
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";
import {
  AskAlreadyResolvedSchema,
  BudgetExceededSchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";

import {
  DurableAskAlreadyResolvedError,
  DurableAskCapacityError,
  DurableBudgetAskExceededError,
  DurableBudgetRolloverExceededError,
  DurableLedgerInvariantError,
} from "./durable-space-ledger.ts";
import {
  HostWorkerExecutionError,
} from "./host-worker-execution-coordinator.ts";

import {
  HostAskMutationUnavailableError,
  RoutedRequest,
} from "./host-router.ts";
import {
  bytesEqual,
  cursorBytes,
  parseCursor,
  protocolError,
  routedError,
  validSequenceString,
  validUid,
} from "./host-router-helpers-misc.ts";

export function askFailure(requestUid: string, error: unknown): RoutedRequest {
  if (error instanceof DurableAskAlreadyResolvedError) {
    return routedError(
      requestUid,
      create(ErrorSchema, {
        code: ErrorCode.FAILED_PRECONDITION,
        message: error.message,
        retryable: false,
        details: [
          anyPack(
            AskAlreadyResolvedSchema,
            create(AskAlreadyResolvedSchema, { ask: error.ask }),
          ),
        ],
      }),
    );
  }
  if (
    error instanceof DurableBudgetAskExceededError ||
    error instanceof DurableBudgetRolloverExceededError
  ) {
    return routedError(
      requestUid,
      create(ErrorSchema, {
        code: ErrorCode.FAILED_PRECONDITION,
        message: error.message,
        retryable: false,
        details: [
          anyPack(BudgetExceededSchema, error.exceeded),
        ],
      }),
    );
  }
  if (error instanceof DurableLedgerInvariantError) {
    const invalid = [
      "idempotency key conflicts",
      "payload is invalid",
      "selected_option_key is invalid",
      "no exact persisted variant",
      "option mapping is not one-to-one",
      "options and variants differ",
      "denial must not carry approval proof",
      "requires a paired-client presence assertion",
      "Grant AnswerAsk detail is invalid",
      "Grant AnswerAsk duration is",
      "Grant AnswerAsk user-presence evidence is invalid",
    ].some((fragment) => error.message.includes(fragment));
    const precondition = [
      "cannot be answered by this participant",
      "approval verification failed",
      "approval authority is unavailable",
      "approval policy denied",
      "receipt does not match",
      "delegate is not an active",
    ].some((fragment) => error.message.includes(fragment));
    if (invalid || precondition) {
      return routedError(
        requestUid,
        protocolError(
          invalid ? ErrorCode.INVALID_ARGUMENT : ErrorCode.FAILED_PRECONDITION,
          error.message,
        ),
      );
    }
  }
  return routedError(
    requestUid,
    protocolError(ErrorCode.INTERNAL, "durable Ask operation failed"),
  );
}

export function askMutationFailure(
  requestUid: string,
  error: unknown,
): RoutedRequest {
  if (error instanceof HostAskMutationUnavailableError) {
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
    error instanceof HostWorkerExecutionError &&
    error.code === "AGENT_TURN_ASK_EXECUTION_UNAVAILABLE"
  ) {
    return routedError(
      requestUid,
      create(ErrorSchema, {
        code: ErrorCode.UNAVAILABLE,
        message: "Agent-Turn AnswerAsk delivery is unavailable",
        retryable: true,
      }),
    );
  }
  if (error instanceof DurableAskCapacityError) {
    return routedError(
      requestUid,
      protocolError(ErrorCode.RESOURCE_EXHAUSTED, error.message),
    );
  }
  if (
    error instanceof DurableAskAlreadyResolvedError ||
    error instanceof DurableBudgetAskExceededError
  ) {
    return askFailure(requestUid, error);
  }
  if (error instanceof DurableLedgerInvariantError) {
    const invalid = [
      "idempotency key",
      "requires an option or free text",
      "selected_option_key",
      "does not allow free text",
      "raise-time fields",
      "option bounds",
      "requires options",
      "default_option_key",
      "RESOLVE_DEFAULT",
      "timeout",
      "expiry behavior",
      "kind",
      "detail",
      "FORK_RESUME",
      "cancellation reason",
      "superseded",
      "supersession shape",
      "cannot supersede itself",
    ].some((fragment) => error.message.includes(fragment));
    const precondition = [
      "does not exist",
      "requires an active Space",
      "must be nonterminal",
      "must be non-terminal",
      "belongs to another Space",
      "runtime binding",
      "cannot be cancelled",
      "cannot cancel",
      "asking participant",
      "active human",
      "not active in the Space",
      "exact raising participant",
      "successor is incompatible",
    ].some((fragment) => error.message.includes(fragment));
    if (invalid || precondition) {
      return routedError(
        requestUid,
        protocolError(
          invalid ? ErrorCode.INVALID_ARGUMENT : ErrorCode.FAILED_PRECONDITION,
          error.message,
        ),
      );
    }
  }
  return routedError(
    requestUid,
    protocolError(ErrorCode.INTERNAL, "durable Ask mutation failed"),
  );
}

export type AskPageCursor = {
  readonly v: 1;
  readonly k: "asks";
  readonly p: string;
  readonly r: number;
  readonly f: string;
  readonly q: string;
  readonly x: string;
  readonly l: string;
};

export const ASK_CURSOR_AAD = Buffer.from(
  "spaceskit:ask-page-cursor:v1",
  "utf8",
);

export const MAX_ASK_CURSOR_ENVELOPE_BYTES = 16 * 1024 * 1024;

export function encodeAskCursor(
  keyMaterial: Uint8Array,
  cursor: AskPageCursor,
): string {
  const key = createHmac("sha256", keyMaterial)
    .update("spaceskit:ask-page-cursor:key:v1\0")
    .digest();
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(ASK_CURSOR_AAD);
  const ciphertext = Buffer.concat([
    cipher.update(cursorBytes(cursor)),
    cipher.final(),
  ]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext])
    .toString("base64url");
}

export function decodeAskCursor(
  keyMaterial: Uint8Array,
  token: string,
): AskPageCursor | Error {
  try {
    const envelope = Buffer.from(token, "base64url");
    if (
      envelope.toString("base64url") !== token ||
      envelope.byteLength <= 28 ||
      envelope.byteLength > MAX_ASK_CURSOR_ENVELOPE_BYTES
    ) {
      return new Error("Ask cursor envelope is invalid");
    }
    const key = createHmac("sha256", keyMaterial)
      .update("spaceskit:ask-page-cursor:key:v1\0")
      .digest();
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      envelope.subarray(0, 12),
    );
    decipher.setAAD(ASK_CURSOR_AAD);
    decipher.setAuthTag(envelope.subarray(12, 28));
    const plaintext = Buffer.concat([
      decipher.update(envelope.subarray(28)),
      decipher.final(),
    ]);
    const cursor = parseCursor(
      JSON.parse(plaintext.toString("utf8")) as unknown,
    );
    if (
      cursor instanceof Error ||
      cursor.k !== "asks" ||
      !bytesEqual(plaintext, cursorBytes(cursor))
    ) {
      return new Error("Ask cursor payload is invalid");
    }
    return cursor;
  } catch {
    return new Error("Ask cursor is invalid");
  }
}

export function askSequenceMapBytes(
  values: ReadonlyMap<string, bigint>,
): string {
  return JSON.stringify(
    [...values].sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0
    )
      .map(([spaceUid, sequence]) => [spaceUid, sequence.toString()]),
  );
}

export function parseAskSequenceMap(
  value: string,
): ReadonlyMap<string, bigint> | Error {
  try {
    const decoded: unknown = JSON.parse(value);
    if (!Array.isArray(decoded)) return new Error("Ask sequence map is invalid");
    const result = new Map<string, bigint>();
    for (const entry of decoded) {
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== "string" ||
        !validUid(entry[0], "spc") ||
        !validSequenceString(entry[1]) ||
        result.has(entry[0])
      ) {
        return new Error("Ask sequence map is invalid");
      }
      result.set(entry[0], BigInt(entry[1]));
    }
    if (askSequenceMapBytes(result) !== value) {
      return new Error("Ask sequence map is noncanonical");
    }
    return result;
  } catch {
    return new Error("Ask sequence map is invalid");
  }
}

export function askOrderKey(
  spaceUid: string,
  raisedSequence: bigint,
  askUid: string,
): string {
  return `${spaceUid}\u0000${
    raisedSequence.toString().padStart(20, "0")
  }\u0000${askUid}`;
}

export function validAskOrderKey(value: string): boolean {
  const parts = value.split("\u0000");
  return parts.length === 3 &&
    validUid(parts[0]!, "spc") &&
    /^[0-9]{20}$/.test(parts[1]!) &&
    BigInt(parts[1]!) <= (1n << 64n) - 1n &&
    validUid(parts[2]!, "ask");
}
