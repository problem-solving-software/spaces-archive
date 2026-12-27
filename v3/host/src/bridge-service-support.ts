import { create, fromBinary } from "@bufbuild/protobuf";
import type { DescMessage, MessageShape } from "@bufbuild/protobuf";
import { TimestampSchema } from "@bufbuild/protobuf/wkt";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { BridgeDraft } from "../../sdk/ts/src/gen/spaces/v1/work_service_pb.ts";
import {
  BridgeConfigurationSchema,
  BridgeCreatedSchema,
  BridgeDeliveryStateChangedSchema,
  BridgeUpdatedSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import type { Bridge, BoardEvent } from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import {
  BoardEventSchema,
  BridgeSchema,
  BridgeState,
  WorkEventActorSchema,
} from "../../sdk/ts/src/gen/spaces/v1/work_types_pb.ts";
import type { EventEnvelope } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import { EventEnvelopeSchema } from "../../sdk/ts/src/gen/spaces/v1/event_envelope_pb.ts";
import type { StreamRef } from "../../sdk/ts/src/gen/spaces/v1/stream_control_pb.ts";
import { canonicalProtoBytes } from "../../shared/ts/canonical-proto.ts";
import {
  BridgeValidationError,
  type BridgeActor,
  type BridgeServiceLimits,
  type BridgeStreamBoundary,
  type StoredBridgeRow,
} from "./bridge-service-contracts.ts";

export const MAX_UINT64 = (1n << 64n) - 1n;

export function requireDraft(draft: BridgeDraft | undefined): BridgeDraft {
  if (draft === undefined) throw new BridgeValidationError("bridge");
  return draft;
}

export function bridgeConfiguration(bridge: Bridge) {
  return create(BridgeConfigurationSchema, {
    bridgeUid: bridge.bridgeUid,
    spaceUid: bridge.spaceUid,
    name: bridge.name,
    source: bridge.source,
    filter: bridge.filter,
    destination: bridge.destination,
    state: bridge.state,
    autonomySessionUid: bridge.autonomySessionUid,
    executionPrincipalUid: bridge.executionPrincipalUid,
    executionParticipantUid: bridge.executionParticipantUid,
    revisionCount: bridge.revisionCount,
  });
}

export function bridgeActor(actor: BridgeActor) {
  return create(WorkEventActorSchema, {
    principalUid: actor.principalUid,
    participantUid: actor.participantUid,
    clientUid: actor.clientUid,
    hostSystem: false,
  });
}

export function bridgeCreatedEvent(bridge: Bridge, actor: BridgeActor): BoardEvent {
  return create(BoardEventSchema, {
    event: {
      case: "bridgeCreated",
      value: create(BridgeCreatedSchema, {
        bridge: bridgeConfiguration(bridge),
        actor: bridgeActor(actor),
      }),
    },
  });
}

export function bridgeUpdatedEvent(bridge: Bridge, actor: BridgeActor): BoardEvent {
  return create(BoardEventSchema, {
    event: {
      case: "bridgeUpdated",
      value: create(BridgeUpdatedSchema, {
        bridge: bridgeConfiguration(bridge),
        actor: bridgeActor(actor),
      }),
    },
  });
}

export function bridgeUpdatedSystemEvent(bridge: Bridge): BoardEvent {
  return create(BoardEventSchema, {
    event: {
      case: "bridgeUpdated",
      value: create(BridgeUpdatedSchema, {
        bridge: bridgeConfiguration(bridge),
        actor: create(WorkEventActorSchema, { hostSystem: true }),
      }),
    },
  });
}

export function bridgeDeliveryStateEvent(
  bridge: Bridge,
  sourceSequence: bigint,
  resultRef: "delivery_failed" | "source_gap",
): BoardEvent {
  return create(BoardEventSchema, {
    event: {
      case: "bridgeDeliveryStateChanged",
      value: create(BridgeDeliveryStateChangedSchema, {
        bridgeUid: bridge.bridgeUid,
        source: bridge.source,
        sourceSeq: sourceSequence,
        acknowledgedSeq: bridge.acknowledgedSeq,
        resultRef,
        consecutiveFailureCount: bridge.consecutiveFailureCount,
        retryNotBeforeAt: bridge.retryNotBeforeAt,
        actor: create(WorkEventActorSchema, { hostSystem: true }),
      }),
    },
  });
}

export function nextSourceSequence(bridge: Bridge): bigint {
  return (bridge.acknowledgedSeq ?? 0n) + 1n;
}

export function timestampRequiredDate(
  value: MessageShape<typeof TimestampSchema> | undefined,
): Date {
  if (value === undefined) throw new BridgeValidationError("updated_at");
  return new Date(Number(value.seconds) * 1_000 + Math.floor(value.nanos / 1_000_000));
}

export function validateDestination(
  destination: BridgeDraft["destination"],
  maximumCommandTimeoutMs: number,
): void {
  if (destination === undefined) throw new BridgeValidationError("destination");
  if (destination.destination.case === "webhook") {
    let url: URL;
    try { url = new URL(destination.destination.value.httpsUrl); }
    catch { throw new BridgeValidationError("webhook_url"); }
    if (
      url.protocol !== "https:" || url.username !== "" || url.password !== "" ||
      destination.destination.value.httpsUrl.length === 0
    ) throw new BridgeValidationError("webhook_url");
  } else if (destination.destination.case === "command") {
    const command = destination.destination.value.command;
    if (
      command === undefined || command.command.length === 0 || command.command.includes("\0") ||
      command.workingDirectoryPath === undefined ||
      !canonicalAbsolutePath(command.workingDirectoryPath) ||
      command.timeoutMs < 1n || command.timeoutMs > BigInt(maximumCommandTimeoutMs)
    ) {
      throw new BridgeValidationError("command");
    }
  } else {
    throw new BridgeValidationError("destination");
  }
}

export function canonicalAbsolutePath(value: string): boolean {
  return value.startsWith("/") && value === value.normalize("NFC") &&
    !value.includes("\0") && !value.includes("//") &&
    !value.split("/").some((part) => part === "." || part === "..") &&
    (value === "/" || !value.endsWith("/"));
}

export function validateFilter(filter: NonNullable<BridgeDraft["filter"]>): void {
  const selectorKeys = new Set<string>();
  for (const selector of filter.eventSelectors) {
    const field = EventEnvelopeSchema.fields.find((candidate) =>
      candidate.number === selector.envelopeArmNumber && candidate.oneof?.name === "event"
    );
    if (field === undefined) throw new BridgeValidationError("event_selector");
    if (selector.domainArmNumber !== undefined) {
      const domain = field.message?.fields.find((candidate) =>
        candidate.number === selector.domainArmNumber && candidate.oneof !== undefined
      );
      if (domain === undefined) throw new BridgeValidationError("event_selector");
    }
    const key = `${selector.envelopeArmNumber}:${selector.domainArmNumber ?? ""}`;
    if (selectorKeys.has(key)) throw new BridgeValidationError("duplicate_event_selector");
    selectorKeys.add(key);
  }
  for (const value of filter.participantUids) requireUid(value, "prt", "participant_uid");
  for (const value of filter.threadUids) requireUid(value, "thr", "thread_uid");
  if (new Set(filter.participantUids).size !== filter.participantUids.length) {
    throw new BridgeValidationError("duplicate_participant_uid");
  }
  if (new Set(filter.threadUids).size !== filter.threadUids.length) {
    throw new BridgeValidationError("duplicate_thread_uid");
  }
}

export function matchesFilter(bridge: Bridge, envelope: EventEnvelope): boolean {
  if (
    envelope.event.case === "board" &&
    envelope.event.value.event.case === "bridgeDeliveryStateChanged" &&
    envelope.event.value.event.value.bridgeUid === bridge.bridgeUid
  ) return false;
  const filter = bridge.filter!;
  if (filter.eventSelectors.length > 0) {
    const field = EventEnvelopeSchema.fields.find((candidate) =>
      candidate.oneof?.name === "event" && candidate.localName === envelope.event.case
    );
    if (field === undefined) return false;
    const domainCase = envelope.event.value !== undefined &&
        typeof envelope.event.value === "object" &&
        "event" in envelope.event.value
      ? (envelope.event.value as { event?: { case?: string } }).event?.case
      : undefined;
    const domainNumber = domainCase === undefined || field.message === undefined
      ? undefined
      : field.message.fields.find((candidate) => candidate.localName === domainCase)?.number;
    if (!filter.eventSelectors.some((selector) =>
      selector.envelopeArmNumber === field.number &&
      (selector.domainArmNumber === undefined || selector.domainArmNumber === domainNumber)
    )) return false;
  }
  if (
    filter.participantUids.length > 0 &&
    (envelope.participantUid === undefined || !filter.participantUids.includes(envelope.participantUid))
  ) return false;
  if (filter.threadUids.length > 0) {
    const threadUid = eventThreadUid(envelope);
    if (threadUid === undefined || !filter.threadUids.includes(threadUid)) return false;
  }
  return true;
}

export function eventThreadUid(envelope: EventEnvelope): string | undefined {
  const value = envelope.event.value;
  if (value === undefined || typeof value !== "object") return undefined;
  const direct = (value as { threadUid?: unknown }).threadUid;
  if (typeof direct === "string" && direct.length > 0) return direct;
  const domain = (value as { event?: { value?: unknown } }).event?.value;
  if (domain === undefined || typeof domain !== "object") return undefined;
  const nested = domain as Record<string, unknown>;
  if (typeof nested.threadUid === "string") return nested.threadUid;
  for (const child of Object.values(nested)) {
    if (child !== null && typeof child === "object") {
      const candidate = (child as { threadUid?: unknown }).threadUid;
      if (typeof candidate === "string" && candidate.length > 0) return candidate;
    }
  }
  return undefined;
}

export function initialAcknowledgedSequence(
  requested: bigint | undefined,
  boundary: BridgeStreamBoundary,
): bigint | undefined {
  if (
    boundary.lastSequence < 0n || boundary.lastSequence > MAX_UINT64 ||
    boundary.retentionFloorSequence < 0n || boundary.retentionFloorSequence > MAX_UINT64
  ) throw new BridgeValidationError("source_boundary");
  if (requested === undefined) {
    return boundary.retentionFloorSequence > 1n
      ? boundary.retentionFloorSequence - 1n
      : undefined;
  }
  if (
    requested < 0n || requested > boundary.lastSequence ||
    (boundary.retentionFloorSequence > 0n && requested + 1n < boundary.retentionFloorSequence)
  ) throw new BridgeValidationError("start_after_seq");
  return requested;
}

export function deliveryIdentity(bridgeUid: string, source: StreamRef, seq: bigint): string {
  const kind = Buffer.alloc(4);
  kind.writeUInt32BE(source.kind);
  const sequence = Buffer.alloc(8);
  sequence.writeBigUInt64BE(seq);
  return createHash("sha256")
    .update("spaces.v1/bridge-delivery")
    .update(Uint8Array.of(0))
    .update(bridgeUid)
    .update(Uint8Array.of(0))
    .update(source.scopeUid)
    .update(Uint8Array.of(0))
    .update(kind)
    .update(sequence)
    .digest("hex");
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new BridgeValidationError("canonical_body");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  throw new BridgeValidationError("canonical_body");
}

export function backoffDelay(failureCount: number, initial: number, maximum: number): number {
  let delay = initial;
  for (let index = 1; index < failureCount && delay < maximum; index += 1) {
    delay = Math.min(maximum, delay * 2);
  }
  return delay;
}

export function decodeBridge(row: StoredBridgeRow): Bridge {
  const bridge = fromBinary(BridgeSchema, row.message);
  validateStoredBridge(bridge);
  return bridge;
}

export function decodeCanonicalMessage<Schema extends DescMessage>(
  schema: Schema,
  bytes: Uint8Array,
  label: string,
): MessageShape<Schema> {
  let message: MessageShape<Schema>;
  try {
    message = fromBinary(schema, bytes);
  } catch {
    throw new BridgeValidationError(label);
  }
  if (!sameBytes(canonicalProtoBytes(schema, message), bytes)) {
    throw new BridgeValidationError(`${label}_noncanonical`);
  }
  return message;
}

export function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

export function sha256Bytes(value: Uint8Array): Uint8Array {
  return createHash("sha256").update(value).digest();
}

export function bigintMax(left: bigint, right: bigint): bigint {
  return left > right ? left : right;
}

export function validateStoredBridge(bridge: Bridge): void {
  requireUid(bridge.bridgeUid, "brg", "bridge_uid");
  requireUid(bridge.spaceUid, "spc", "space_uid");
  requireUid(bridge.createdByPrincipalUid, "pri", "created_by_principal_uid");
  requireUid(bridge.createdByParticipantUid, "prt", "created_by_participant_uid");
  requireUid(bridge.executionPrincipalUid, "pri", "execution_principal_uid");
  requireUid(bridge.executionParticipantUid, "prt", "execution_participant_uid");
  requireUid(bridge.autonomySessionUid ?? "", "aut", "autonomy_session_uid");
  for (const autonomySessionUid of bridge.priorAutonomySessionUids) {
    requireUid(autonomySessionUid, "aut", "prior_autonomy_session_uids");
  }
  if (
    bridge.source === undefined || bridge.filter === undefined || bridge.destination === undefined ||
    bridge.createdAt === undefined || bridge.updatedAt === undefined || bridge.revisionCount < 1n ||
    ![BridgeState.ACTIVE, BridgeState.PAUSED, BridgeState.DEGRADED, BridgeState.TOMBSTONED]
      .includes(bridge.state)
  ) throw new BridgeValidationError("stored_bridge");
}

export function validateSourceEnvelope(envelope: EventEnvelope, source: StreamRef, seq: bigint): void {
  if (envelope.seq !== seq || !sameStream(envelope.stream, source)) {
    throw new BridgeValidationError("source_envelope");
  }
}

export function sameStream(left: StreamRef | undefined, right: StreamRef | undefined): boolean {
  return left !== undefined && right !== undefined &&
    left.scopeUid === right.scopeUid && left.kind === right.kind;
}

export function cloneStream(stream: StreamRef): StreamRef {
  return { ...stream } as StreamRef;
}

export function cloneDestination(destination: NonNullable<Bridge["destination"]>) {
  return structuredClone(destination);
}

export function validateActor(actor: BridgeActor): void {
  requireUid(actor.principalUid, "pri", "principal_uid");
  requireUid(actor.participantUid, "prt", "participant_uid");
  if (actor.clientUid !== undefined) requireUid(actor.clientUid, "clt", "client_uid");
}

export function requireIdempotencyKey(value: string): void {
  if (value.length === 0 || value.includes("\0")) throw new BridgeValidationError("idempotency_key");
}

export function requireUid(value: string, prefix: string | undefined, label: string): void {
  const pattern = prefix === undefined
    ? /^[a-z][a-z0-9]*_[0-9a-f]{32}$/
    : new RegExp(`^${prefix}_[0-9a-f]{32}$`);
  if (!pattern.test(value)) throw new BridgeValidationError(label);
}

export function validateLimits(limits: BridgeServiceLimits): void {
  for (const value of Object.values(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError("Bridge limits must be positive integers");
  }
  if (limits.backoffInitialMs > limits.backoffMaxMs) {
    throw new TypeError("Bridge initial backoff exceeds maximum");
  }
}

export function timestampOptionalMillis(value: Bridge["retryNotBeforeAt"]): number | null {
  return value === undefined
    ? null
    : Number(value.seconds) * 1_000 + Math.floor(value.nanos / 1_000_000);
}

export function encodeSequence(value: bigint): Uint8Array {
  if (value < 0n || value > MAX_UINT64) throw new BridgeValidationError("sequence");
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(value);
  return bytes;
}

export function decodeSequence(value: Uint8Array): bigint {
  if (value.byteLength !== 8) throw new BridgeValidationError("stored_sequence");
  return Buffer.from(value).readBigUInt64BE();
}

export function encodeListCursor(
  key: Uint8Array,
  principalUid: string,
  spaceUid: string,
  bridgeUid: string,
): string {
  const payload = Buffer.from(JSON.stringify([1, principalUid, spaceUid, bridgeUid])).toString("base64url");
  const signature = createHmac("sha256", key).update("spaces.v1/list-bridges\0").update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

export function decodeListCursor(
  key: Uint8Array,
  token: string,
  principalUid: string,
  spaceUid: string,
): string {
  try {
    const [payload, signature, extra] = token.split(".");
    if (payload === undefined || signature === undefined || extra !== undefined) throw new Error();
    const actual = Buffer.from(signature, "base64url");
    const expected = createHmac("sha256", key)
      .update("spaces.v1/list-bridges\0").update(payload).digest();
    if (actual.byteLength !== 32 || !timingSafeEqual(actual, expected)) throw new Error();
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (
      !Array.isArray(parsed) || parsed.length !== 4 || parsed[0] !== 1 ||
      parsed[1] !== principalUid || parsed[2] !== spaceUid || typeof parsed[3] !== "string"
    ) throw new Error();
    requireUid(parsed[3], "brg", "cursor");
    return parsed[3];
  } catch {
    throw new BridgeValidationError("InvalidCursor");
  }
}
