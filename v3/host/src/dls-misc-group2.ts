/**
 * Support functions extracted from durable-space-ledger.ts (Task 1).
 *
 * Pure move: these were already free functions outside the repository class.
 * No behaviour change. Immutable split provenance: 60a32ef.
 */

import {
  clone,
  create,
  equals,
  fromBinary,
} from "@bufbuild/protobuf";
import type {
  DescMessage,
  MessageShape,
} from "@bufbuild/protobuf";
import {
  anyPack,
  TimestampSchema,
} from "@bufbuild/protobuf/wkt";
import {
  createHash,
} from "node:crypto";
import type {
  Annotation,
  ReadCursor,
  Turn,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";
import {
  AnnotationKind,
  BudgetLimitKind,
  MonetaryAmountSchema,
  TurnStatus,
  UsageQuantitySchema,
} from "../../sdk/ts/src/gen/spaces/v1/conversation_types_pb.ts";

import type {
  AgentSession,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";
import {
  HarnessFailureDetailSchema,
} from "../../sdk/ts/src/gen/spaces/v1/execution_types_pb.ts";

import {
  EventEnvelopeSchema,
} from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import {
  ErrorCode,
  ErrorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/error_pb.ts";

import type {
  Artifact,
  MemoryEntry,
} from "../../sdk/ts/src/gen/spaces/v1/storage_types_pb.ts";

import {
  BudgetWindowKind,
  UsageAttributionRevisionSchema,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import type {
  Budget,
  UsageAttributionRevision,
} from "../../sdk/ts/src/gen/spaces/v1/usage_types_pb.ts";
import {
  BoardEventSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  StreamKind,
} from "../../sdk/ts/src/gen/spaces/v1/stream_metadata_pb.ts";
import {
  StreamEndSchema,
} from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import type {
  Principal,
} from "../../sdk/ts/src/gen/spaces/v1/session_pb.ts";

import {
  type PrincipalAuthorizationChange,
} from "./principal-authorization-feed.ts";
import {
  canonicalProtoBytes,
} from "../../shared/ts/canonical-proto.ts";

import {
  protoJsonStreamEventFrameByteLength,
} from "./proto-json-frame-codec.ts";
import {
  type ConcreteBudgetWindow,
} from "./host-budget-policy.ts";

import {
  DurableLedgerInvariantError,
  MAXIMUM_INTERRUPTION_GRACE_NANOSECONDS,
  MAX_ASSIGNABLE_SEQUENCE,
  MAX_INT64,
  MAX_UINT64,
  SQLiteBlob,
  UINT64_CARDINALITY,
  UTF8_ENCODER,
} from "./durable-space-ledger.ts";

import {
  PrincipalAuthorizationMirrorRow,
  ProjectedTurn,
  Uint64DyadicBlock,
  requireMessage,
} from "./dls-misc-group1.ts";

export function concatenateBytes(parts: readonly Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

export function historicalTurn(
  turns: ReadonlyMap<string, ProjectedTurn>,
  turnUid: string,
): Turn {
  const projected = turns.get(turnUid);
  if (projected === undefined) {
    throw new DurableLedgerInvariantError(
      `historical Turn mutation has no creation event: ${turnUid}`,
    );
  }
  return projected.turn;
}

export function annotationProjectionKey(annotation: Annotation): string {
  return [
    annotation.turnUid,
    annotation.kind.toString().padStart(4, "0"),
    annotation.kind === AnnotationKind.PIN ? "" : annotation.participantUid,
    annotation.reaction ?? "",
  ].join("\u0000");
}

export function compareAnnotationOrder(left: Annotation, right: Annotation): number {
  return compareUtf8(left.turnUid, right.turnUid) ||
    left.kind - right.kind ||
    compareUtf8(left.participantUid, right.participantUid) ||
    compareUtf8(left.reaction ?? "", right.reaction ?? "");
}

export function compareReadCursorOrder(left: ReadCursor, right: ReadCursor): number {
  return compareUtf8(left.participantUid, right.participantUid) ||
    compareUtf8(left.threadUid, right.threadUid);
}

export function compareArtifactRecency(left: Artifact, right: Artifact): number {
  return compareTimestamps(
    requireMessage(right.createdAt, "Artifact.created_at"),
    requireMessage(left.createdAt, "Artifact.created_at"),
  ) || compareUtf8(left.artifactUid, right.artifactUid);
}

export function compareMemoryRecency(left: MemoryEntry, right: MemoryEntry): number {
  return -compareTimestamps(
    requireMessage(left.createdAt, "MemoryEntry.created_at"),
    requireMessage(right.createdAt, "MemoryEntry.created_at"),
  ) || compareUtf8(left.memoryEntryUid, right.memoryEntryUid);
}

export function compareTimestamps(
  left: MessageShape<typeof TimestampSchema>,
  right: MessageShape<typeof TimestampSchema>,
): number {
  const leftValue = timestampScalar(left, "timestamp");
  const rightValue = timestampScalar(right, "timestamp");
  return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
}

export function bigintMinimum(left: bigint, right: bigint): bigint {
  return left < right ? left : right;
}

export function timestampScalar(
  value: MessageShape<typeof TimestampSchema>,
  label: string,
): bigint {
  if (
    value.seconds < -62_135_596_800n ||
    value.seconds > 253_402_300_799n ||
    value.nanos < 0 ||
    value.nanos > 999_999_999
  ) {
    throw new DurableLedgerInvariantError(`${label} is invalid`);
  }
  return value.seconds * 1_000_000_000n + BigInt(value.nanos);
}

export function timestampDate(
  value: MessageShape<typeof TimestampSchema> | undefined,
  label: string,
): Date {
  const timestampValue = requireMessage(value, label);
  timestampScalar(timestampValue, label);
  const milliseconds = Number(timestampValue.seconds) * 1_000 +
    timestampValue.nanos / 1_000_000;
  const date = new Date(milliseconds);
  if (!Number.isFinite(date.getTime())) {
    throw new DurableLedgerInvariantError(`${label} is invalid`);
  }
  return date;
}

export function compareUtf8(left: string, right: string): number {
  const leftBytes = UTF8_ENCODER.encode(left);
  const rightBytes = UTF8_ENCODER.encode(right);
  const length = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < length; index += 1) {
    if (leftBytes[index] !== rightBytes[index]) {
      return leftBytes[index]! - rightBytes[index]!;
    }
  }
  return leftBytes.length - rightBytes.length;
}

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function validUnicodeScalars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

export function encodeSequence(value: bigint): Uint8Array {
  if (value < 0n || value > (1n << 64n) - 1n) {
    throw new DurableLedgerInvariantError("sequence is outside uint64 range");
  }
  const bytes = new Uint8Array(8);
  let remaining = value;
  for (let index = 7; index >= 0; index -= 1) {
    bytes[index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
  return bytes;
}

export function decodeSequence(bytes: SQLiteBlob): bigint {
  if (bytes.byteLength !== 8) {
    throw new DurableLedgerInvariantError("stored sequence is not 8 bytes");
  }
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

export function bytesEqual(left: SQLiteBlob, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    difference |= left[index]! ^ right[index]!;
  }
  return difference === 0;
}

export function principalAuthorizationChangeFromMirrorRow(
  row: PrincipalAuthorizationMirrorRow,
  principal: Principal,
): PrincipalAuthorizationChange {
  return {
    seq: row.seq,
    hostUid: row.host_uid,
    principalUid: row.principal_uid,
    principal,
    localOwner: row.local_owner === 1,
    disabledAt: row.disabled_at_ms === null
      ? undefined
      : new Date(row.disabled_at_ms),
    kind: row.kind === "created"
      ? "created"
      : row.kind === "disabled"
      ? "disabled"
      : (() => {
        throw new DurableLedgerInvariantError(
          "Principal authorization mirror kind is invalid",
        );
      })(),
    previousDigestSha256: new Uint8Array(row.previous_digest_sha256),
    rowDigestSha256: new Uint8Array(row.row_digest_sha256),
    committedAt: new Date(row.committed_at_ms),
  };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function sha256(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(bytes).digest());
}

export function uint64DyadicCover(
  start: bigint,
  endExclusive: bigint,
): readonly Uint64DyadicBlock[] {
  if (
    start < 0n ||
    start >= UINT64_CARDINALITY ||
    endExclusive <= start ||
    endExclusive > UINT64_CARDINALITY
  ) {
    throw new DurableLedgerInvariantError(
      "Ask temporal interval is outside the uint64 sequence domain",
    );
  }
  const blocks: Uint64DyadicBlock[] = [];
  let cursor = start;
  while (cursor < endExclusive) {
    const remaining = endExclusive - cursor;
    let size = 1n << BigInt(remaining.toString(2).length - 1);
    const alignment = cursor === 0n
      ? UINT64_CARDINALITY
      : cursor & -cursor;
    if (size > alignment) size = alignment;
    blocks.push({
      level: size.toString(2).length - 1,
      start: cursor,
    });
    cursor += size;
  }
  return blocks;
}

export function uint64DyadicAncestors(point: bigint): readonly Uint64DyadicBlock[] {
  if (point < 0n || point > MAX_UINT64) {
    throw new DurableLedgerInvariantError(
      "Ask temporal query point is outside the uint64 sequence domain",
    );
  }
  const ancestors: Uint64DyadicBlock[] = [];
  for (let level = 0; level <= 64; level += 1) {
    const size = 1n << BigInt(level);
    ancestors.push({
      level,
      start: point - point % size,
    });
  }
  return ancestors;
}

export function canonicalSql(sql: string | null): string | undefined {
  return sql?.replace(/\s+/g, " ").trim();
}

export function framedSha256(
  domain: string,
  components: readonly Uint8Array[],
): Uint8Array {
  const hash = createHash("sha256");
  hash.update(domain);
  hash.update(Uint8Array.of(0));
  for (const component of components) {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(component.byteLength));
    hash.update(length);
    hash.update(component);
  }
  return new Uint8Array(hash.digest());
}

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(
    parts.reduce((total, part) => total + part.byteLength, 0),
  );
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

export function decodeStoredCanonical<Desc extends DescMessage>(
  schema: Desc,
  bytes: SQLiteBlob,
  message: string,
): MessageShape<Desc> {
  try {
    const value = fromBinary(schema, bytes);
    if (!bytesEqual(bytes, canonicalProtoBytes(schema, value))) {
      throw new DurableLedgerInvariantError(message);
    }
    return value;
  } catch (error) {
    if (error instanceof DurableLedgerInvariantError) throw error;
    throw new DurableLedgerInvariantError(message);
  }
}

export function timestamp(date: Date) {
  const milliseconds = date.getTime();
  if (!Number.isFinite(milliseconds)) {
    throw new DurableLedgerInvariantError("emitted_at is invalid");
  }
  const seconds = Math.floor(milliseconds / 1_000);
  return create(TimestampSchema, {
    seconds: BigInt(seconds),
    nanos: (milliseconds - seconds * 1_000) * 1_000_000,
  });
}

export function boardArchiveEndFrameByteLength(): number {
  const maximumTimestamp = create(TimestampSchema, {
    seconds: 253_402_300_799n,
    nanos: 999_999_999,
  });
  return protoJsonStreamEventFrameByteLength(create(EventEnvelopeSchema, {
    stream: {
      scopeUid: "spc_018f0000000070008000000000000000",
      kind: StreamKind.BOARD_EVENTS,
    },
    seq: MAX_ASSIGNABLE_SEQUENCE,
    emittedAt: maximumTimestamp,
    participantUid: "prt_018f0000000070008000000000000000",
    event: {
      case: "end",
      value: create(StreamEndSchema, { reason: "space_archived" }),
    },
  }));
}

export function validInterruptionGrace(
  requestedAt: MessageShape<typeof TimestampSchema>,
  forceAt: MessageShape<typeof TimestampSchema>,
): boolean {
  const duration = timestampScalar(forceAt, "interruption force_at") -
    timestampScalar(requestedAt, "interruption requested_at");
  return duration > 0n && duration <= MAXIMUM_INTERRUPTION_GRACE_NANOSECONDS;
}

export function terminal(status: TurnStatus): boolean {
  return [
    TurnStatus.COMPLETED,
    TurnStatus.FAILED,
    TurnStatus.CANCELLED,
    TurnStatus.REJECTED,
  ].includes(status);
}

export function unicodeScalars(value: string): number {
  return [...value].length;
}

export function optionalMessageEquals<Desc extends DescMessage>(
  schema: Desc,
  left: MessageShape<Desc> | undefined,
  right: MessageShape<Desc> | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return equals(schema, left, right);
}

export function checkedCostTotalAdd(left: bigint, right: bigint): bigint {
  const result = left + right;
  if (result < 0n || result > MAX_INT64) {
    throw new DurableLedgerInvariantError("usage cost total overflowed int64");
  }
  return result;
}

export function encodeSignedMagnitude(value: bigint): Uint8Array {
  const magnitude = value < 0n ? -value : value;
  if (magnitude > MAX_UINT64) {
    throw new DurableLedgerInvariantError(
      "signed reconciliation magnitude overflowed uint64",
    );
  }
  const result = new Uint8Array(9);
  result[0] = value < 0n ? 1 : 0;
  result.set(encodeSequence(magnitude), 1);
  return result;
}

export function decodeSignedMagnitude(value: Uint8Array): bigint {
  if (
    value.byteLength !== 9 ||
    (value[0] !== 0 && value[0] !== 1)
  ) {
    throw new DurableLedgerInvariantError(
      "stored signed reconciliation magnitude is invalid",
    );
  }
  const magnitude = decodeSequence(value.subarray(1));
  if (value[0] === 1 && magnitude === 0n) {
    throw new DurableLedgerInvariantError(
      "stored signed reconciliation uses negative zero",
    );
  }
  return value[0] === 1 ? -magnitude : magnitude;
}

export function signedEntryValue(
  magnitude: Uint8Array,
  negative: number,
): bigint {
  if (negative !== 0 && negative !== 1) {
    throw new DurableLedgerInvariantError(
      "stored usage accounting sign is invalid",
    );
  }
  const value = decodeSequence(magnitude);
  if (negative === 1 && value === 0n) {
    throw new DurableLedgerInvariantError(
      "stored usage accounting sign uses negative zero",
    );
  }
  return negative === 1 ? -value : value;
}

export function harnessInterruptionError(
  interruptionReasonRef: string,
  session: AgentSession,
): MessageShape<typeof ErrorSchema> {
  const deadline = interruptionReasonRef === "wall_time_exceeded";
  const detail = create(HarnessFailureDetailSchema, {
    failureReasonRef: deadline ? "wall_deadline_exceeded" : "execution_cancelled",
    harnessRef: session.harnessRef,
    agentSessionUid: session.agentSessionUid,
    executionPhaseRef: "turn",
    interruptionReasonRef,
  });
  return create(ErrorSchema, {
    code: deadline ? ErrorCode.DEADLINE_EXCEEDED : ErrorCode.CANCELLED,
    message: deadline
      ? "Execution wall deadline was exceeded"
      : "Execution was cancelled",
    retryable: false,
    details: [anyPack(HarnessFailureDetailSchema, detail)],
  });
}

export function rollingConcreteWindowAt(
  budget: Budget,
  occurredAt: MessageShape<typeof TimestampSchema>,
): ConcreteBudgetWindow {
  const window = requireMessage(budget.window, "Budget.window");
  if (
    window.kind !== BudgetWindowKind.ROLLING ||
    window.rollingWindowMs === undefined ||
    window.rollingWindowMs <= 0n
  ) {
    throw new DurableLedgerInvariantError(
      "rolling threshold Budget window is invalid",
    );
  }
  const ends = timestampScalar(occurredAt, "charge occurred_at");
  const starts = ends - window.rollingWindowMs * 1_000_000n;
  return {
    kind: BudgetWindowKind.ROLLING,
    startsAt: timestampFromScalar(starts, "rolling window starts_at"),
    endsAt: clone(TimestampSchema, occurredAt),
  };
}

export function timestampFromScalar(
  value: bigint,
  label: string,
): MessageShape<typeof TimestampSchema> {
  const billion = 1_000_000_000n;
  let seconds = value / billion;
  let nanos = value % billion;
  if (nanos < 0n) {
    seconds -= 1n;
    nanos += billion;
  }
  const result = create(TimestampSchema, {
    seconds,
    nanos: Number(nanos),
  });
  timestampScalar(result, label);
  return result;
}

export function tokenQuantity(
  value: bigint,
): MessageShape<typeof UsageQuantitySchema> {
  return create(UsageQuantitySchema, {
    quantity: { case: "tokenCount", value },
  });
}

export function costQuantity(
  currencyRef: string,
  amountMicros: bigint,
): MessageShape<typeof UsageQuantitySchema> {
  return create(UsageQuantitySchema, {
    quantity: {
      case: "cost",
      value: create(MonetaryAmountSchema, {
        currencyRef,
        amountMicros,
      }),
    },
  });
}

export function digestLengthFramed(frames: readonly Uint8Array[]): Uint8Array {
  const hash = createHash("sha256");
  for (const frame of frames) {
    const length = new Uint8Array(8);
    let remaining = BigInt(frame.byteLength);
    for (let index = 7; index >= 0; index -= 1) {
      length[index] = Number(remaining & 0xffn);
      remaining >>= 8n;
    }
    hash.update(length);
    hash.update(frame);
  }
  return hash.digest();
}

export function canonicalLengthFramed(frames: readonly Uint8Array[]): Uint8Array {
  const byteLength = frames.reduce(
    (total, frame) => total + 8 + frame.byteLength,
    0,
  );
  const encoded = new Uint8Array(byteLength);
  const view = new DataView(encoded.buffer);
  let offset = 0;
  for (const frame of frames) {
    view.setBigUint64(offset, BigInt(frame.byteLength), false);
    offset += 8;
    encoded.set(frame, offset);
    offset += frame.byteLength;
  }
  return encoded;
}

export function boardEventActor(
  event: MessageShape<typeof BoardEventSchema>,
) {
  switch (event.event.case) {
    case "workItemCreated":
    case "workItemUpdated":
    case "workAttemptCreated":
    case "workAttemptUpdated":
    case "scheduleUpdated":
    case "bridgeCreated":
    case "bridgeUpdated":
    case "bridgeDeliveryStateChanged":
      return event.event.value.actor;
    default:
      return undefined;
  }
}

export function nullableBytesEqual(
  left: SQLiteBlob | null,
  right: Uint8Array | null,
): boolean {
  return left === null ? right === null : right !== null && bytesEqual(left, right);
}

export function moneyEqual(
  left: MessageShape<typeof MonetaryAmountSchema> | undefined,
  right: MessageShape<typeof MonetaryAmountSchema> | undefined,
): boolean {
  return left === undefined
    ? right === undefined
    : right !== undefined &&
      left.currencyRef === right.currencyRef &&
      left.amountMicros === right.amountMicros;
}

export function nullableSequenceEquals(
  bytes: SQLiteBlob | null,
  value: bigint | undefined,
): boolean {
  return bytes === null ? value === undefined : value !== undefined &&
    decodeSequence(bytes) === value;
}

export function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}

export function providerAggregateAdjustmentDigest(input: {
  readonly attribution: UsageAttributionRevision;
  readonly limitKind: BudgetLimitKind.TOKEN_COUNT | BudgetLimitKind.COST;
  readonly amountDelta: bigint;
  readonly reservationSha256: Uint8Array;
  readonly allocationSha256: Uint8Array;
  readonly bindingSha256: Uint8Array;
}): Uint8Array {
  return framedDigest("spaces.provider-aggregate-adjustment.v1", [
    createHash("sha256")
      .update(canonicalProtoBytes(UsageAttributionRevisionSchema, input.attribution))
      .digest(),
    new Uint8Array([input.limitKind]),
    encodeSignedMagnitude(input.amountDelta),
    input.reservationSha256,
    input.allocationSha256,
    input.bindingSha256,
  ]);
}

export function framedDigest(domain: string, values: readonly Uint8Array[]): Uint8Array {
  const hash = createHash("sha256");
  hash.update(domain);
  hash.update(new Uint8Array([0]));
  for (const value of values) {
    const length = new Uint8Array(4);
    new DataView(length.buffer).setUint32(0, value.byteLength, false);
    hash.update(length);
    hash.update(value);
  }
  return hash.digest();
}

export function uint32Bytes(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new DurableLedgerInvariantError("uint32 digest field is invalid");
  }
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}

export function normalizeSQLiteError(error: unknown): Error {
  if (error instanceof DurableLedgerInvariantError) return error;
  if (error instanceof Error) {
    return new DurableLedgerInvariantError(error.message);
  }
  return new DurableLedgerInvariantError(String(error));
}
