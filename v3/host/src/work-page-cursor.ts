import {
  createHmac,
  timingSafeEqual,
} from "node:crypto";

export const WORK_LIST_METHODS = {
  items: "spaces.v1.WorkService.ListWorkItems",
  attempts: "spaces.v1.WorkService.ListWorkAttempts",
  snapshot: "spaces.v1.WorkService.ListWorkSnapshot",
} as const;

export type WorkListMethod =
  typeof WORK_LIST_METHODS[keyof typeof WORK_LIST_METHODS];

export const WORK_LIST_ORDERS = {
  items: "work-item-uid:utf8:asc:v1",
  attempts: "work-attempt-uid:utf8:asc:v1",
  snapshot:
    "work-snapshot:work-item-work-attempt-bridge+uid:utf8:asc:v1",
} as const;

export type WorkPageCursorRowCase =
  | "workItem"
  | "workAttempt"
  | "bridge";

export interface WorkPageCursorBinding {
  readonly method: WorkListMethod;
  readonly principalUid: string;
  readonly revision: number;
  readonly spaceUid: string;
  readonly filter: string;
  readonly order: string;
}

export interface WorkPageCursorPosition {
  readonly snapshotSequence?: bigint;
  readonly rowCase: WorkPageCursorRowCase;
  readonly uid: string;
}

export class InvalidWorkPageCursorError extends Error {
  constructor() {
    super("Work page cursor is invalid for this request");
    this.name = "InvalidWorkPageCursorError";
  }
}

type WorkPageCursor = WorkPageCursorBinding & WorkPageCursorPosition & {
  readonly version: 1;
};

const WORK_CURSOR_KEY_DOMAIN =
  "spaceskit:work-page-cursor:key:v1\0";
const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_REVISION = 0xffff_ffff;
const MAXIMUM_PRINCIPAL_UID =
  "pri_ffffffffffff7fffBfffffffffffffff".toLowerCase();
const MAXIMUM_SPACE_UID =
  "spc_ffffffffffff7fffBfffffffffffffff".toLowerCase();
const MAXIMUM_WORK_ITEM_UID =
  "wrk_ffffffffffff7fffBfffffffffffffff".toLowerCase();
const MAXIMUM_WORK_ATTEMPT_UID =
  "run_ffffffffffff7fffBfffffffffffffff".toLowerCase();
const MAXIMUM_BRIDGE_UID =
  "brg_ffffffffffff7fffBfffffffffffffff".toLowerCase();

const maximumCursorPayloads: readonly WorkPageCursor[] = [
  {
    version: 1,
    method: WORK_LIST_METHODS.items,
    principalUid: MAXIMUM_PRINCIPAL_UID,
    revision: MAX_REVISION,
    spaceUid: MAXIMUM_SPACE_UID,
    filter: "",
    order: WORK_LIST_ORDERS.items,
    rowCase: "workItem",
    uid: MAXIMUM_WORK_ITEM_UID,
  },
  {
    version: 1,
    method: WORK_LIST_METHODS.attempts,
    principalUid: MAXIMUM_PRINCIPAL_UID,
    revision: MAX_REVISION,
    spaceUid: MAXIMUM_SPACE_UID,
    filter: "",
    order: WORK_LIST_ORDERS.attempts,
    rowCase: "workAttempt",
    uid: MAXIMUM_WORK_ATTEMPT_UID,
  },
  {
    version: 1,
    method: WORK_LIST_METHODS.snapshot,
    principalUid: MAXIMUM_PRINCIPAL_UID,
    revision: MAX_REVISION,
    spaceUid: MAXIMUM_SPACE_UID,
    filter: "",
    order: WORK_LIST_ORDERS.snapshot,
    snapshotSequence: MAX_UINT64,
    rowCase: "workItem",
    uid: MAXIMUM_WORK_ITEM_UID,
  },
  {
    version: 1,
    method: WORK_LIST_METHODS.snapshot,
    principalUid: MAXIMUM_PRINCIPAL_UID,
    revision: MAX_REVISION,
    spaceUid: MAXIMUM_SPACE_UID,
    filter: "",
    order: WORK_LIST_ORDERS.snapshot,
    snapshotSequence: MAX_UINT64,
    rowCase: "workAttempt",
    uid: MAXIMUM_WORK_ATTEMPT_UID,
  },
  {
    version: 1,
    method: WORK_LIST_METHODS.snapshot,
    principalUid: MAXIMUM_PRINCIPAL_UID,
    revision: MAX_REVISION,
    spaceUid: MAXIMUM_SPACE_UID,
    filter: "",
    order: WORK_LIST_ORDERS.snapshot,
    snapshotSequence: MAX_UINT64,
    rowCase: "bridge",
    uid: MAXIMUM_BRIDGE_UID,
  },
];

const maximumTokenLength = Math.max(
  ...maximumCursorPayloads.map((cursor) => {
    const payload = Buffer.from(workCursorBytes(cursor)).toString("base64url");
    return payload.length + 1 + 43;
  }),
);

/**
 * Safe placeholder for durable one-row response admission.
 *
 * Every valid v1 Work page cursor is at most this many ASCII bytes. `A` needs no JSON escaping,
 * so sizing a response with this value is conservative for every emitted cursor of this codec.
 */
export const MAXIMUM_WORK_PAGE_CURSOR_TOKEN =
  "A".repeat(maximumTokenLength);

export function encodeWorkPageCursor(
  keyMaterial: Uint8Array,
  binding: WorkPageCursorBinding,
  position: WorkPageCursorPosition,
): string {
  requireCursorKey(keyMaterial);
  const cursor = validatedCursor({
    version: 1,
    ...binding,
    ...position,
  });
  if (cursor instanceof Error) throw cursor;
  const payload = Buffer.from(workCursorBytes(cursor)).toString("base64url");
  const signature = createHmac("sha256", workCursorKey(keyMaterial))
    .update(payload)
    .digest("base64url");
  const token = `${payload}.${signature}`;
  if (token.length > MAXIMUM_WORK_PAGE_CURSOR_TOKEN.length) {
    throw new InvalidWorkPageCursorError();
  }
  return token;
}

export function decodeWorkPageCursor(
  keyMaterial: Uint8Array,
  token: string,
  expected: WorkPageCursorBinding,
): WorkPageCursorPosition | InvalidWorkPageCursorError {
  try {
    requireCursorKey(keyMaterial);
    if (
      token.length === 0 ||
      token.length > MAXIMUM_WORK_PAGE_CURSOR_TOKEN.length
    ) {
      return new InvalidWorkPageCursorError();
    }
    const parts = token.split(".");
    if (parts.length !== 2 || parts.some((part) => part.length === 0)) {
      return new InvalidWorkPageCursorError();
    }
    const [payload, signature] = parts as [string, string];
    const signatureBytes = Buffer.from(signature, "base64url");
    if (
      signatureBytes.byteLength !== 32 ||
      signatureBytes.toString("base64url") !== signature
    ) {
      return new InvalidWorkPageCursorError();
    }
    const expectedSignature = createHmac(
      "sha256",
      workCursorKey(keyMaterial),
    ).update(payload).digest();
    if (!timingSafeEqual(signatureBytes, expectedSignature)) {
      return new InvalidWorkPageCursorError();
    }
    const payloadBytes = Buffer.from(payload, "base64url");
    if (payloadBytes.toString("base64url") !== payload) {
      return new InvalidWorkPageCursorError();
    }
    const parsed = validatedCursor(
      JSON.parse(payloadBytes.toString("utf8")) as unknown,
    );
    if (
      parsed instanceof Error ||
      !Buffer.from(workCursorBytes(parsed)).equals(payloadBytes) ||
      parsed.method !== expected.method ||
      parsed.principalUid !== expected.principalUid ||
      parsed.revision !== expected.revision ||
      parsed.spaceUid !== expected.spaceUid ||
      parsed.filter !== expected.filter ||
      parsed.order !== expected.order
    ) {
      return new InvalidWorkPageCursorError();
    }
    return {
      ...(parsed.snapshotSequence === undefined
        ? {}
        : { snapshotSequence: parsed.snapshotSequence }),
      rowCase: parsed.rowCase,
      uid: parsed.uid,
    };
  } catch {
    return new InvalidWorkPageCursorError();
  }
}

function workCursorKey(keyMaterial: Uint8Array): Uint8Array {
  return createHmac("sha256", keyMaterial)
    .update(WORK_CURSOR_KEY_DOMAIN)
    .digest();
}

function requireCursorKey(keyMaterial: Uint8Array): void {
  if (keyMaterial.byteLength < 32) {
    throw new TypeError("Host cursor key must contain at least 32 bytes");
  }
}

function validatedCursor(value: unknown): WorkPageCursor | InvalidWorkPageCursorError {
  const raw = Array.isArray(value)
    ? value
    : value !== null && typeof value === "object"
    ? cursorArray(value as WorkPageCursor)
    : value;
  if (!Array.isArray(raw) || raw.length !== 10) {
    return new InvalidWorkPageCursorError();
  }
  const [
    version,
    method,
    principalUid,
    revision,
    spaceUid,
    filter,
    order,
    snapshotSequence,
    rowCase,
    uid,
  ] = raw;
  if (
    version !== 1 ||
    !isWorkListMethod(method) ||
    typeof principalUid !== "string" ||
    !validTypedUid(principalUid, "pri") ||
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    revision > MAX_REVISION ||
    typeof spaceUid !== "string" ||
    !validTypedUid(spaceUid, "spc") ||
    filter !== "" ||
    typeof order !== "string" ||
    typeof snapshotSequence !== "string" ||
    typeof rowCase !== "string" ||
    typeof uid !== "string"
  ) {
    return new InvalidWorkPageCursorError();
  }
  const expectedOrder = method === WORK_LIST_METHODS.items
    ? WORK_LIST_ORDERS.items
    : method === WORK_LIST_METHODS.attempts
    ? WORK_LIST_ORDERS.attempts
    : WORK_LIST_ORDERS.snapshot;
  const expectedRowCases: readonly WorkPageCursorRowCase[] =
    method === WORK_LIST_METHODS.items
      ? ["workItem"]
      : method === WORK_LIST_METHODS.attempts
      ? ["workAttempt"]
      : ["workItem", "workAttempt", "bridge"];
  const expectedPrefix = rowCase === "workItem"
    ? "wrk"
    : rowCase === "workAttempt"
    ? "run"
    : rowCase === "bridge"
    ? "brg"
    : undefined;
  if (
    order !== expectedOrder ||
    !expectedRowCases.includes(rowCase as WorkPageCursorRowCase) ||
    expectedPrefix === undefined ||
    !validTypedUid(uid, expectedPrefix)
  ) {
    return new InvalidWorkPageCursorError();
  }
  const isSnapshot = method === WORK_LIST_METHODS.snapshot;
  if (
    isSnapshot
      ? !validUint64String(snapshotSequence)
      : snapshotSequence !== ""
  ) {
    return new InvalidWorkPageCursorError();
  }
  return {
    version: 1,
    method,
    principalUid,
    revision,
    spaceUid,
    filter,
    order,
    ...(isSnapshot
      ? { snapshotSequence: BigInt(snapshotSequence) }
      : {}),
    rowCase: rowCase as WorkPageCursorRowCase,
    uid,
  };
}

function cursorArray(cursor: WorkPageCursor): readonly unknown[] {
  return [
    cursor.version,
    cursor.method,
    cursor.principalUid,
    cursor.revision,
    cursor.spaceUid,
    cursor.filter,
    cursor.order,
    cursor.snapshotSequence?.toString() ?? "",
    cursor.rowCase,
    cursor.uid,
  ];
}

function workCursorBytes(cursor: WorkPageCursor): Uint8Array {
  return Buffer.from(JSON.stringify(cursorArray(cursor)), "utf8");
}

function isWorkListMethod(value: unknown): value is WorkListMethod {
  return value === WORK_LIST_METHODS.items ||
    value === WORK_LIST_METHODS.attempts ||
    value === WORK_LIST_METHODS.snapshot;
}

function validTypedUid(value: string, prefix: string): boolean {
  const match = new RegExp(`^${prefix}_([0-9a-f]{32})$`).exec(value);
  return match !== null &&
    match[1]![12] === "7" &&
    ["8", "9", "a", "b"].includes(match[1]![16]!);
}

function validUint64String(value: string): boolean {
  return /^(?:0|[1-9][0-9]*)$/.test(value) &&
    BigInt(value) <= MAX_UINT64;
}
